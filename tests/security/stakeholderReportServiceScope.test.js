/**
 * Regression tests for issue #1068 — a gap in my OWN #930/#1039 fix, found by
 * the companyScopingRouteGuard ratchet rather than by me.
 *
 * THE SHAPE, which is the generalisable part: a control that REFERENCES the
 * right value is not a control that ENFORCES it.
 *
 * #930 fixed `stakeholderReportController` so `companyId` is resolved
 * server-side via `scopedCompanyId(req)` and a falsy one is refused. That part
 * is correct, and anyone auditing the controller would reasonably conclude the
 * routes were scoped. But the resolved company was then used only as a LABEL
 * one frame down: it went into the report's metadata and was passed to the
 * aggregators, while the stakeholder lookup itself was
 *
 *     Stakeholder.findOne({ stakeholderId })      // no company term
 *
 * So a caller naming another company's `:id` got that stakeholder's **name,
 * email and type** rendered into the report body (renderHoldingsTemplate et al)
 * and persisted as a report row, with a 201. The aggregators DID filter by
 * company, so the holdings and transaction figures came back empty — which is
 * exactly why this survived review: the numbers looked correctly scoped while
 * the PII was not.
 *
 * This is the same error as #1050 in a different disguise. There the field was
 * read too early in the stack to be populated; here it was passed down but
 * never used as a filter. Twice in one day, both in a reassuring direction,
 * which is why the lesson is recorded in the fix rather than just applied.
 *
 * SCOPE OF THE FIX — more than the three routes the guard flagged. The guard
 * reported holdings/transactions/valuations. Auditing the whole service found:
 *
 *   - generateTaxReport        — same findStakeholder path, not flagged
 *   - scheduleAutomatedDelivery — same `:id` shape, not flagged, and the worst
 *     of the set: it schedules RECURRING email delivery of a foreign
 *     stakeholder's reports to recipients the caller chooses
 *   - getStakeholderReports    — #930 post-filtered in the controller and left
 *     the service contract unscoped; its own comment said so
 *
 * Absence from the guard's output is not evidence of scoping.
 *
 * The guard was right and I was wrong, so these tests assert the SERVICE
 * behaviour directly — the service is the enforcement point (#973), and a
 * controller-level test would have passed against the broken code.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Stakeholder', () => ({
  findOne: jest.fn()
}));

jest.mock('../../models/StakeholderReport', () => ({
  create: jest.fn((d) => Promise.resolve(d)),
  findByReportId: jest.fn(),
  getStakeholderReports: jest.fn().mockResolvedValue([]),
  createTable: jest.fn().mockResolvedValue({}),
  tableExists: jest.fn().mockResolvedValue(true)
}));

jest.mock('../../models/EquityGrant', () => ({
  find: jest.fn().mockResolvedValue([])
}));

jest.mock('../../models/Activity', () => ({
  find: jest.fn().mockResolvedValue([])
}));

jest.mock('../../models/Valuation409A', () => ({
  find: jest.fn().mockResolvedValue([])
}));

// ensureTables() calls the REAL zerodbService.createTable when this is not
// mocked, which makes live network calls. Run alone the suite still passed,
// because every assertion resolved before the request mattered; run alongside
// other suites, three cases timed out at 5s instead. A timeout is not an
// assertion failure, and "passes in isolation" is not the same as "passes" —
// chasing the pollution hypothesis first would have been the wrong trail.
jest.mock('../../services/zerodbService', () => ({
  createTable: jest.fn().mockResolvedValue({}),
  queryTable: jest.fn().mockResolvedValue([]),
  insertRow: jest.fn().mockResolvedValue({}),
  updateRows: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  deleteRows: jest.fn().mockResolvedValue({ deletedCount: 1 })
}));

const service = require('../../services/stakeholderReportService');
const Stakeholder = require('../../models/Stakeholder');
const StakeholderReport = require('../../models/StakeholderReport');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

// The fields that actually leaked. Asserting on these rather than on a status
// code, because the broken version returned 201 with this content inside.
const VICTIM_NAME = 'Victim Stakeholder Legal Name';
const VICTIM_EMAIL = 'victim.person@victim-co.example';

const victimStakeholder = (overrides = {}) => ({
  stakeholderId: 'SH-VICTIM',
  companyId: VICTIM,
  name: VICTIM_NAME,
  email: VICTIM_EMAIL,
  type: 'individual',
  ...overrides
});

// Every generator that resolves a stakeholder by id, with the minimum options
// each needs to get PAST its own validation and reach the ownership check.
//
// generateTaxReport requires a valid taxYear and throws 'Invalid tax year'
// before looking the stakeholder up. My first version of this suite passed {}
// to all four and read the resulting five failures as a missing guard; they
// were my fixture being wrong. Worth stating because the ordering is
// deliberate — validation before the scope check, so a malformed request is
// reported as malformed rather than as an authorization failure — and a test
// that cannot get past validation proves nothing about the guard behind it.
const GENERATORS = [
  ['generateHoldingsReport', {}],
  ['generateTransactionsReport', {}],
  ['generateValuationsReport', {}],
  ['generateTaxReport', { taxYear: 2024 }]
];

describe('the four report generators refuse a foreign stakeholder (#1068)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Stakeholder.findOne.mockResolvedValue(victimStakeholder());
    StakeholderReport.create.mockImplementation((d) => Promise.resolve(d));
  });

  describe.each(GENERATORS)('%s', (method, opts) => {
    it("refuses another company's stakeholder", async () => {
      await expect(service[method]('SH-VICTIM', OWN, opts)).rejects.toThrow(
        'Stakeholder not found'
      );
    });

    it("never returns the victim's name or email", async () => {
      // The actual leak. The broken version answered 201 with these embedded
      // in the report body, so a status-code assertion alone would not have
      // caught it.
      const result = await service[method]('SH-VICTIM', OWN, opts).catch((e) => e);
      const serialised = JSON.stringify(result instanceof Error ? result.message : result);

      expect(serialised).not.toContain(VICTIM_NAME);
      expect(serialised).not.toContain(VICTIM_EMAIL);
      expect(serialised).not.toContain(VICTIM);
    });

    it('does not persist a report row for the foreign stakeholder', async () => {
      // The broken version wrote the row, so the leak outlived the request.
      await expect(service[method]('SH-VICTIM', OWN, opts)).rejects.toThrow();

      expect(StakeholderReport.create).not.toHaveBeenCalled();
    });

    it("serves the caller's own stakeholder", async () => {
      Stakeholder.findOne.mockResolvedValue(
        victimStakeholder({ stakeholderId: 'SH-OWN', companyId: OWN })
      );

      const report = await service[method]('SH-OWN', OWN, opts);

      expect(report).toBeDefined();
      expect(report.companyId).toBe(OWN);
    });

    it('refuses a falsy company rather than comparing against undefined', async () => {
      // #1030: pinning the company and refusing a falsy company are two
      // separate requirements. The controllers refuse this before calling in;
      // this is the backstop for any other caller.
      await expect(service[method]('SH-VICTIM', null, opts)).rejects.toThrow(
        'Stakeholder not found'
      );
      await expect(service[method]('SH-VICTIM', undefined, opts)).rejects.toThrow(
        'Stakeholder not found'
      );
    });

    it('a foreign stakeholder and a missing one are indistinguishable', async () => {
      // A distinguishable error would confirm the stakeholder exists at another
      // tenant, turning the endpoint into an enumeration oracle.
      Stakeholder.findOne.mockResolvedValue(victimStakeholder());
      const foreign = await service[method]('SH-VICTIM', OWN, opts).catch((e) => e.message);

      Stakeholder.findOne.mockResolvedValue(null);
      const missing = await service[method]('SH-NOSUCH', OWN, opts).catch((e) => e.message);

      expect(foreign).toBe(missing);
    });

    it('refuses a stakeholder row carrying no companyId', async () => {
      // #970: tenancy that cannot be established is denied, not assumed. The
      // earlier reasoning that such rows belong to no tenant was disproved in
      // production, where 19 real data rooms carried tenancy under a different
      // field name while being universally readable.
      Stakeholder.findOne.mockResolvedValue(victimStakeholder({ companyId: undefined }));

      await expect(service[method]('SH-X', OWN, opts)).rejects.toThrow('Stakeholder not found');
    });

    it('enforces exact equality rather than ZeroDB substring matching', async () => {
      // #875: 'ainative-studio' is a substring of 'ainative-studio-team', and
      // these are real neighbouring tenants in production.
      Stakeholder.findOne.mockResolvedValue(
        victimStakeholder({ companyId: 'ainative-studio-team' })
      );

      await expect(service[method]('SH-X', 'ainative-studio', opts)).rejects.toThrow(
        'Stakeholder not found'
      );
    });
  });
});

describe('scheduleAutomatedDelivery — not flagged by the guard (#1068)', () => {
  const schedule = {
    stakeholderId: 'SH-VICTIM',
    companyId: OWN,
    reportType: 'holdings',
    schedule: '0 0 1 * *',
    recipients: ['attacker@attacker.example'],
    format: 'pdf'
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Stakeholder.findOne.mockResolvedValue(victimStakeholder());
    StakeholderReport.create.mockImplementation((d) => Promise.resolve(d));
  });

  it("refuses to schedule delivery of another company's stakeholder reports", async () => {
    // Worse than a one-off read: this sets up RECURRING email delivery of a
    // foreign stakeholder's reports to recipients the caller chooses.
    await expect(service.scheduleAutomatedDelivery(schedule)).rejects.toThrow(
      'Stakeholder not found'
    );

    expect(StakeholderReport.create).not.toHaveBeenCalled();
  });

  it("schedules for the caller's own stakeholder", async () => {
    Stakeholder.findOne.mockResolvedValue(
      victimStakeholder({ stakeholderId: 'SH-OWN', companyId: OWN })
    );

    const result = await service.scheduleAutomatedDelivery({
      ...schedule,
      stakeholderId: 'SH-OWN',
      recipients: ['legit@own-co.example']
    });

    expect(result.reportId).toBeDefined();
    expect(StakeholderReport.create).toHaveBeenCalled();
  });

  it('still reports a malformed cron as malformed, not as not-found', async () => {
    // Ordering matters: the ownership check runs after schedule validation so
    // a bad request is reported as a bad request. Putting a scope refusal
    // before validation broke legitimate SPV creation earlier in this sweep.
    await expect(
      service.scheduleAutomatedDelivery({ ...schedule, schedule: 'not-a-cron' })
    ).rejects.toThrow('Invalid schedule format');
  });

  it('refuses before validating recipients, so no email list is accepted', async () => {
    await expect(
      service.scheduleAutomatedDelivery({ ...schedule, recipients: [] })
    ).rejects.toThrow('Stakeholder not found');
  });
});

describe('getStakeholderReports takes the company itself now (#1068)', () => {
  beforeEach(() => jest.clearAllMocks());

  it("excludes another company's report rows", async () => {
    // #930 post-filtered this in the controller and left the service contract
    // unscoped — its comment said "the service takes no company parameter".
    // That is the same weakness in a different place.
    StakeholderReport.getStakeholderReports.mockResolvedValue([
      { reportId: 'R-OWN', companyId: OWN },
      { reportId: 'R-VICTIM', companyId: VICTIM, name: VICTIM_NAME }
    ]);

    const rows = await service.getStakeholderReports('SH-1', {}, OWN);

    expect(rows.map((r) => r.reportId)).toEqual(['R-OWN']);
    expect(JSON.stringify(rows)).not.toContain(VICTIM_NAME);
  });

  it('excludes rows with no companyId rather than sharing them', async () => {
    StakeholderReport.getStakeholderReports.mockResolvedValue([
      { reportId: 'R-OWN', companyId: OWN },
      { reportId: 'R-ORPHAN' }
    ]);

    const rows = await service.getStakeholderReports('SH-1', {}, OWN);

    expect(rows.map((r) => r.reportId)).toEqual(['R-OWN']);
  });

  it('enforces exact equality, not a prefix match', async () => {
    StakeholderReport.getStakeholderReports.mockResolvedValue([
      { reportId: 'R-NEIGHBOUR', companyId: 'ainative-studio-team' }
    ]);

    const rows = await service.getStakeholderReports('SH-1', {}, 'ainative-studio');

    expect(rows).toEqual([]);
  });

  it('returns everything when no company is passed, for platform callers', async () => {
    // Back-compat, and the path the controller uses for an admin-tier caller.
    StakeholderReport.getStakeholderReports.mockResolvedValue([
      { reportId: 'R-OWN', companyId: OWN },
      { reportId: 'R-VICTIM', companyId: VICTIM }
    ]);

    const rows = await service.getStakeholderReports('SH-1', {});

    expect(rows).toHaveLength(2);
  });
});

describe('the enforcement lives in ONE place (#1068)', () => {
  it('no generator resolves a stakeholder without a company term', () => {
    // Four call sites previously passed only the id. Enforcing inside
    // findStakeholder rather than at each call site means there is exactly one
    // comparison — #984's drift is what happens otherwise: a corrected rule
    // reaches the shared helper and none of the inline copies.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'stakeholderReportService.js'),
      'utf8'
    );

    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // Every call must pass a second argument.
    const calls = code.match(/findStakeholder\([^)]*\)/g) || [];
    expect(calls.length).toBeGreaterThan(3);
    const singleArg = calls.filter((c) => !c.includes(','));
    expect(singleArg).toEqual([]);

    // The bare id-only `Stakeholder.findOne({ stakeholderId })` must appear at
    // most ONCE — inside findStakeholder, where the company comparison
    // immediately follows it. Asserting its total absence was wrong: the
    // enforcement point necessarily performs the unfiltered read before
    // comparing, since ZeroDB substring-matches a companyId filter anyway and
    // the equality check has to happen in JS (#875). A second occurrence
    // elsewhere would be a new unguarded path.
    const bareLookups = code.match(/Stakeholder\.findOne\(\s*\{\s*stakeholderId\s*\}\s*\)/g) || [];
    expect(bareLookups).toHaveLength(1);

    // ...and that one occurrence must be inside findStakeholder, not loose in
    // some other method.
    const guardStart = code.indexOf('const findStakeholder');
    const guardEnd = code.indexOf('class StakeholderReportService');
    expect(guardStart).toBeGreaterThan(-1);
    expect(code.slice(guardStart, guardEnd)).toMatch(
      /Stakeholder\.findOne\(\s*\{\s*stakeholderId\s*\}\s*\)/
    );

    // Anti-vacuity: the comment stripper must not have blanked the file.
    expect(code).toContain('class StakeholderReportService');
  });
});
