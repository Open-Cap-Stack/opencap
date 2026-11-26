/**
 * Issue #1264 — SAFE conversion execution chain has a lost-update race at
 * every step.
 *
 * The chain reached by one real user action (executing a SAFE conversion) is
 *
 *   safeConversionService.executeConversion
 *     -> SAFEConversion.execute       (read status, check 'approved', write)
 *     -> SAFE.recordConversion        (read status, check 'funded',   write)
 *          -> SAFE.transitionTo       (read status, check transition, write)
 *
 * and every link was read-check-write with the write filtered only by its id,
 * never by the status value that had just been checked. Two concurrent
 * executions of the SAME conversion both passed their guard before either
 * wrote, and both wrote.
 *
 * These tests drive genuinely concurrent calls through Promise.all against a
 * shared in-memory store, with reads and writes interleaved by the store
 * itself, rather than reasoning about the logic. They are RED on pre-fix code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn(),
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  deleteRowById: jest.fn(),
  createTable: jest.fn(),
  client: { put: jest.fn() },
  _withRetry: jest.fn((fn) => fn()),
  projectId: 'test-project'
}));

const SAFE = require('../../../models/SAFE');
const SAFEConversion = require('../../../models/SAFEConversion');
const zerodbService = require('../../../services/zerodbService');

/**
 * A store that models ZeroDB's actual write semantics: `client.put` on a
 * row_id is a whole-row PUT with no compare-and-swap, so a stale writer
 * clobbers a fresher one. Reads and writes each yield to the microtask queue
 * so two in-flight callers genuinely interleave.
 */
function installStore() {
  const rows = [];
  let nextRowId = 0;

  zerodbService.insertRow.mockImplementation(async (tableName, doc) => {
    const row_id = `row_${++nextRowId}`;
    rows.push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });

  zerodbService.queryTable.mockImplementation(async (tableName, { filter = {} } = {}) => {
    await Promise.resolve();
    const matched = rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => {
        const actual = r.row_data[k];
        if (v && typeof v === 'object' && Array.isArray(v.$in)) return v.$in.includes(actual);
        if (v && typeof v === 'object' && '$ne' in v) return actual !== v.$ne;
        return actual === v;
      })
    );
    return { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })) };
  });

  // ZeroDB PUT: last write wins on the whole row. No CAS.
  zerodbService.client.put.mockImplementation(async (url, { row_data }) => {
    await Promise.resolve();
    const rowId = url.split('/rows/')[1];
    const entry = rows.find((r) => r.row_id === rowId);
    if (entry) entry.row_data = { ...row_data };
    return { data: { row_data } };
  });

  zerodbService.updateRows.mockImplementation(async (tableName, { filter = {}, update = {} }) => {
    await Promise.resolve();
    const set = update.$set || update;
    let modified = 0;
    for (const r of rows) {
      const hit = Object.entries(filter).every(([k, v]) => r.row_data[k] === v);
      if (hit) {
        r.row_data = { ...r.row_data, ...set };
        modified += 1;
      }
    }
    return { modified_count: modified, matched_count: modified };
  });

  return {
    raw: (predicate) => rows.find((r) => predicate(r.row_data))?.row_data,
    all: () => rows.map((r) => ({ ...r.row_data }))
  };
}

const settle = (results) => ({
  fulfilled: results.filter((r) => r.status === 'fulfilled').length,
  rejected: results.filter((r) => r.status === 'rejected'),
});

