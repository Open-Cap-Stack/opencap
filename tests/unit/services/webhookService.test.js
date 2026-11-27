/**
 * Issue #1642: the `findByIdAndUpdate` assertions below expect the row's
 * BUSINESS id (`webhookId` / `deliveryId`), not `._id`.
 *
 * webhookService used to address these rows by `._id`, which ZeroDB rows never
 * carry — the adapter's unwrap attaches only `row_id` (#1178) — so every
 * update was issued with `undefined` and rejected by the #818 falsy-id guard.
 * Both loops swallow per-item errors, so the endpoints answered 200 while no
 * bookkeeping was written at all.
 *
 * These fixtures set BOTH `_id` and the business id, so the old assertions
 * passed against a mock while the real calls threw. Only the expectation
 * changed; the fixtures are untouched.
 */
/**
 * Webhook Service Unit Tests
 * Issue #118: Build Webhook System
 * TDD Red Phase: Tests written before implementation
 */
process.env.SKIP_DB_SETUP = 'true';

// Mock dependencies before requiring the service
jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  delete: jest.fn(),
  update: jest.fn()
}));

/**
 * Mock axios for HTTP requests.
 *
 * Issue #1531: webhook delivery now goes through `utils/safeOutboundRequest`,
 * which calls `axios(config)` so it can pin a checked DNS answer via the
 * `lookup` option — `axios.post(url, data, config)` has nowhere to put that.
 * So the mock has to be CALLABLE, not just an object with `.post`.
 *
 * `axiosPost` below preserves every assertion this suite already made: it
 * re-expresses each `axios(config)` call in the old positional
 * (url, data, config) shape, so the signature/header/payload expectations are
 * unchanged rather than weakened to fit the new transport.
 */
jest.mock('axios', () => {
  const fn = jest.fn();
  fn.post = jest.fn();
  fn.get = jest.fn();
  fn.create = jest.fn(() => ({ post: jest.fn(), get: jest.fn() }));
  return fn;
});

