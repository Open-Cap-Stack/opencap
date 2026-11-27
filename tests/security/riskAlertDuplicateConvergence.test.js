/**
 * Regression tests for #1705 — riskAssessmentService.createAlert is
 * check-then-act, so two concurrent calls both create an "only one of these"
 * alert.
 *
 * WHAT IS AND IS NOT FIXED HERE, STATED FIRST
 *
 * The race is NOT prevented, and these tests do not claim it is. The issue
 * suggested catching a unique-index conflict; there is no such thing in this
 * store. `ZeroDBModel.createWithUniquenessCheck`
 * (models/base/ZeroDBModel.js:469-481) is literally
 *
 *     const existing = await this.findOne(uniqueFields);
 *     if (existing) throw DUPLICATE_ENTRY;
 *     return this.create(data);
 *
 * — the same check-then-act one layer down, so using it would RELOCATE the
 * race, not close it. #1659/#1687 separately established that ZeroDB has no
 * compare-and-swap and no conditional PUT, so the optimistic-lock helpers
 * cannot close a create-vs-create window either. Shipping a "guard" here that
 * narrowed the window would be the overclaim #1687 had to go back and correct.
 *
 * WHAT IS FIXED: the consequence, which needs no concurrency to hit.
 *
 * Reproduced against the real service with a latency-bearing stub, BEFORE
 * writing this file:
 *
 *   concurrent createAlert x2   -> 2 ACTIVE 'runway' alerts, neither reported
 *                                  as a duplicate
 *   resolve ONE of them         -> 1 still active: the risk the operator just
 *                                  handled still reads as unhandled
 *   createAlert again           -> `duplicate: true` — the surviving row now
 *                                  MASKS the condition, so no fresh alert can
 *                                  be raised for it either
 *   clear it for real           -> required resolving each duplicate
 *                                  individually
 *
 * So a duplicated alert is not cosmetic. It makes a handled risk display as
 * unhandled, and simultaneously suppresses any new alert for that same
 * condition — a stuck state that an operator cannot clear through the one
 * alert the UI shows them.
 *
 * `resolveAlert` therefore resolves the whole active SET for that
 * company+type, restoring the invariant the controller's 409 already implies,
 * however many duplicates exist and whatever created them. That also repairs
 * rows already in the table from races that have ALREADY happened — which a
 * create-side guard, even a perfect one, could not do.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));

const databaseAdapter = require('../../services/databaseAdapter');
const svc = require('../../services/riskAssessmentService');

const COMPANY = 'COMP-OWN';
const OTHER = 'COMP-OTHER';

/** A table whose reads and writes behave like the adapter's. */
let rows;

const wire = () => {
  const match = (r, q) =>
    Object.entries(q).every(([k, v]) => {
      if (v && typeof v === 'object' && Array.isArray(v.$ne)) return true;
      return r[k] === v;
    });

  databaseAdapter.findOne.mockImplementation(async (m, q) => rows.find((r) => match(r, q)) || null);
  databaseAdapter.find.mockImplementation(async (m, q) => rows.filter((r) => match(r, q)));
  databaseAdapter.create.mockImplementation(async (m, d) => {
    const row = { ...d, row_id: `row-${rows.length}` };
    rows.push(row);
    return row;
  });
  databaseAdapter.findById.mockImplementation(
    async (m, id) => rows.find((r) => r.row_id === id || r.alertId === id) || null
  );
  databaseAdapter.findByIdAndUpdate.mockImplementation(async (m, id, upd) => {
    const r = rows.find((x) => x.row_id === id || x.alertId === id);
    if (!r) return null;
    Object.assign(r, upd.$set || upd);
    return r;
  });
};

/** Two active duplicates, as a real race leaves behind. */
const seedDuplicates = (companyId = COMPANY, type = 'runway') => {
  const mk = (n) => ({
    row_id: `row-${type}-${n}-${companyId}`,
    alertId: `ALERT-${type}-${n}-${companyId}`,
    companyId,
    type,
    status: 'active',
    severity: 'high',
    message: 'low runway'
  });
  const a = mk(1);
  const b = mk(2);
  rows.push(a, b);
  return [a, b];
};

const activeOfType = (type = 'runway', companyId = COMPANY) =>
  rows.filter((r) => r.companyId === companyId && r.type === type && r.status === 'active');

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  wire();
});