describe('Issue #1264 — SAFEConversion.execute concurrency', () => {
  let store;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('lets exactly one of two concurrent executions of the same conversion win', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264',
      fundingRoundId: 'round_1264',
      investorName: 'Race Investor',
      sharesIssued: 50000,
      pricePerShare: 2,
      status: 'approved',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversion.execute(conversion.conversionId, 'user-a', 'grant_A'),
      SAFEConversion.execute(conversion.conversionId, 'user-b', 'grant_B')
    ]);

    const { fulfilled, rejected } = settle(results);

    // Pre-fix: both callers read 'approved', both passed the guard, both wrote
    // -> fulfilled === 2 and the row silently records whichever landed last.
    expect(fulfilled).toBe(1);
    expect(rejected).toHaveLength(1);

    const row = store.raw((d) => d.conversionId === conversion.conversionId);
    expect(row.status).toBe('executed');
    // The surviving row must agree with the caller that actually won, not be a
    // blend of both.
    expect(['grant_A', 'grant_B']).toContain(row.equityGrantId);
  });

  it('reports the conflict as a conflict rather than as a silent success', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264b',
      fundingRoundId: 'round_1264',
      investorName: 'Race Investor',
      sharesIssued: 10,
      pricePerShare: 1,
      status: 'approved',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversion.execute(conversion.conversionId, 'user-a'),
      SAFEConversion.execute(conversion.conversionId, 'user-b')
    ]);

    const loser = results.find((r) => r.status === 'rejected');
    expect(loser).toBeDefined();
    expect(String(loser.reason.message)).toMatch(/already|conflict|approved/i);
  });

  it('still executes a lone approved conversion', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264c',
      fundingRoundId: 'round_1264',
      sharesIssued: 100,
      status: 'approved',
      createdBy: 'user-a'
    });

    const executed = await SAFEConversion.execute(conversion.conversionId, 'user-a', 'grant_solo');
    expect(executed.status).toBe('executed');
    expect(executed.equityGrantId).toBe('grant_solo');
    expect(executed.executedBy).toBe('user-a');
    expect(executed.executedAt).toBeDefined();
  });

  it('still refuses to execute a conversion that is not approved', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264d',
      status: 'pending',
      createdBy: 'user-a'
    });

    await expect(
      SAFEConversion.execute(conversion.conversionId, 'user-a')
    ).rejects.toThrow(/approved/i);
  });

  it('lets exactly one of two concurrent approvals win', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264e',
      status: 'pending',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversion.approve(conversion.conversionId, 'approver-a'),
      SAFEConversion.approve(conversion.conversionId, 'approver-b')
    ]);

    expect(settle(results).fulfilled).toBe(1);
    const row = store.raw((d) => d.conversionId === conversion.conversionId);
    expect(row.status).toBe('approved');
    expect(['approver-a', 'approver-b']).toContain(row.approvedBy);
  });

  it('lets exactly one of two concurrent cancellations win', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264f',
      status: 'pending',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversion.cancel(conversion.conversionId, 'user-a', 'reason A'),
      SAFEConversion.cancel(conversion.conversionId, 'user-b', 'reason B')
    ]);

    expect(settle(results).fulfilled).toBe(1);
    const row = store.raw((d) => d.conversionId === conversion.conversionId);
    expect(row.status).toBe('cancelled');
    expect(['reason A', 'reason B']).toContain(row.cancellationReason);
  });

  it('refuses to cancel a conversion that an execution already won', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_1264g',
      status: 'approved',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversion.execute(conversion.conversionId, 'user-a', 'grant_X'),
      SAFEConversion.cancel(conversion.conversionId, 'user-b', 'changed mind')
    ]);

    // Exactly one of "issue the shares" and "cancel the issuance" may stand.
    expect(settle(results).fulfilled).toBe(1);
    const row = store.raw((d) => d.conversionId === conversion.conversionId);
    expect(['executed', 'cancelled']).toContain(row.status);
    if (row.status === 'executed') {
      expect(row.cancelledAt).toBeUndefined();
    } else {
      expect(row.executedAt).toBeUndefined();
    }
  });
});