// Mock uuid
jest.mock('uuid', () => ({
  v4: jest.fn(() => '12345678-1234-1234-1234-123456789012')
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const axios = require('axios');
const crypto = require('crypto');

/**
 * #1531: a view of the callable axios mock in the old positional shape.
 *
 * Delivery is now `axios({ method, url, data, headers, ... })`. This adapts
 * each recorded call back to (url, data, config) so the existing expectations
 * below still assert the same things — that the signed payload, the HMAC
 * header and the webhook's custom headers reach the transport.
 */
const axiosPost = {
  get mock() {
    return {
      calls: axios.mock.calls
        .filter(([config]) => config && (config.method === 'post' || config.method === 'POST'))
        .map(([{ url, data, ...rest }]) => [url, data, rest]),
    };
  },
  mockResolvedValue: (value) => axios.mockResolvedValue(value),
  mockRejectedValue: (value) => axios.mockRejectedValue(value),
  mockResolvedValueOnce: (value) => axios.mockResolvedValueOnce(value),
};

/**
 * #1531: resolve every hostname these fixtures use to a public address.
 *
 * `safeOutboundRequest` resolves the target before connecting and refuses
 * internal answers. Without a stub, these tests depend on real DNS for
 * `api.example.com` — a network dependency in a unit suite, and one that
 * (correctly) denies delivery when it fails to resolve.
 */
jest.mock('dns', () => {
  const actual = jest.requireActual('dns');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    },
  };
});

describe('WebhookService', () => {
  let webhookService;

  beforeEach(() => {
    // Reset module cache and clear mocks before each test
    jest.clearAllMocks();
    // Re-require to get fresh instance with mocks in place
    jest.isolateModules(() => {
      webhookService = require('../../../services/webhookService');
    });
  });

  describe('registerWebhook', () => {
    const validWebhookData = {
      companyId: 'company123',
      name: 'Test Webhook',
      url: 'https://api.example.com/webhook',
      events: ['stakeholder.created', 'stakeholder.updated'],
      description: 'A test webhook'
    };

    it('should register a new webhook successfully', async () => {
      const mockSavedWebhook = {
        _id: 'webhook123',
        webhookId: 'WH-12345678',
        ...validWebhookData,
        secret: 'generated-secret',
        status: 'active'
      };
      databaseAdapter.create.mockResolvedValue(mockSavedWebhook);

      const result = await webhookService.registerWebhook(validWebhookData);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Webhook',
        expect.objectContaining({
          companyId: 'company123',
          name: 'Test Webhook',
          url: 'https://api.example.com/webhook',
          events: ['stakeholder.created', 'stakeholder.updated'],
          status: 'active'
        })
      );
      expect(result).toHaveProperty('webhookId');
      expect(result).toHaveProperty('secret');
    });

    it('should generate a unique webhookId', async () => {
      databaseAdapter.create.mockResolvedValue({
        webhookId: 'WH-ABC12345',
        ...validWebhookData
      });

      const result = await webhookService.registerWebhook(validWebhookData);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Webhook',
        expect.objectContaining({
          webhookId: expect.stringMatching(/^WH-/)
        })
      );
    });

    it('should generate a secure secret for signature verification', async () => {
      databaseAdapter.create.mockResolvedValue({
        ...validWebhookData,
        secret: 'random-secret-key'
      });

      const result = await webhookService.registerWebhook(validWebhookData);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Webhook',
        expect.objectContaining({
          secret: expect.any(String)
        })
      );
    });

    it('should set default retry configuration', async () => {
      databaseAdapter.create.mockResolvedValue({
        ...validWebhookData,
        retryConfig: { maxRetries: 3, retryDelay: 60000 }
      });

      const result = await webhookService.registerWebhook(validWebhookData);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Webhook',
        expect.objectContaining({
          retryConfig: expect.objectContaining({
            maxRetries: expect.any(Number),
            retryDelay: expect.any(Number)
          })
        })
      );
    });

    it('should allow custom retry configuration', async () => {
      const customRetryWebhook = {
        ...validWebhookData,
        retryConfig: { maxRetries: 5, retryDelay: 30000 }
      };
      databaseAdapter.create.mockResolvedValue(customRetryWebhook);

      const result = await webhookService.registerWebhook(customRetryWebhook);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'Webhook',
        expect.objectContaining({
          retryConfig: { maxRetries: 5, retryDelay: 30000 }
        })
      );
    });

    it('should throw error for invalid URL', async () => {
      const invalidWebhook = { ...validWebhookData, url: 'not-a-valid-url' };

      await expect(webhookService.registerWebhook(invalidWebhook))
        .rejects.toThrow('Invalid URL format');
    });

    it('should throw error for localhost URLs (SSRF protection)', async () => {
      const localhostWebhook = { ...validWebhookData, url: 'https://localhost/webhook' };

      await expect(webhookService.registerWebhook(localhostWebhook))
        .rejects.toThrow('Internal URLs not allowed');
    });

    it('should throw error for private IP URLs (SSRF protection)', async () => {
      const privateIpWebhook = { ...validWebhookData, url: 'https://192.168.1.1/webhook' };

      await expect(webhookService.registerWebhook(privateIpWebhook))
        .rejects.toThrow('Internal URLs not allowed');
    });

    it('should throw error for AWS metadata URL (SSRF protection)', async () => {
      const metadataWebhook = { ...validWebhookData, url: 'http://169.254.169.254/latest/meta-data/' };

      await expect(webhookService.registerWebhook(metadataWebhook))
        .rejects.toThrow('Internal URLs not allowed');
    });

    it('should throw error for empty events array', async () => {
      const invalidWebhook = { ...validWebhookData, events: [] };

      await expect(webhookService.registerWebhook(invalidWebhook))
        .rejects.toThrow('At least one event type is required');
    });
  });

  describe('triggerWebhook', () => {
    const mockWebhook = {
      _id: 'webhook123',
      webhookId: 'WH-12345678',
      companyId: 'company123',
      url: 'https://api.example.com/webhook',
      secret: 'webhook-secret',
      events: ['stakeholder.created'],
      status: 'active',
      retryConfig: { maxRetries: 3, retryDelay: 60000 },
      headers: { 'X-Custom-Header': 'value' }
    };

    const eventPayload = {
      eventType: 'stakeholder.created',
      data: {
        stakeholderId: 'sh-123',
        name: 'John Doe',
        email: 'john@example.com'
      }
    };

    it('should trigger webhook successfully', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200, data: { received: true } });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockWebhook);

      const result = await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls[0]).toEqual([
        mockWebhook.url,
        expect.objectContaining({
          event: 'stakeholder.created',
          data: eventPayload.data
        }),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-Webhook-Signature': expect.any(String)
          })
        })
      ]
      );
    });

    it('should include HMAC signature in request headers', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls[0]).toEqual([
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Webhook-Signature': expect.any(String)
          })
        })
      ]
      );
    });

    it('should create delivery record on success', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200, data: { received: true } });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123', status: 'success' });

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'WebhookDelivery',
        expect.objectContaining({
          webhookId: mockWebhook.webhookId,
          eventType: 'stakeholder.created',
          status: 'success'
        })
      );
    });

    it('should create delivery record with failed status on error', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockRejectedValue(new Error('Connection timeout'));
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123', status: 'failed' });

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'WebhookDelivery',
        expect.objectContaining({
          webhookId: mockWebhook.webhookId,
          eventType: 'stakeholder.created',
          status: 'failed',
          response: expect.objectContaining({
            error: expect.any(String)
          })
        })
      );
    });

    it('should skip webhooks that are not subscribed to the event', async () => {
      const webhookWithoutEvent = {
        ...mockWebhook,
        events: ['document.created']
      };
      databaseAdapter.find.mockResolvedValue([webhookWithoutEvent]);

      const result = await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls).toHaveLength(0);
    });

    it('should skip paused webhooks', async () => {
      // The service only queries active webhooks, so paused webhooks won't be returned
      // Return empty array to simulate no active webhooks matching
      databaseAdapter.find.mockResolvedValue([]);

      const result = await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls).toHaveLength(0);
      expect(result.triggered).toBe(0);
    });

    it('should update webhook lastTriggeredAt on successful delivery', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockWebhook);

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        mockWebhook.webhookId,
        expect.objectContaining({
          lastTriggeredAt: expect.any(Date)
        }),
        expect.any(Object)
      );
    });

    it('should increment failureCount on failed delivery', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockRejectedValue(new Error('Connection timeout'));
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockWebhook);

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        mockWebhook.webhookId,
        expect.objectContaining({
          $inc: { failureCount: 1 }
        }),
        expect.any(Object)
      );
    });

    it('should trigger multiple webhooks for the same event', async () => {
      const webhook2 = { ...mockWebhook, _id: 'webhook456', webhookId: 'WH-87654321' };
      databaseAdapter.find.mockResolvedValue([mockWebhook, webhook2]);
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls).toHaveLength(2);
    });

    it('should include custom headers in request', async () => {
      databaseAdapter.find.mockResolvedValue([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.create.mockResolvedValue({ deliveryId: 'DEL-123' });

      await webhookService.triggerWebhook('stakeholder.created', eventPayload.data, 'company123');

      expect(axiosPost.mock.calls[0]).toEqual([
        expect.any(String),
        expect.any(Object),
        expect.objectContaining({
          headers: expect.objectContaining({
            'X-Custom-Header': 'value'
          })
        })
      ]
      );
    });
  });

  describe('verifyWebhookSignature', () => {
    it('should return true for valid signature', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });
      const secret = 'webhook-secret';
      // Generate the correct signature using the service
      const signature = webhookService.generateSignature(payload, secret);

      const result = webhookService.verifyWebhookSignature(payload, signature, secret);

      expect(result).toBe(true);
    });

    it('should return false for invalid signature', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });
      const secret = 'webhook-secret';
      const correctSignature = webhookService.generateSignature(payload, secret);
      // Create an invalid signature with same length
      const invalidSignature = correctSignature.replace(/./g, 'a');

      const result = webhookService.verifyWebhookSignature(payload, invalidSignature, secret);

      expect(result).toBe(false);
    });

    it('should use SHA256 for HMAC calculation', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });
      const secret = 'webhook-secret';
      const signature = webhookService.generateSignature(payload, secret);

      // SHA256 produces 64 character hex string
      expect(signature).toHaveLength(64);
    });

    it('should handle empty payload', () => {
      const secret = 'webhook-secret';
      const signature = webhookService.generateSignature('', secret);

      const result = webhookService.verifyWebhookSignature('', signature, secret);

      expect(result).toBe(true);
    });
  });

  describe('retryFailedDeliveries', () => {
    const mockFailedDelivery = {
      _id: 'delivery123',
      deliveryId: 'DEL-12345678',
      webhookId: 'WH-12345678',
      eventType: 'stakeholder.created',
      payload: { data: { id: '123' } },
      status: 'failed',
      attempts: 1,
      nextRetryAt: new Date(Date.now() - 1000) // Past due
    };

    const mockWebhook = {
      _id: 'webhook123',
      webhookId: 'WH-12345678',
      url: 'https://api.example.com/webhook',
      secret: 'webhook-secret',
      status: 'active',
      retryConfig: { maxRetries: 3, retryDelay: 60000 }
    };

    it('should retry failed deliveries that are due', async () => {
      databaseAdapter.find
        .mockResolvedValueOnce([mockFailedDelivery]) // Find failed deliveries
        .mockResolvedValueOnce([mockWebhook]); // Find webhook
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        ...mockFailedDelivery,
        status: 'success',
        attempts: 2
      });

      const result = await webhookService.retryFailedDeliveries();

      expect(axiosPost.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'WebhookDelivery',
        mockFailedDelivery.deliveryId,
        expect.objectContaining({
          status: 'success',
          attempts: 2
        }),
        expect.any(Object)
      );
    });

    it('should increment attempts on retry', async () => {
      databaseAdapter.find
        .mockResolvedValueOnce([mockFailedDelivery])
        .mockResolvedValueOnce([mockWebhook]);
      axiosPost.mockRejectedValue(new Error('Still failing'));
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        ...mockFailedDelivery,
        attempts: 2
      });

      await webhookService.retryFailedDeliveries();

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'WebhookDelivery',
        mockFailedDelivery.deliveryId,
        expect.objectContaining({
          attempts: 2
        }),
        expect.any(Object)
      );
    });

    it('should calculate next retry time with exponential backoff', async () => {
      // Use 1 attempt so after incrementing it will still have retries left (max is 3)
      const deliveryWith1Attempt = { ...mockFailedDelivery, attempts: 1 };
      databaseAdapter.find
        .mockResolvedValueOnce([deliveryWith1Attempt])
        .mockResolvedValueOnce([mockWebhook]);
      axiosPost.mockRejectedValue(new Error('Still failing'));
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

      await webhookService.retryFailedDeliveries();

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'WebhookDelivery',
        deliveryWith1Attempt.deliveryId,
        expect.objectContaining({
          attempts: 2,
          nextRetryAt: expect.any(Date)
        }),
        expect.any(Object)
      );
    });

    it('should mark delivery as permanently failed after max retries', async () => {
      const maxRetriesDelivery = { ...mockFailedDelivery, attempts: 3 };
      databaseAdapter.find
        .mockResolvedValueOnce([maxRetriesDelivery])
        .mockResolvedValueOnce([mockWebhook]);
      axiosPost.mockRejectedValue(new Error('Still failing'));
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

      await webhookService.retryFailedDeliveries();

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'WebhookDelivery',
        maxRetriesDelivery.deliveryId,
        expect.objectContaining({
          status: 'failed',
          nextRetryAt: null
        }),
        expect.any(Object)
      );
    });

    it('should skip retries for paused webhooks', async () => {
      const pausedWebhook = { ...mockWebhook, status: 'paused' };
      databaseAdapter.find
        .mockResolvedValueOnce([mockFailedDelivery])
        .mockResolvedValueOnce([pausedWebhook]);

      await webhookService.retryFailedDeliveries();

      expect(axiosPost.mock.calls).toHaveLength(0);
    });

    it('should return count of successful retries', async () => {
      databaseAdapter.find
        .mockResolvedValueOnce([mockFailedDelivery])
        .mockResolvedValueOnce([mockWebhook]);
      axiosPost.mockResolvedValue({ status: 200 });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        ...mockFailedDelivery,
        status: 'success'
      });

      const result = await webhookService.retryFailedDeliveries();

      expect(result).toHaveProperty('retried');
      expect(result).toHaveProperty('succeeded');
      expect(result).toHaveProperty('failed');
    });
  });

  describe('getDeliveryHistory', () => {
    const mockDeliveries = [
      {
        deliveryId: 'DEL-001',
        webhookId: 'WH-12345678',
        eventType: 'stakeholder.created',
        status: 'success',
        createdAt: new Date('2024-01-15')
      },
      {
        deliveryId: 'DEL-002',
        webhookId: 'WH-12345678',
        eventType: 'stakeholder.updated',
        status: 'failed',
        createdAt: new Date('2024-01-14')
      }
    ];

    it('should return delivery history for a webhook', async () => {
      databaseAdapter.find.mockResolvedValue(mockDeliveries);

      const result = await webhookService.getDeliveryHistory('WH-12345678');

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'WebhookDelivery',
        { webhookId: 'WH-12345678' },
        expect.objectContaining({
          sort: { createdAt: -1 }
        })
      );
      expect(result).toHaveLength(2);
    });

    it('should support pagination with limit and offset', async () => {
      databaseAdapter.find.mockResolvedValue(mockDeliveries.slice(0, 1));

      const result = await webhookService.getDeliveryHistory('WH-12345678', { limit: 1, offset: 0 });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'WebhookDelivery',
        { webhookId: 'WH-12345678' },
        expect.objectContaining({
          limit: 1,
          skip: 0
        })
      );
    });

    it('should filter by status', async () => {
      databaseAdapter.find.mockResolvedValue([mockDeliveries[1]]);

      const result = await webhookService.getDeliveryHistory('WH-12345678', { status: 'failed' });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'WebhookDelivery',
        { webhookId: 'WH-12345678', status: 'failed' },
        expect.any(Object)
      );
    });

    it('should filter by date range', async () => {
      const startDate = new Date('2024-01-01');
      const endDate = new Date('2024-01-31');
      databaseAdapter.find.mockResolvedValue(mockDeliveries);

      const result = await webhookService.getDeliveryHistory('WH-12345678', {
        startDate,
        endDate
      });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'WebhookDelivery',
        expect.objectContaining({
          webhookId: 'WH-12345678',
          createdAt: {
            $gte: startDate,
            $lte: endDate
          }
        }),
        expect.any(Object)
      );
    });

    it('should return empty array for non-existent webhook', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      const result = await webhookService.getDeliveryHistory('WH-NONEXISTENT');

      expect(result).toEqual([]);
    });
  });

  describe('generateSignature', () => {
    it('should generate HMAC SHA256 signature', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });
      const secret = 'webhook-secret';

      const signature = webhookService.generateSignature(payload, secret);

      // SHA256 hex signature is 64 characters
      expect(signature).toHaveLength(64);
      expect(typeof signature).toBe('string');
    });

    it('should produce consistent signatures for same input', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });
      const secret = 'webhook-secret';

      const signature1 = webhookService.generateSignature(payload, secret);
      const signature2 = webhookService.generateSignature(payload, secret);

      expect(signature1).toBe(signature2);
    });

    it('should produce different signatures for different secrets', () => {
      const payload = JSON.stringify({ event: 'test', data: {} });

      const signature1 = webhookService.generateSignature(payload, 'secret1');
      const signature2 = webhookService.generateSignature(payload, 'secret2');

      expect(signature1).not.toBe(signature2);
    });
  });

  describe('updateWebhook', () => {
    it('should update webhook configuration', async () => {
      const updates = { name: 'Updated Webhook', events: ['document.created'] };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: 'webhook123',
        webhookId: 'WH-12345678',
        ...updates
      });

      const result = await webhookService.updateWebhook('webhook123', updates);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        'webhook123',
        updates,
        { new: true }
      );
      expect(result.name).toBe('Updated Webhook');
    });

    it('should not allow updating secret directly', async () => {
      const updates = { secret: 'new-secret' };

      await expect(webhookService.updateWebhook('webhook123', updates))
        .rejects.toThrow('Cannot update secret directly');
    });
  });

  describe('regenerateSecret', () => {
    it('should generate a new secret for webhook', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: 'webhook123',
        secret: 'new-random-secret'
      });

      const result = await webhookService.regenerateSecret('webhook123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        'webhook123',
        expect.objectContaining({ secret: expect.any(String) }),
        { new: true }
      );
      expect(result.secret).toBeDefined();
    });
  });

  describe('pauseWebhook', () => {
    it('should pause an active webhook', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: 'webhook123',
        status: 'paused'
      });

      const result = await webhookService.pauseWebhook('webhook123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        'webhook123',
        { status: 'paused' },
        { new: true }
      );
      expect(result.status).toBe('paused');
    });
  });

  describe('resumeWebhook', () => {
    it('should resume a paused webhook', async () => {
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({
        _id: 'webhook123',
        status: 'active',
        failureCount: 0
      });

      const result = await webhookService.resumeWebhook('webhook123');

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'Webhook',
        'webhook123',
        { status: 'active', failureCount: 0 },
        { new: true }
      );
      expect(result.status).toBe('active');
    });
  });

  describe('deleteWebhook', () => {
    it('should delete webhook and its delivery history', async () => {
      databaseAdapter.findByIdAndDelete.mockResolvedValue({ _id: 'webhook123', webhookId: 'WH-12345678' });
      databaseAdapter.delete = jest.fn().mockResolvedValue({ deletedCount: 5 });

      const result = await webhookService.deleteWebhook('webhook123');

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('Webhook', 'webhook123');
    });
  });
});
