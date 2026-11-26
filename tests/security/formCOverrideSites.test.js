'use strict';

/**
 * Issue #1126 — the 5 Form C overrides, fixed one site at a time
 *
 * Form C (added in #1041/#1042) matches the DESTRUCTURED override:
 *
 *     const { companyId } = req.body;                    // earlier line
 *     const target = companyId || req.user?.companyId;   // bare identifier
 *
 * Forms A and B required a literal `req.query.companyId` on the override line,
 * so every destructuring handler was invisible to them.
 *
 * WHY EACH SITE WAS READ INDIVIDUALLY RATHER THAN SWEPT
 *
 * Form C produced 6 matches. FIVE were genuine overrides; ONE
 * (securityIssuanceController:325) was already correctly gated on `isAdmin` by
 * #876 and must not be "fixed". A single replacement across all 6 would have
 * rewritten a working gate — which is precisely how #1007's
 * taxDocumentController and SPV.js regressions happened.
 *
 * THE SEVERITY ORDERING MATTERS
 *
 * Three of the five are WRITES, where the client company is persisted:
 *
 *   dataRoomController.createDataRoom   -> ownerCompany: <client value>
 *   safeController.createSAFE           -> companyId:    <client value>
 *   accountantController (queue item)   -> companyId:    <client value>
 *
 * Those are plant vectors, not read leaks: the record survives the request and
 * then looks native to the victim company. dataRoomController is the worst
 * because `ownerCompany` is the #970 alias that left 19 real
 * spacetime-industries rooms exposed, so a planted room inherits that
 * company's member access rules.
 *
 * The assertions therefore check WHAT COMPANY WAS WRITTEN, not just a status
 * code — a handler that refuses after persisting has already planted the row.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/DataRoom', () => ({ create: jest.fn(), findByDataRoomId: jest.fn(), find: jest.fn() }));
jest.mock('../../models/SAFE', () => ({ create: jest.fn(), find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../models/AccountantQueue', () => ({ create: jest.fn(), find: jest.fn() }));
// vestingScheduleController reads through databaseAdapter, not the model
// directly — mocking models/VestingSchedule left the real adapter in place and
// find was never called on the mock.
jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(), findById: jest.fn(), findOne: jest.fn(),
  create: jest.fn(), findByIdAndUpdate: jest.fn(), findByIdAndDelete: jest.fn(),
  count: jest.fn(),
}));

const DataRoom = require('../../models/DataRoom');
const SAFE = require('../../models/SAFE');
const AccountantQueue = require('../../models/AccountantQueue');
const databaseAdapter = require('../../services/databaseAdapter');

const dataRoomController = require('../../controllers/dataRoomController');
const safeController = require('../../controllers/safeController');
const accountantController = require('../../controllers/accountantController');
const vestingController = require('../../controllers/vestingScheduleController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

const ATTACKER = { _id: 'atk', userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const SCOPELESS = { _id: 'nil', userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { _id: 'sa', userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { body = {}, query = {}, params = {} } = {}) => {
  const res = mkRes();
  await handler({ body, query, params, user, ip: '127.0.0.1', get: () => 'UA' }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  DataRoom.create.mockResolvedValue({ dataRoomId: 'dr-new' });
  SAFE.create.mockResolvedValue({ safeId: 'safe-new' });
  AccountantQueue.create.mockResolvedValue({ queueId: 'q-new' });
  databaseAdapter.find.mockResolvedValue([]);
});

describe('Issue #1126 — Form C overrides', () => {
  describe('WRITE paths: the client company must not be persisted', () => {
    it('createDataRoom owns the room to the CALLER, not the body value', async () => {
      await call(dataRoomController.createDataRoom, ATTACKER, {
        body: { name: 'Planted Room', companyId: VICTIM_CO },
      });

      expect(DataRoom.create).toHaveBeenCalled();
      const [record] = DataRoom.create.mock.calls[0];
      // ownerCompany is the #970 alias — a planted room would inherit the
      // victim company's member access rules.
      expect(record.ownerCompany).toBe(ATTACKER_CO);
      expect(record.ownerCompany).not.toBe(VICTIM_CO);
    });

    it('createDataRoom refuses a scopeless caller and persists nothing', async () => {
      const res = await call(dataRoomController.createDataRoom, SCOPELESS, {
        body: { name: 'Planted Room', companyId: VICTIM_CO },
      });

      expect(res.statusCode).toBe(403);
      expect(DataRoom.create).not.toHaveBeenCalled();
    });

    it('createSAFE pins the caller company over the body value', async () => {
      await call(safeController.createSAFE, ATTACKER, {
        body: {
          companyId: VICTIM_CO, investorId: 'i1', investorName: 'J',
          investorEmail: 'j@i.example', investmentAmount: 100000,
          safeType: 'post-money', valuationCap: 5000000,
        },
      });

      expect(SAFE.create).toHaveBeenCalled();
      const [record] = SAFE.create.mock.calls[0];
      // A SAFE is a financial instrument on the victim's cap table.
      expect(record.companyId).toBe(ATTACKER_CO);
      expect(record.companyId).not.toBe(VICTIM_CO);
    });

    it('createSAFE refuses a scopeless caller and persists nothing', async () => {
      const res = await call(safeController.createSAFE, SCOPELESS, {
        body: {
          companyId: VICTIM_CO, investorId: 'i1', investorName: 'J',
          investorEmail: 'j@i.example', investmentAmount: 100000,
          safeType: 'post-money', valuationCap: 5000000,
        },
      });

      expect(res.statusCode).toBe(403);
      expect(SAFE.create).not.toHaveBeenCalled();
    });
  });

  describe('READ path: vesting schedules', () => {
    it('ignores a client-supplied companyId from a non-platform caller', async () => {
      await call(vestingController.getVestingSchedules, ATTACKER, {
        query: { companyId: VICTIM_CO },
      });

      expect(databaseAdapter.find).toHaveBeenCalled();
      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(ATTACKER_CO);
      expect(query.companyId).not.toBe(VICTIM_CO);
    });

    it('still lets a platform operator target another company', async () => {
      await call(vestingController.getVestingSchedules, PLATFORM, {
        query: { companyId: VICTIM_CO },
      });

      const [, query] = databaseAdapter.find.mock.calls[0];
      expect(query.companyId).toBe(VICTIM_CO);
    });
  });

  describe('anti-vacuity', () => {
    it('the legitimate paths genuinely still work', async () => {
      // If every assertion above passed because the handlers now refuse
      // everything, this fails. A fix that is an outage is not a fix.
      await call(dataRoomController.createDataRoom, ATTACKER, { body: { name: 'Mine' } });
      await call(vestingController.getVestingSchedules, ATTACKER, {});

      expect(DataRoom.create).toHaveBeenCalled();
      expect(databaseAdapter.find).toHaveBeenCalled();
    });
  });

  describe('the gated site must stay gated, not be "fixed"', () => {
    it('securityIssuanceController still has its isAdmin ternary', () => {
      // Structural, because this is the 1-of-6 that is CORRECT. #876 wrapped
      // the Form C expression in an isAdmin ternary, so a non-admin never
      // reaches the client value. Rewriting it to resolveTargetCompanyId would
      // be tidier and not a security fix — this assertion exists so nobody
      // "completes" #1126 by changing it.
      const src = require('fs').readFileSync('controllers/securityIssuanceController.js', 'utf8');

      expect(src).toContain('isAdmin');
      expect(src).toMatch(/isAdmin\s*\n?\s*\?\s*\(companyId\s*\|\|/);
    });
  });
});