describe('#1705 resolving a risk condition clears it, however many rows represent it', () => {
  it('leaves NO active alert of that type behind', async () => {
    // The headline. Pre-fix, resolving one of two duplicates left the other
    // active, so the risk the operator just handled still read as unhandled.
    const [first] = seedDuplicates();

    await svc.resolveAlert(first.alertId, { resolvedBy: 'u-1', notes: 'handled' }, COMPANY);

    expect(activeOfType()).toHaveLength(0);
  });

  it('marks every duplicate resolved, not just the one addressed', async () => {
    const [first, second] = seedDuplicates();

    await svc.resolveAlert(first.alertId, { resolvedBy: 'u-1', notes: 'handled' }, COMPANY);

    expect(first.status).toBe('resolved');
    expect(second.status).toBe('resolved');
    expect(second.resolvedBy).toBe('u-1');
    expect(second.resolutionNotes).toBe('handled');
  });

  it('unblocks a fresh alert for the same condition', async () => {
    // The stuck state, and the reason this is not cosmetic. Pre-fix the
    // surviving duplicate made createAlert answer `duplicate: true` forever,
    // so the condition could neither be shown as resolved NOR re-raised.
    const [first] = seedDuplicates();
    await svc.resolveAlert(first.alertId, { resolvedBy: 'u-1' }, COMPANY);

    const fresh = await svc.createAlert(COMPANY, {
      type: 'runway',
      message: 'low runway again',
      threshold: 6,
      currentValue: 2
    });

    expect(fresh.duplicate).toBeUndefined();
    expect(fresh.status).toBe('active');
  });

  it('still returns the addressed alert to its caller', async () => {
    // Back-compat: the controller and its tests read the returned alert.
    const [first] = seedDuplicates();

    const out = await svc.resolveAlert(first.alertId, { resolvedBy: 'u-1' }, COMPANY);

    expect(out.alertId).toBe(first.alertId);
    expect(out.status).toBe('resolved');
  });
});

describe('#1705 convergence stays inside the tenant and the condition', () => {
  it('does not touch another company\'s alert of the same type', async () => {
    // The sweep is a WRITE over a set, so its scope matters more than a
    // single-row write's. #1011 closed a cross-tenant resolve on this very
    // handler; widening it must not reopen that.
    seedDuplicates(COMPANY);
    const [foreign] = seedDuplicates(OTHER);

    const mine = activeOfType('runway', COMPANY)[0];
    await svc.resolveAlert(mine.alertId, { resolvedBy: 'u-1' }, COMPANY);

    expect(foreign.status).toBe('active');
    expect(activeOfType('runway', OTHER)).toHaveLength(2);
  });

  it('does not touch a DIFFERENT risk type for the same company', async () => {
    seedDuplicates(COMPANY, 'runway');
    const [burnAlert] = seedDuplicates(COMPANY, 'burn_rate');

    const mine = activeOfType('runway')[0];
    await svc.resolveAlert(mine.alertId, { resolvedBy: 'u-1' }, COMPANY);

    expect(burnAlert.status).toBe('active');
    expect(activeOfType('burn_rate')).toHaveLength(2);
  });

  it('does not re-resolve an already-resolved alert', async () => {
    // An alert resolved last week must keep its original resolver and notes —
    // a sweep that overwrote them would corrupt the audit trail.
    const [a, b] = seedDuplicates();
    b.status = 'resolved';
    b.resolvedBy = 'earlier-user';
    b.resolutionNotes = 'earlier note';

    await svc.resolveAlert(a.alertId, { resolvedBy: 'u-1', notes: 'now' }, COMPANY);

    expect(b.resolvedBy).toBe('earlier-user');
    expect(b.resolutionNotes).toBe('earlier note');
  });
});

describe('#1705 the ordinary single-alert path is unchanged', () => {
  it('resolves a lone alert exactly as before', async () => {
    rows.push({
      row_id: 'row-solo',
      alertId: 'ALERT-SOLO',
      companyId: COMPANY,
      type: 'runway',
      status: 'active'
    });

    const out = await svc.resolveAlert('ALERT-SOLO', { resolvedBy: 'u-1', notes: 'ok' }, COMPANY);

    expect(out.status).toBe('resolved');
    expect(out.resolvedBy).toBe('u-1');
    expect(activeOfType()).toHaveLength(0);
  });

  it('still refuses a foreign alert with the same opaque error', async () => {
    // #1011's guard, re-asserted because this change edits the same function.
    const [foreign] = seedDuplicates(OTHER);

    await expect(
      svc.resolveAlert(foreign.alertId, { resolvedBy: 'u-1' }, COMPANY)
    ).rejects.toThrow('Alert not found');
    expect(foreign.status).toBe('active');
  });

  it('still throws for a genuinely missing alert', async () => {
    await expect(svc.resolveAlert('ALERT-NOPE', {}, COMPANY)).rejects.toThrow('Alert not found');
  });
});