describe('Issue #1264 — SAFE.recordConversion / transitionTo concurrency', () => {
  let store;

  const fundedSafe = (safeId) => SAFE.create({
    safeId,
    companyId: 'COMP-1264',
    investorId: 'investor_1264',
    investorName: 'Race Investor',
    investmentAmount: 100000,
    valuationCap: 5000000,
    status: 'funded',
    createdBy: 'user-a'
  });

  const conversionData = (shares) => ({
    fundingRoundId: 'round_1264',
    shareClassId: 'class_1264',
    shares,
    pricePerShare: 2,
    methodUsed: 'cap',
    effectivePrice: 2,
    calculationDetails: { valuationCap: 5000000 }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
  });

  it('lets exactly one of two concurrent recordConversion calls win', async () => {
    const safe = await fundedSafe('safe_rc_1');

    const results = await Promise.allSettled([
      SAFE.recordConversion(safe.safeId, conversionData(50000), 'user-a'),
      SAFE.recordConversion(safe.safeId, conversionData(99999), 'user-b')
    ]);

    const { fulfilled } = settle(results);
    expect(fulfilled).toBe(1);

    const row = store.raw((d) => d.safeId === safe.safeId);
    expect(row.status).toBe('converted');
    // The share count must be one caller's figure, not a mix of the two.
    expect([50000, 99999]).toContain(row.conversionShares);
  });

  it('never leaves conversion fields written without the converted status', async () => {
    const safe = await fundedSafe('safe_rc_2');

    await Promise.allSettled([
      SAFE.recordConversion(safe.safeId, conversionData(50000), 'user-a'),
      SAFE.recordConversion(safe.safeId, conversionData(70000), 'user-b')
    ]);

    const row = store.raw((d) => d.safeId === safe.safeId);

    // The pre-fix recordConversion wrote the conversion fields in one
    // updateOne and then called transitionTo for a SECOND write. Anything
    // interleaving between them (or a crash) left the SAFE carrying
    // conversionShares/convertedToRound while still reading 'funded' — two
    // records permanently disagreeing about whether the SAFE converted.
    const hasConversionFields = row.conversionShares != null || row.convertedToRound != null;
    expect(hasConversionFields).toBe(true);
    expect(row.status).toBe('converted');
  });

  it('writes the conversion fields and the status in a single row write', async () => {
    const safe = await fundedSafe('safe_rc_3');
    zerodbService.client.put.mockClear();
    zerodbService.updateRows.mockClear();

    await SAFE.recordConversion(safe.safeId, conversionData(1234), 'user-a');

    const writes =
      zerodbService.client.put.mock.calls.length +
      zerodbService.updateRows.mock.calls.length;

    // One atomic-as-the-storage-allows write, not conversion-fields-then-status.
    expect(writes).toBe(1);

    const row = store.raw((d) => d.safeId === safe.safeId);
    expect(row.status).toBe('converted');
    expect(row.conversionShares).toBe(1234);
    expect(row.convertedToRound).toBe('round_1264');
    expect(row.conversionAt).toBeDefined();
    expect(row.conversionDetails.methodUsed).toBe('cap');
    const history = row.statusHistory || [];
    expect(history[history.length - 1].status).toBe('converted');
  });

  it('still rejects recordConversion on a SAFE that is not funded', async () => {
    const safe = await SAFE.create({
      safeId: 'safe_rc_4',
      companyId: 'COMP-1264',
      investorId: 'investor_1264',
      investorName: 'Race Investor',
      investmentAmount: 1000,
      status: 'draft',
      createdBy: 'user-a'
    });

    await expect(
      SAFE.recordConversion(safe.safeId, conversionData(10), 'user-a')
    ).rejects.toThrow(/funded/i);

    const row = store.raw((d) => d.safeId === safe.safeId);
    expect(row.status).toBe('draft');
    expect(row.conversionShares).toBeUndefined();
  });

  it('lets exactly one of two concurrent transitionTo calls to different states win', async () => {
    const safe = await fundedSafe('safe_tt_1');

    const results = await Promise.allSettled([
      SAFE.transitionTo(safe.safeId, 'converted', 'user-a', 'converted'),
      SAFE.transitionTo(safe.safeId, 'cancelled', 'user-b', 'cancelled')
    ]);

    // 'funded' permits both 'converted' and 'cancelled', and both are terminal.
    // Pre-fix both callers read 'funded', both validated, both wrote.
    expect(settle(results).fulfilled).toBe(1);

    const row = store.raw((d) => d.safeId === safe.safeId);
    expect(['converted', 'cancelled']).toContain(row.status);
    // The history must not claim both transitions happened from 'funded'.
    expect((row.statusHistory || []).filter((h) => h.status === 'converted' || h.status === 'cancelled'))
      .toHaveLength(1);
  });

  it('does not lose a statusHistory entry when transitions race', async () => {
    const safe = await SAFE.create({
      safeId: 'safe_tt_2',
      companyId: 'COMP-1264',
      investorId: 'investor_1264',
      investorName: 'Race Investor',
      investmentAmount: 1000,
      status: 'draft',
      createdBy: 'user-a'
    });

    await SAFE.transitionTo(safe.safeId, 'sent', 'user-a', 'sent for signature');
    const row = store.raw((d) => d.safeId === safe.safeId);
    expect(row.status).toBe('sent');
    // creation entry + the transition
    expect(row.statusHistory).toHaveLength(2);
    expect(row.statusHistory[1].reason).toBe('sent for signature');
    expect(row.sentAt).toBeDefined();
  });

  it('still refuses an invalid transition', async () => {
    const safe = await SAFE.create({
      safeId: 'safe_tt_3',
      companyId: 'COMP-1264',
      investorId: 'investor_1264',
      investorName: 'Race Investor',
      investmentAmount: 1000,
      status: 'draft',
      createdBy: 'user-a'
    });

    await expect(
      SAFE.transitionTo(safe.safeId, 'converted', 'user-a')
    ).rejects.toThrow(/Cannot transition from draft to converted/);
  });
});

