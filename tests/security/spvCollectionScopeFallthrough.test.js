/**
 * Regression tests for issue #1762
 *
 * Three collection reads in controllers/SPV.js built their filter with
 *
 *     if (companyId) filter.ParentCompanyID = companyId;
 *
 * so a caller whose resolved companyId was FALSY got an unfiltered read of
 * every tenant's SPVs instead of a refusal:
 *
 *   getSPVsByStatus           GET /api/v1/spvs/status/:status       full rows
 *   getSPVsByComplianceStatus GET /api/v1/spvs/compliance/:status   full rows
 *   getSPVAnalytics           GET /api/v1/spvs/analytics            capital totals
 *
 * The issue was filed against the analytics handler alone. The two row-level
 * ones are worse and were found only by enumerating the siblings in the same
 * file — the #1650 lesson about a one-handler fix to a pattern that recurs.
 *
 * #1033's shape, reached through an explicit `if` rather than through a filter
 * key serialising away, which is why a grep for that signature found none of
 * the three. The analytics handler even documented it: "scope by companyId
 * when available."
 *
 * A FALSY companyId IS REACHABLE, not theoretical. resolveTargetCompanyId
 * (middleware/companyScope.js:601-618) returns null on BOTH branches when the
 * JWT carries no usable companyId, and clerkWebhookController.js:192-200
 * inserts `companyId: null` for Clerk-synced users on a live webhook
 * (app.js:132-145).
 *
 * THE SHAPE OF THE FIX MATTERS, and it is this file's own, not a new rule.
 * getSPVsByParentCompany (#919) already answers the same question: refuse a
 * non-platform caller with no company scope, and let a platform role read
 * across tenants, because that is how an operator legitimately inspects a
 * tenant. So these tests assert BOTH halves. A blanket 400 — the first thing
 * the issue suggested, and what I nearly wrote — would have broken a real
 * super_admin reading platform-wide totals. The defect was never that the wide
 * read exists; it is that it happened by accident, for any role, as the
 * fallthrough of a truthiness check.
 *
 * `admin` is COMPANY-scoped, not platform-wide (#1007/#1008), and all three
 * routes include it in their role list — so a scopeless plain `admin` is
 * asserted to be REFUSED, not granted the wide read.
 *
 * WHY THESE ASSERT ROWS AND FILTERS, NEVER A BARE STATUS CODE. A scopeless
 * caller currently receives a perfectly healthy 200 with the leaked data, so a
 * status assertion passes against the defect — the lesson this repo keeps
 * re-learning (#1550/#1603/#1623).
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/SPV', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  VALID_STATUSES: ['draft', 'in_review', 'raising', 'closing', 'wired', 'canceled'],
  VALID_COMPLIANCE_STATUSES: ['Compliant', 'NonCompliant', 'PendingReview'],
  normalizeStatus: jest.fn((s) => s),
}));

jest.mock('../../models/SPVInvestor', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  VALID_STATUSES: ['invited', 'applied', 'committed', 'wired', 'declined'],
  validators: { isValidStatus: () => true },
}));

const SPV = require('../../models/SPV');
const spvController = require('../../controllers/SPV');

const VICTIM = 'spacetime-industries';
const VICTIM_MARKER = 'victim-spv-deal-marker-1762';

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

/** A caller with NO companyId on the JWT — the scopeless case. */
const scopeless = (role) => ({
  params: {},
  body: {},
  query: {},
  user: { _id: 'u1', userId: 'u1', email: 'u@test.com', role },
});

const scoped = (role, companyId) => ({
  params: {},
  body: {},
  query: {},
  user: { _id: 'u1', userId: 'u1', email: 'u@test.com', role, companyId },
});

const sent = (res) => JSON.stringify(res.json.mock.calls);

/** The tenancy term of every filter the store was actually queried with. */
const queriedCompanies = () =>
  SPV.find.mock.calls.map(([filter]) => filter?.ParentCompanyID ?? filter?.companyId);

