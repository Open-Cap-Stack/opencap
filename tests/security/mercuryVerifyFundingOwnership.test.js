'use strict';

/**
 * Issue #1066 — Mercury verifyFunding marked other companies' SAFEs as funded
 *
 * `resolveSafe` resolves by a client-supplied `safeId` (or `_id`) with no
 * company comparison, and verifyFunding then:
 *
 *   - writes Mercury transaction details onto the SAFE (mercuryTransactionId,
 *     verifiedAmount, method: 'mercury_auto')
 *   - transitions its status to 'funded'
 *
 * So a caller who knew or guessed another company's safeId marked THAT
 * company's SAFE as funded — against their own Mercury transactions. That is a
 * cross-tenant financial state write on the instrument governing when equity
 * converts, and the affected company would not notice until a cap-table or
 * 409A review disagreed with reality.
 *
 * Hence every assertion checks the WRITE DID NOT HAPPEN, not just the status
 * code. A refusal arriving after the transition has already marked the SAFE
 * funded.
 *
 * A SECOND BUG, NOT IN THE ORIGINAL REPORT
 *
 * createSnapshot destructured `companyId` from the request BODY and wrote it
 * verbatim, so a caller could file a financial snapshot — balance, burn rate,
 * runway — against another company. Found by checking every export rather than
 * only the named handler.
 *
 * WHAT THIS DELIBERATELY DOES NOT TEST
 *
 * getAccounts / getBalance / getActivityFeed / getFinancialSummary pass
 * req.user.userId to mercuryService, which resolves THAT USER's own stored
 * banking credential. They are scoped by user identity, not company — the
 * correct model for a personal banking integration. Adding a company check
 * would break legitimate access rather than tighten anything, so they are
 * intentionally untouched. A file-level grep reporting "no ownership
 * primitives" is accurate but misleading here: two of six handlers needed one.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/mercuryService', () => ({
  searchTransactions: jest.fn(),
  getAccounts: jest.fn(),
  getTransactions: jest.fn(),
}));
jest.mock('../../services/zerodbService', () => ({
  insertRow: jest.fn(),
  queryTable: jest.fn(),
  createTable: jest.fn(),
}));
jest.mock('../../models/SAFE', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  canTransitionTo: jest.fn(),
  // Issue #1350: `transitionTo` was missing from this mock, so calling it threw
  // `TypeError: not a function`. That used to be invisible — verifyFunding's
  // catch block swallowed every failure and still answered 200 — so the two
  // legitimate-path cases below passed while the handler was actually failing
  // its write. #1350 makes an unrecorded verification report 500 instead, which
  // surfaced the gap. Mocked properly rather than loosening the assertions.
  transitionTo: jest.fn(),
}));

const mercuryService = require('../../services/mercuryService');
const zerodbService = require('../../services/zerodbService');
const SAFE = require('../../models/SAFE');
const controller = require('../../controllers/mercuryController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

const VICTIM_SAFE = {
  safeId: 'SAFE-VICTIM',
  _id: 'safe-victim-oid',
  companyId: VICTIM_CO,
  investmentAmount: 250000,
  status: 'signed',
  investorName: 'VICTIM_INVESTOR_MARKER',
};

const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, body = {}) => {
  const res = mkRes();
  await controller[handler]({ body, params: {}, query: {}, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  SAFE.findOne.mockResolvedValue(VICTIM_SAFE);
  SAFE.canTransitionTo.mockReturnValue(true);
  SAFE.updateOne.mockResolvedValue({ modifiedCount: 1 });
  // #1350: the status flip and its evidence are now one write through here.
  SAFE.transitionTo.mockResolvedValue({ ...VICTIM_SAFE, status: 'funded' });
  SAFE.findByIdAndUpdate.mockResolvedValue({ ...VICTIM_SAFE, status: 'funded' });
  // A matching wire exists, so without the ownership check the handler would
  // succeed and mark the victim's SAFE funded.
  // searchTransactions resolves an ARRAY, not { transactions }. Getting this
  // wrong initially made the two legitimate-path cases fail with a TypeError
  // rather than a 200 — worth noting, because a suite where only the refusal
  // cases pass looks like a working fix and is actually an outage.
  mercuryService.searchTransactions.mockResolvedValue([
    { id: 'txn-1', amount: -250000, postedAt: '2026-01-01' },
  ]);
  zerodbService.insertRow.mockResolvedValue({ row_id: 'snap-1' });
});

describe('Issue #1066 — Mercury funding verification ownership', () => {
  describe('verifyFunding must not touch another company\'s SAFE', () => {
    it('refuses a cross-company caller and writes nothing', async () => {
      const res = await call('verifyFunding', ATTACKER, { safeId: 'SAFE-VICTIM', amount: 250000 });

      // 404 not 403: safeIds must not be enumerable.
      expect(res.statusCode).toBe(404);
      // The decisive assertions. A matching transaction WAS available, so
      // without the guard this call transitioned the SAFE to 'funded'.
      expect(SAFE.updateOne).not.toHaveBeenCalled();
      expect(SAFE.findByIdAndUpdate).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_INVESTOR_MARKER');
    });

    it('does not even search Mercury for a foreign SAFE', async () => {
      // Ownership is checked before the external call, so an attacker cannot
      // use this endpoint to probe their own Mercury history against someone
      // else's SAFE amount either.
      await call('verifyFunding', ATTACKER, { safeId: 'SAFE-VICTIM', amount: 250000 });

      expect(mercuryService.searchTransactions).not.toHaveBeenCalled();
    });

    it('refuses a scopeless caller', async () => {
      const res = await call('verifyFunding', SCOPELESS, { safeId: 'SAFE-VICTIM', amount: 250000 });

      expect(res.statusCode).toBe(404);
      expect(SAFE.updateOne).not.toHaveBeenCalled();
    });

    it('still verifies funding for the owning company', async () => {
      // Anti-vacuity: the handler must still work, or the fix is just an outage.
      const res = await call('verifyFunding', OWNER, { safeId: 'SAFE-VICTIM', amount: 250000 });

      expect(res.statusCode).toBe(200);
      expect(mercuryService.searchTransactions).toHaveBeenCalled();
    });

    it('allows a platform operator across companies', async () => {
      const res = await call('verifyFunding', PLATFORM, { safeId: 'SAFE-VICTIM', amount: 250000 });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('untenanted SAFEs (#970)', () => {
    it('refuses a SAFE whose company cannot be determined', async () => {
      SAFE.findOne.mockResolvedValue({ safeId: 'SAFE-ORPHAN', _id: 'o', status: 'signed', investmentAmount: 1000 });

      const res = await call('verifyFunding', OWNER, { safeId: 'SAFE-ORPHAN', amount: 1000 });

      expect(res.statusCode).toBe(404);
      expect(SAFE.updateOne).not.toHaveBeenCalled();
    });
  });

  describe('createSnapshot: companyId was client-supplied (not in the report)', () => {
    it('ignores a body-supplied companyId and pins the caller\'s', async () => {
      await call('createSnapshot', ATTACKER, {
        companyId: VICTIM_CO, accountId: 'acct-1', accountName: 'Ops', balance: 100000,
      });

      expect(zerodbService.insertRow).toHaveBeenCalled();
      const [, snapshot] = zerodbService.insertRow.mock.calls[0];
      expect(snapshot.companyId).toBe(ATTACKER_CO);
      expect(snapshot.companyId).not.toBe(VICTIM_CO);
    });

    it('refuses a scopeless caller with 403, not a 400 asking for companyId', async () => {
      // The old 400 'companyId is required' would tell a scopeless caller to
      // supply the very input this fix removes.
      const res = await call('createSnapshot', SCOPELESS, {
        accountId: 'acct-1', accountName: 'Ops', balance: 100000,
      });

      expect(res.statusCode).toBe(403);
      expect(zerodbService.insertRow).not.toHaveBeenCalled();
    });
  });
});
