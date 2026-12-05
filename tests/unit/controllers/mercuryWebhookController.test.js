/**
 * Mercury Webhook Controller Unit Tests
 * Issue #678: Mercury webhook handler
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  createTable: jest.fn(),
  insertRow: jest.fn(),
  queryRows: jest.fn(),
}));

jest.mock('../../../models/User', () => ({
  findByUserId: jest.fn(),
}));

const httpMocks = require('node-mocks-http');
const zerodbService = require('../../../services/zerodbService');
const User = require('../../../models/User');
const controller = require('../../../controllers/mercuryWebhookController');

// #947: SAFE-matching is now scoped to the company that owns the Mercury
// connection the event arrived on, resolved from MERCURY_OWNER_USER_ID. Without
// that binding nothing is attributable, so these tests establish it.
const OWNER_USER_ID = 'webhook-owner';
const OWNER_COMPANY = 'webhook-company';

describe('MercuryWebhookController', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    jest.clearAllMocks();
    zerodbService.insertRow.mockResolvedValue({ row_id: 'evt-1' });
    process.env.MERCURY_OWNER_USER_ID = OWNER_USER_ID;
    User.findByUserId.mockResolvedValue({ userId: OWNER_USER_ID, companyId: OWNER_COMPANY });
  });

  afterEach(() => {
    delete process.env.MERCURY_OWNER_USER_ID;
  });

  describe('handleWebhook', () => {
    // #1336: Mercury delivery bodies carry a resource-change envelope
    // (id, resourceType, resourceId, operationType, occurredAt, mergePatch, …),
    // NOT a `type` string or a `data` object. The handler routes on the
    // COMBINATION `${resourceType}.${operationType}`, reads changed fields from
    // `mergePatch`, and NEVER 400s a payload — a typeless verification probe
    // returns 200 so Mercury can create the webhook.

    it('should return 200 (NOT 400) for a bare verification-probe body', async () => {
      // This is the bug that blocked webhook creation: Mercury's setup probe
      // sends a minimal/empty body and abandons creation on any non-2xx.
      req.body = {};
      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
    });

    it('should process a real transaction.created envelope', async () => {
      req.body = {
        id: 'evt_1',
        resourceType: 'transaction',
        resourceId: 'txn_1',
        operationType: 'created',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { amount: 50000, status: 'sent' },
      };
      zerodbService.queryRows.mockResolvedValue({ data: [] });

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.success).toBe(true);
      expect(data.received).toBe('transaction.created');
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'mercury_events',
        expect.objectContaining({
          eventType: 'transaction.created',
          resourceType: 'transaction',
          operationType: 'created',
          amount: 50000,
        })
      );
    });

    it('should match an incoming credit to a pending SAFE via mergePatch.amount', async () => {
      req.body = {
        id: 'evt_2',
        resourceType: 'transaction',
        resourceId: 'txn_2',
        operationType: 'created',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { amount: 250000, status: 'sent' },
      };
      zerodbService.queryRows.mockResolvedValue({
        data: [{
          row_data: {
            safeId: 'safe_match',
            // The SAFE must belong to the receiving company to be matched (#947).
            companyId: OWNER_COMPANY,
            investmentAmount: 250000,
            status: 'fully_signed',
          },
        }],
      });

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'mercury_events',
        expect.objectContaining({
          matchedSafeId: 'safe_match',
        })
      );
      // The SAFE read is filtered by the receiving company, not platform-wide.
      expect(zerodbService.queryRows).toHaveBeenCalledWith(
        'safes',
        { companyId: OWNER_COMPANY },
        expect.any(Object)
      );
    });

    it('should process a status-only transaction.updated with no amount in mergePatch', async () => {
      req.body = {
        id: 'evt_3',
        resourceType: 'transaction',
        resourceId: 'txn_1',
        operationType: 'updated',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { status: 'posted' }, // no amount — must not crash
      };

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(res._getJSONData().received).toBe('transaction.updated');
      expect(zerodbService.insertRow).toHaveBeenCalledWith(
        'mercury_events',
        expect.objectContaining({ eventType: 'transaction.updated', amount: null })
      );
    });

    it('should accept an account.updated envelope (unhandled combination) with 200', async () => {
      req.body = {
        id: 'evt_4',
        resourceType: 'account',
        resourceId: 'acct_1',
        operationType: 'updated',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { name: 'Operating' },
      };

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(res._getJSONData().received).toBe('account.updated');
    });

    it('should accept an unknown resourceType (e.g. cardTransaction) with 200', async () => {
      req.body = {
        id: 'evt_5',
        resourceType: 'cardTransaction',
        resourceId: 'card_1',
        operationType: 'created',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { amount: 1200 },
      };

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
      expect(res._getJSONData().received).toBe('cardTransaction.created');
    });

    it('should still return 200 even if DB write fails', async () => {
      zerodbService.insertRow.mockRejectedValue(new Error('DB write failed'));
      req.body = {
        id: 'evt_7',
        resourceType: 'transaction',
        resourceId: 'txn_3',
        operationType: 'created',
        occurredAt: '2026-12-05T00:00:00Z',
        mergePatch: { amount: 1000 },
      };

      await controller.handleWebhook(req, res);
      expect(res.statusCode).toBe(200);
    });
  });

  describe('ensureMercuryEventsTable', () => {
    it('should call createTable for mercury_events', async () => {
      zerodbService.createTable.mockResolvedValueOnce({});
      await controller.ensureMercuryEventsTable();
      expect(zerodbService.createTable).toHaveBeenCalledWith(
        'mercury_events',
        expect.objectContaining({ fields: expect.any(Object) })
      );
    });

    it('should not throw when table already exists', async () => {
      zerodbService.createTable.mockRejectedValueOnce({
        response: { status: 409 },
        message: 'already exists',
      });
      await expect(controller.ensureMercuryEventsTable()).resolves.not.toThrow();
    });
  });
});