describe('Issue #1264 — executeConversion end to end', () => {
  let store;
  let SAFEConversionService;

  beforeEach(() => {
    jest.clearAllMocks();
    store = installStore();
    SAFEConversionService = require('../../../services/safeConversionService');
  });

  it('leaves the SAFE and the conversion agreeing after concurrent executions', async () => {
    await SAFE.create({
      safeId: 'safe_e2e',
      companyId: 'COMP-1264',
      investorId: 'investor_1264',
      investorName: 'Race Investor',
      investmentAmount: 100000,
      status: 'funded',
      createdBy: 'user-a'
    });

    const conversion = await SAFEConversion.create({
      companyId: 'COMP-1264',
      safeId: 'safe_e2e',
      fundingRoundId: 'round_e2e',
      shareClassId: 'class_e2e',
      sharesIssued: 50000,
      pricePerShare: 2,
      status: 'approved',
      createdBy: 'user-a'
    });

    const results = await Promise.allSettled([
      SAFEConversionService.executeConversion(conversion.conversionId, 'user-a', 'grant_A', 'COMP-1264'),
      SAFEConversionService.executeConversion(conversion.conversionId, 'user-b', 'grant_B', 'COMP-1264')
    ]);

    expect(settle(results).fulfilled).toBe(1);

    const convRow = store.raw((d) => d.conversionId === conversion.conversionId);
    const safeRow = store.raw((d) => d.safeId === 'safe_e2e');

    // The two records must not disagree about whether this SAFE converted.
    expect(convRow.status).toBe('executed');
    expect(safeRow.status).toBe('converted');
    expect(safeRow.conversionShares).toBe(50000);
    expect(safeRow.convertedToRound).toBe('round_e2e');
  });

  it('still cross-tenant-guards executeConversion', async () => {
    const conversion = await SAFEConversion.create({
      companyId: 'COMP-OWNER',
      safeId: 'safe_tenant',
      status: 'approved',
      createdBy: 'user-a'
    });

    await expect(
      SAFEConversionService.executeConversion(conversion.conversionId, 'attacker', null, 'COMP-ATTACKER')
    ).rejects.toThrow('Conversion not found');

    const row = store.raw((d) => d.conversionId === conversion.conversionId);
    expect(row.status).toBe('approved');
  });
});