/**
 * Whatever is asked for, the store answers with the victim's SPV. So any
 * response carrying the marker proves the read was not pinned to a company —
 * the same arrangement spvListQueryOverride.test.js (#1003) uses.
 */
const VICTIM_ROW = {
  SPVID: 'SPV-VICTIM',
  Name: VICTIM_MARKER,
  Status: 'raising',
  ComplianceStatus: 'Compliant',
  companyId: VICTIM,
  ParentCompanyID: VICTIM,
  ComplianceChecks: [],
};

// Every role these three routes admit that is NOT platform-wide.
const NON_PLATFORM_ROLES = ['founder', 'manager', 'service_provider', 'admin'];

const HANDLERS = [
  {
    name: 'getSPVsByStatus',
    call: (req, res) => {
      req.params.status = 'raising';
      return spvController.getSPVsByStatus(req, res);
    },
  },
  {
    name: 'getSPVsByComplianceStatus',
    call: (req, res) => {
      req.params.status = 'Compliant';
      return spvController.getSPVsByComplianceStatus(req, res);
    },
  },
  {
    name: 'getSPVAnalytics',
    call: (req, res) => spvController.getSPVAnalytics(req, res),
  },
];

describe('#1762 SPV collection reads refuse a scopeless caller instead of widening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    SPV.find.mockResolvedValue([VICTIM_ROW]);
  });

  describe.each(HANDLERS)('$name', ({ call }) => {
    it.each(NON_PLATFORM_ROLES)(
      'a scopeless %s is refused and the store is never queried',
      async (role) => {
        const res = makeRes();
        await call(scopeless(role), res);

        // The load-bearing assertion: no unscoped read happened at all.
        // Filtering a result afterwards would still have run the query, and an
        // empty result is itself an existence oracle (#919's reasoning).
        expect(SPV.find).not.toHaveBeenCalled();
        expect(sent(res)).not.toContain(VICTIM_MARKER);
        expect(res.status).toHaveBeenCalledWith(403);
      }
    );

    it('a scoped caller still reads, pinned to their own company', async () => {
      const res = makeRes();
      await call(scoped('founder', 'ainative-studio'), res);

      expect(SPV.find).toHaveBeenCalled();
      expect(queriedCompanies()).toEqual(['ainative-studio']);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('a scopeless super_admin keeps the deliberate platform-wide read', async () => {
      // The half a blanket 400 would have broken. #919 established that a
      // platform role reading across tenants is how an operator inspects one.
      const res = makeRes();
      await call(scopeless('super_admin'), res);

      expect(SPV.find).toHaveBeenCalled();
      expect(queriedCompanies()).toEqual([undefined]);
      expect(res.status).not.toHaveBeenCalledWith(403);
    });
  });

  /**
   * Anti-vacuity. Every refusal case above asserts `SPV.find` was NOT called,
   * and a handler that threw before reaching the query would satisfy that for
   * the wrong reason. These prove the harness can see a real read, and that the
   * victim row really would have surfaced.
   */
  describe('the harness is capable of observing the leak it denies', () => {
    it('the store returns the victim row when queried', async () => {
      const res = makeRes();
      await HANDLERS[0].call(scoped('founder', 'ainative-studio'), res);
      expect(SPV.find).toHaveBeenCalledTimes(1);
      // The scoped caller's own read DOES carry the marker, because the stub
      // answers every query with it. So the refusal cases' absence of the
      // marker is meaningful rather than an artifact of an empty stub.
      expect(sent(res)).toContain(VICTIM_MARKER);
    });

    it('admin is treated as company-scoped, not platform-wide', async () => {
      // If this ever flips, the refusal cases above silently stop covering the
      // most privileged non-platform role on these routes (#1007/#1008).
      const { isPlatformRole } = require('../../middleware/companyScope');
      expect(isPlatformRole('admin')).toBe(false);
      expect(isPlatformRole('super_admin')).toBe(true);
    });
  });
});
