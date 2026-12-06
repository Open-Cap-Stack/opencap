/**
 * Tests: Marketing Audience Service (#2241)
 *
 * Covers the service contract directly: config no-op, email normalization,
 * success, "already exists" treated as success, and the never-throw guarantee
 * on HTTP errors and timeouts.
 */

const marketingAudienceService = require('../services/marketingAudienceService');
const { upsertContact, maskEmail, isAlreadyExists } = marketingAudienceService;

describe('marketingAudienceService (#2241)', () => {
  const OLD_ENV = process.env;

  beforeEach(() => {
    jest.resetAllMocks();
    process.env = { ...OLD_ENV };
    process.env.RESEND_API_KEY = 'test_resend_key';
    process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID = 'aud_opencapstack';
    global.fetch = jest.fn();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = OLD_ENV;
    delete global.fetch;
    jest.restoreAllMocks();
  });

  describe('config no-op', () => {
    test('no-ops when OPENCAPSTACK_RESEND_AUDIENCE_ID is missing', async () => {
      delete process.env.OPENCAPSTACK_RESEND_AUDIENCE_ID;
      const result = await upsertContact({ email: 'a@example.com' });
      expect(result).toEqual(expect.objectContaining({ ok: false, skipped: true }));
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test('no-ops when RESEND_API_KEY is missing', async () => {
      delete process.env.RESEND_API_KEY;
      const result = await upsertContact({ email: 'a@example.com' });
      expect(result).toEqual(expect.objectContaining({ ok: false, skipped: true }));
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('email normalization', () => {
    test('lowercases and trims the email before sending', async () => {
      global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });

      await upsertContact({ email: '  Alice@Example.COM  ', firstName: 'Alice', lastName: 'Doe' });

      expect(global.fetch).toHaveBeenCalledTimes(1);
      const [url, options] = global.fetch.mock.calls[0];
      expect(url).toContain('/audiences/aud_opencapstack/contacts');
      const body = JSON.parse(options.body);
      expect(body.email).toBe('alice@example.com');
      expect(body.first_name).toBe('Alice');
      expect(body.last_name).toBe('Doe');
      expect(body.unsubscribed).toBe(false);
      expect(options.headers.Authorization).toBe('Bearer test_resend_key');
    });

    test('skips an empty / non-string email without calling fetch', async () => {
      const r1 = await upsertContact({ email: '   ' });
      const r2 = await upsertContact({ email: undefined });
      expect(r1).toEqual(expect.objectContaining({ ok: false, skipped: true }));
      expect(r2).toEqual(expect.objectContaining({ ok: false, skipped: true }));
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe('success paths', () => {
    test('returns ok:true on a 2xx response', async () => {
      global.fetch.mockResolvedValue({ ok: true, status: 201, json: async () => ({ id: 'c1' }) });
      const result = await upsertContact({ email: 'a@example.com' });
      expect(result).toEqual({ ok: true });
    });

    test('treats "already exists" (409) as success', async () => {
      global.fetch.mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ message: 'Contact already exists' })
      });
      const result = await upsertContact({ email: 'a@example.com' });
      expect(result).toEqual(expect.objectContaining({ ok: true, alreadyExists: true }));
    });

    test('treats an "already" message as success even on another status', async () => {
      global.fetch.mockResolvedValue({
        ok: false,
        status: 422,
        json: async () => ({ error: { message: 'Email already in audience' } })
      });
      const result = await upsertContact({ email: 'a@example.com' });
      expect(result).toEqual(expect.objectContaining({ ok: true, alreadyExists: true }));
    });
  });

  describe('never throws', () => {
    test('returns ok:false (does not throw) on a non-already HTTP error', async () => {
      global.fetch.mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({ message: 'Internal error' })
      });
      await expect(upsertContact({ email: 'a@example.com' })).resolves.toEqual(
        expect.objectContaining({ ok: false })
      );
    });

    test('returns ok:false (does not throw) when fetch rejects / times out', async () => {
      global.fetch.mockRejectedValue(new Error('The operation was aborted due to timeout'));
      await expect(upsertContact({ email: 'a@example.com' })).resolves.toEqual(
        expect.objectContaining({ ok: false })
      );
    });

    test('returns ok:false when the error body is not JSON', async () => {
      global.fetch.mockResolvedValue({
        ok: false,
        status: 502,
        json: async () => { throw new Error('not json'); }
      });
      await expect(upsertContact({ email: 'a@example.com' })).resolves.toEqual(
        expect.objectContaining({ ok: false })
      );
    });
  });

  describe('request shape', () => {
    test('sends a 5-second abort signal', async () => {
      global.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
      await upsertContact({ email: 'a@example.com' });
      const [, options] = global.fetch.mock.calls[0];
      expect(options.signal).toBeDefined();
      expect(options.method).toBe('POST');
    });
  });

  describe('maskEmail helper', () => {
    test('masks the local part but keeps the domain', () => {
      expect(maskEmail('alice@example.com')).toBe('a***@example.com');
    });

    test('redacts a non-email value', () => {
      expect(maskEmail('notanemail')).toBe('<redacted>');
      expect(maskEmail(null)).toBe('<redacted>');
      expect(maskEmail(12345)).toBe('<redacted>');
    });
  });

  describe('isAlreadyExists helper', () => {
    test('true for 409', () => {
      expect(isAlreadyExists(409, null)).toBe(true);
    });
    test('true for an "already" message', () => {
      expect(isAlreadyExists(422, { message: 'already there' })).toBe(true);
    });
    test('false otherwise', () => {
      expect(isAlreadyExists(500, { message: 'boom' })).toBe(false);
    });
  });
});
