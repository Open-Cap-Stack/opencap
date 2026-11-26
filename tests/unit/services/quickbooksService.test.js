/**
 * QuickBooks Service Unit Tests
 * Issue #762 (epic #759): core Intuit QuickBooks Online API client
 *
 * Acceptance criteria under test:
 *   - unit tests mock the Intuit API and verify token refresh, retry
 *     behaviour, and error handling
 *   - the service does not leak raw QuickBooks credentials or tokens in logs
 *
 * The token-rotation cases carry the most weight. Intuit invalidates the
 * refresh token it was just handed and returns a new one, so a refresh that
 * does not persist the replacement leaves the connection permanently dead —
 * unrecoverable without the user reconnecting by hand. These tests assert the
 * persist, not just the refresh.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('axios');

// Issue #1294: a FACTORY mock, not a bare auto-mock.
//
// `jest.mock('../../../models/AccountingConnection')` with no factory still
// LOADS the real module to derive the auto-mock's shape. That pulls in
// models/base/ZeroDBModel -> services/zerodbService, which is a singleton built
// at require time (`module.exports = new ZeroDBService()`): its constructor
// calls `axios.create(...)` and then `this.client.interceptors.request.use(...)`.
// Under the auto-mocked `axios` above, `axios.create` returns undefined, so
// `.interceptors` threw before a single test ran — the suite reported
// `Tests: 0 total`, which at a glance is indistinguishable from a clean pass.
//
// A factory never evaluates the real module, so the transitive ZeroDB import
// never happens. Chosen over making zerodbService's client lazy: that touches
// 33 `this.client` call sites in a service every model depends on, which is a
// large blast radius for what is currently a single affected test file (checked
// every other `jest.mock('axios')` suite — none of them crash).
//
// Only the five members quickbooksService and these tests actually use. Listing
// them explicitly rather than spreading the real module is the point: adding a
// sixth should fail loudly here, not silently resolve to an auto-mock.
jest.mock('../../../models/AccountingConnection', () => ({
  findByCompany: jest.fn(),
  decryptTokens: jest.fn(),
  encryptToken: jest.fn(),
  updateOne: jest.fn(),
  sanitize: jest.fn()
}));

const axios = require('axios');
const AccountingConnection = require('../../../models/AccountingConnection');

const COMPANY = 'COMP-OWN';
const REALM = '4620816365000000000';

// Env vars the module reads at load time must be set BEFORE the require below.
process.env.QUICKBOOKS_CLIENT_ID = process.env.QUICKBOOKS_CLIENT_ID || 'test-client-id';
process.env.QUICKBOOKS_CLIENT_SECRET = process.env.QUICKBOOKS_CLIENT_SECRET || 'test-client-secret';
delete process.env.QUICKBOOKS_API_BASE_URL;
delete process.env.QUICKBOOKS_ENVIRONMENT;

const quickbooksService = require('../../../services/quickbooksService');

/** A stored connection row with a token that is still comfortably valid. */
const freshConnection = (over = {}) => ({
  connectionId: 'conn-1',
  companyId: COMPANY,
  provider: 'quickbooks',
  externalCompanyId: REALM,
  accessTokenEncoded: 'ignored',
  accessTokenEncrypted: 'enc(access)',
  refreshTokenEncrypted: 'enc(refresh)',
  tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  status: 'active',
  ...over,
});

/** A stored connection whose access token is inside the refresh skew. */
const staleConnection = (over = {}) => freshConnection({
  tokenExpiresAt: new Date(Date.now() + 60 * 1000).toISOString(),
  ...over,
});

const queryResponse = (entity, rows) => ({ data: { QueryResponse: { [entity]: rows } } });

const httpError = (status, extra = {}) => {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, data: {}, headers: {}, ...extra };
  return err;
};

beforeEach(() => {
  jest.clearAllMocks();

  process.env.QUICKBOOKS_CLIENT_ID = 'test-client-id';
  process.env.QUICKBOOKS_CLIENT_SECRET = 'test-client-secret';
  process.env.QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN = 'test-verifier';
  AccountingConnection.findByCompany.mockResolvedValue(freshConnection());
  AccountingConnection.decryptTokens.mockImplementation((c) => ({
    accessToken: c?.accessTokenEncrypted ? 'plain-access' : null,
    refreshToken: c?.refreshTokenEncrypted ? 'plain-refresh' : null,
  }));
  AccountingConnection.encryptToken.mockImplementation((t) => `enc(${t})`);
  AccountingConnection.updateOne.mockResolvedValue({});
  AccountingConnection.sanitize.mockImplementation((c) => {
    if (!c) return c;
    const s = { ...c };
    delete s.accessTokenEncrypted;
    delete s.refreshTokenEncrypted;
    return s;
  });
});

describe('quickbooksService', () => {
  describe('configuration', () => {
    it('reports configured when client id and secret are present', () => {
      expect(quickbooksService.isConfigured()).toBe(true);
    });

    it('reports not configured when the client secret is missing', () => {
      delete process.env.QUICKBOOKS_CLIENT_SECRET;
      expect(quickbooksService.isConfigured()).toBe(false);
    });

    // The base URL is resolved once at module load, so this asserts the
    // default chosen for THIS process (no QUICKBOOKS_ENVIRONMENT set) rather
    // than re-importing — a defaulting mistake here would point every read at
    // production, so it is worth pinning.
    it('defaults to the sandbox host so a misconfigured deploy reads nobody real', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      expect(axios.get.mock.calls[0][0]).toContain('sandbox-quickbooks.api.intuit.com');
    });
  });

  describe('reads', () => {
    it('fetches deposits for the connected realm', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', [{ Id: '1', TotalAmt: 500000 }]));

      const rows = await quickbooksService.getDeposits(COMPANY);

      expect(rows).toHaveLength(1);
      const [url, config] = axios.get.mock.calls[0];
      expect(url).toContain(`/v3/company/${REALM}/query`);
      expect(config.params.query).toContain('SELECT * FROM Deposit');
      expect(config.headers.Authorization).toBe('Bearer plain-access');
    });

    it.each([
      ['getPayments', 'Payment'],
      ['getJournalEntries', 'JournalEntry'],
      ['getAccounts', 'Account'],
      ['getVendors', 'Vendor'],
      ['getCustomers', 'Customer'],
    ])('%s queries the %s entity', async (method, entity) => {
      axios.get.mockResolvedValue(queryResponse(entity, [{ Id: 'x' }]));

      const rows = await quickbooksService[method](COMPANY);

      expect(rows).toHaveLength(1);
      expect(axios.get.mock.calls[0][1].params.query).toContain(`FROM ${entity}`);
    });

    it('adds an incremental WHERE clause when updatedSince is given', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY, { updatedSince: '2026-01-01' });

      expect(axios.get.mock.calls[0][1].params.query).toContain("WHERE TxnDate >= '2026-01-01'");
    });

    it('rejects an unsupported entity rather than building a blind query', async () => {
      await expect(quickbooksService.queryEntity(COMPANY, 'Invoice')).rejects.toThrow(/Unsupported/);
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('pages until a short page arrives', async () => {
      const full = Array.from({ length: 1000 }, (_, i) => ({ Id: String(i) }));
      axios.get
        .mockResolvedValueOnce(queryResponse('Deposit', full))
        .mockResolvedValueOnce(queryResponse('Deposit', [{ Id: 'last' }]));

      const rows = await quickbooksService.getDeposits(COMPANY);

      expect(rows).toHaveLength(1001);
      expect(axios.get).toHaveBeenCalledTimes(2);
      expect(axios.get.mock.calls[0][1].params.query).toContain('STARTPOSITION 1');
      expect(axios.get.mock.calls[1][1].params.query).toContain('STARTPOSITION 1001');
    });

    it('stops at maxPages so one huge company cannot loop unbounded', async () => {
      const full = Array.from({ length: 1000 }, (_, i) => ({ Id: String(i) }));
      axios.get.mockResolvedValue(queryResponse('Deposit', full));

      await quickbooksService.getDeposits(COMPANY, { maxPages: 3 });

      expect(axios.get).toHaveBeenCalledTimes(3);
    });

    it('escapes a quote in a caller-supplied date so it cannot alter the query', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY, { updatedSince: "2026-01-01' OR '1'='1" });

      const { query } = axios.get.mock.calls[0][1].params;
      expect(query).not.toContain("OR '1'='1'");
      expect(query).toContain("\\'");
    });
  });

  describe('tenant isolation', () => {
    it('resolves the connection through the company-scoped lookup', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      expect(AccountingConnection.findByCompany).toHaveBeenCalledWith(COMPANY, 'quickbooks');
    });

    it('refuses with no companyId rather than reading an arbitrary connection', async () => {
      await expect(quickbooksService.getDeposits(undefined)).rejects.toThrow(/companyId is required/);
      expect(AccountingConnection.findByCompany).not.toHaveBeenCalled();
    });

    it('uses the realm from the stored row, never from an argument', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        freshConnection({ externalCompanyId: 'stored-realm' })
      );
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY, { externalCompanyId: 'attacker-realm' });

      expect(axios.get.mock.calls[0][0]).toContain('/v3/company/stored-realm/');
      expect(axios.get.mock.calls[0][0]).not.toContain('attacker-realm');
    });

    it('reports a clear error when QuickBooks is not connected', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(null);

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/not connected/);
    });

    it('refuses a revoked connection', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(freshConnection({ status: 'revoked' }));

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/disconnected/);
      expect(axios.get).not.toHaveBeenCalled();
    });
  });

  describe('token refresh', () => {
    const refreshOk = {
      data: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expires_in: 3600,
      },
    };

    it('refreshes pre-emptively when the token is inside the skew window', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      axios.post.mockResolvedValue(refreshOk);
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.get.mock.calls[0][1].headers.Authorization).toBe('Bearer new-access');
    });

    it('does NOT refresh when the token is still comfortably valid', async () => {
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      expect(axios.post).not.toHaveBeenCalled();
    });

    it('PERSISTS the rotated refresh token — the unrecoverable failure if skipped', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      axios.post.mockResolvedValue(refreshOk);
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      const [query, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(query).toEqual({ connectionId: 'conn-1' });
      expect(update.refreshTokenEncrypted).toBe('enc(new-refresh)');
      expect(update.accessTokenEncrypted).toBe('enc(new-access)');
      expect(update.status).toBe('active');
    });

    it('does not clobber a working refresh token when Intuit returns none', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      axios.post.mockResolvedValue({ data: { access_token: 'new-access', expires_in: 3600 } });
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update).not.toHaveProperty('refreshTokenEncrypted');
      expect(update.accessTokenEncrypted).toBe('enc(new-access)');
    });

    it('stores a future expiry derived from expires_in', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      axios.post.mockResolvedValue(refreshOk);
      axios.get.mockResolvedValue(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(new Date(update.tokenExpiresAt).getTime()).toBeGreaterThan(Date.now());
    });

    it('marks the connection expired when the refresh is refused', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      axios.post.mockRejectedValue(httpError(400, { data: { error: 'invalid_grant' } }));

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/token refresh failed/i);

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update.status).toBe('expired');
      expect(update.lastSyncError).toMatch(/refresh failed/i);
    });

    it('marks the connection expired when no refresh token is stored', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        staleConnection({ refreshTokenEncrypted: null })
      );

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/no refresh token/i);
      expect(axios.post).not.toHaveBeenCalled();

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update.status).toBe('expired');
    });

    it('refreshes once and reissues on a mid-flight 401', async () => {
      axios.get
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce(queryResponse('Deposit', [{ Id: 'ok' }]));
      axios.post.mockResolvedValue(refreshOk);

      const rows = await quickbooksService.getDeposits(COMPANY);

      expect(rows).toHaveLength(1);
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('does not loop when the reissue also 401s', async () => {
      axios.get.mockRejectedValue(httpError(401));
      axios.post.mockResolvedValue(refreshOk);

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/request failed/i);
      expect(axios.post).toHaveBeenCalledTimes(1);
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('requires the OAuth client credentials to refresh at all', async () => {
      delete process.env.QUICKBOOKS_CLIENT_SECRET;
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/CLIENT_ID and QUICKBOOKS_CLIENT_SECRET/);
    });
  });

  describe('retry behaviour', () => {
    it.each([429, 502, 503, 504])('retries a transient %s and then succeeds', async (status) => {
      axios.get
        .mockRejectedValueOnce(httpError(status))
        .mockResolvedValueOnce(queryResponse('Deposit', [{ Id: 'ok' }]));

      const rows = await quickbooksService.getDeposits(COMPANY);

      expect(rows).toHaveLength(1);
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it.each(['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT'])('retries network error %s', async (code) => {
      const err = new Error('socket problem');
      err.code = code;
      axios.get.mockRejectedValueOnce(err).mockResolvedValueOnce(queryResponse('Deposit', []));

      await quickbooksService.getDeposits(COMPANY);

      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('does NOT retry a 400 — a bad request will stay bad', async () => {
      axios.get.mockRejectedValue(httpError(400));

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow();
      expect(axios.get).toHaveBeenCalledTimes(1);
    });

    it('does NOT retry a 401 inside _withRetry — refresh handles that instead', async () => {
      axios.get.mockRejectedValueOnce(httpError(401)).mockResolvedValueOnce(queryResponse('Deposit', []));
      axios.post.mockResolvedValue({ data: { access_token: 'a', refresh_token: 'r', expires_in: 3600 } });

      await quickbooksService.getDeposits(COMPANY);

      // Two GETs total: the 401 and the single post-refresh reissue. A retry
      // of the same token inside _withRetry would make it three.
      expect(axios.get).toHaveBeenCalledTimes(2);
    });

    it('gives up after the attempt cap', async () => {
      const fn = jest.fn().mockRejectedValue(httpError(503));

      await expect(quickbooksService._internal._withRetry(fn, 3)).rejects.toThrow();
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('honours a Retry-After header rather than guessing', async () => {
      const fn = jest.fn()
        .mockRejectedValueOnce(httpError(429, { headers: { 'retry-after': '0' } }))
        .mockResolvedValueOnce('ok');

      await expect(quickbooksService._internal._withRetry(fn, 3)).resolves.toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });

  describe('error handling', () => {
    it('translates 403 into a scopes hint', async () => {
      axios.get.mockRejectedValue(httpError(403));

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/scopes/);
    });

    it('translates an exhausted 429 into a rate-limit message', async () => {
      // Issue #1294: this case had never run — the suite crashed at require
      // time — and it times out as written. `retry-after: '0'` reads like "no
      // delay", but _withRetry only honours the header when it is > 0
      // (`retryAfter > 0 ? retryAfter * 1000 : status === 429 ? 2000 * attempt`),
      // so 0 falls through to the 429 backoff: 2s then 4s across three
      // attempts, 6s total, past Jest's 5s default. The sibling case above
      // survives only because it uses mockRejectedValueOnce and so retries just
      // once.
      //
      // Fixed by exercising the header-honouring branch with a real small
      // value instead of raising the timeout: a 6-second unit test that passes
      // is still a 6-second unit test, and bumping the limit would hide the
      // same trap from the next person who adds a retry case.
      jest.useFakeTimers({ doNotFake: ['nextTick'] });
      axios.get.mockRejectedValue(httpError(429, { headers: { 'retry-after': '0.001' } }));

      const pending = expect(quickbooksService.getDeposits(COMPANY))
        .rejects.toThrow(/rate limit/i);
      await jest.runAllTimersAsync();
      await pending;
      jest.useRealTimers();
    });

    it('surfaces an Intuit Fault code and message', async () => {
      axios.get.mockRejectedValue(httpError(400, {
        data: { Fault: { Error: [{ code: '4001', Message: 'Invalid query' }] } },
      }));

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/4001 Invalid query/);
    });

    it('refuses a connection with no realm id', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        freshConnection({ externalCompanyId: null })
      );

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/realm id/);
    });
  });

  describe('no token leakage (acceptance criterion)', () => {
    it('keeps the bearer token out of a thrown error message', async () => {
      // Reproduce the real leak route: axios attaches the full request config,
      // headers included, to the error it throws.
      const err = httpError(500);
      err.config = { headers: { Authorization: 'Bearer plain-access' } };
      err.message = 'failed with Bearer plain-access in the message';
      axios.get.mockRejectedValue(err);

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow(/\[REDACTED\]/);
      await expect(quickbooksService.getDeposits(COMPANY)).rejects.not.toThrow(/plain-access/);
    });

    it('redacts a refresh token echoed in an error payload', () => {
      const err = new Error("refresh_token: abc123XYZtokenvalue rejected");
      expect(quickbooksService._internal._safeErrorMessage(err)).toContain('[REDACTED]');
      expect(quickbooksService._internal._safeErrorMessage(err)).not.toContain('abc123XYZtokenvalue');
    });

    it('never puts a token in the refresh-failure message written to the row', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(staleConnection());
      const err = httpError(400);
      err.message = 'bad grant for refresh_token plainRefreshSecret99';
      axios.post.mockRejectedValue(err);

      await expect(quickbooksService.getDeposits(COMPANY)).rejects.toThrow();

      const [, update] = AccountingConnection.updateOne.mock.calls[0];
      expect(update.lastSyncError).not.toContain('plainRefreshSecret99');
      expect(update.lastSyncError).toContain('[REDACTED]');
    });
  });

  describe('getConnectionStatus', () => {
    it('reports not connected with no row', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(null);

      await expect(quickbooksService.getConnectionStatus(COMPANY)).resolves.toMatchObject({
        connected: false,
        provider: 'quickbooks',
      });
    });

    it('reports not connected with no companyId, without a lookup', async () => {
      await expect(quickbooksService.getConnectionStatus(undefined)).resolves.toMatchObject({
        connected: false,
      });
      expect(AccountingConnection.findByCompany).not.toHaveBeenCalled();
    });

    it('reports connected and never returns token ciphertext', async () => {
      const status = await quickbooksService.getConnectionStatus(COMPANY);

      expect(status.connected).toBe(true);
      expect(status.externalCompanyId).toBe(REALM);
      expect(JSON.stringify(status)).not.toContain('enc(access)');
      expect(JSON.stringify(status)).not.toContain('enc(refresh)');
    });

    it('reports connected=false for an expired connection while still showing why', async () => {
      AccountingConnection.findByCompany.mockResolvedValue(
        freshConnection({ status: 'expired', lastSyncError: 'reconnect required' })
      );

      const status = await quickbooksService.getConnectionStatus(COMPANY);

      expect(status.connected).toBe(false);
      expect(status.status).toBe('expired');
      expect(status.lastSyncError).toBe('reconnect required');
    });
  });

  describe('getCompanyInfo and getReport', () => {
    it('returns the company profile', async () => {
      axios.get.mockResolvedValue({ data: { CompanyInfo: { CompanyName: 'AINative Studio' } } });

      await expect(quickbooksService.getCompanyInfo(COMPANY)).resolves.toMatchObject({
        CompanyName: 'AINative Studio',
      });
    });

    it('fetches a named report', async () => {
      axios.get.mockResolvedValue({ data: { Header: { ReportName: 'BalanceSheet' } } });

      await quickbooksService.getReport(COMPANY, 'BalanceSheet', { start_date: '2026-01-01' });

      expect(axios.get.mock.calls[0][0]).toContain('/reports/BalanceSheet');
      expect(axios.get.mock.calls[0][1].params.start_date).toBe('2026-01-01');
    });

    it('rejects a non-alphabetic report name instead of building the path', async () => {
      await expect(quickbooksService.getReport(COMPANY, '../companyinfo/1')).rejects.toThrow(/alphabetic/);
      expect(axios.get).not.toHaveBeenCalled();
    });

    it('returns null rather than failing the sync when reports are not permitted', async () => {
      axios.get.mockRejectedValue(httpError(403));

      await expect(quickbooksService.getReport(COMPANY, 'ProfitAndLoss')).resolves.toBeNull();
    });
  });

  describe('verifyWebhookSignature', () => {
    // eslint-disable-next-line global-require
    const crypto = require('crypto');
    const body = '{"eventNotifications":[]}';
    const sign = (secret, payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64');

    it('accepts a correctly signed body', () => {
      expect(quickbooksService.verifyWebhookSignature(body, sign('test-verifier', body))).toBe(true);
    });

    it('rejects a body signed with the wrong secret', () => {
      expect(quickbooksService.verifyWebhookSignature(body, sign('wrong', body))).toBe(false);
    });

    it('rejects a tampered body', () => {
      const sig = sign('test-verifier', body);
      expect(quickbooksService.verifyWebhookSignature('{"tampered":true}', sig)).toBe(false);
    });

    it('FAILS CLOSED when the verifier token is unset (the #1062/#947 bug)', () => {
      delete process.env.QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN;

      // A valid-looking signature must still be refused: the Mercury webhook
      // bug was verification returning true when the secret was missing.
      expect(quickbooksService.verifyWebhookSignature(body, sign('anything', body))).toBe(false);
    });

    it('rejects a missing signature or body', () => {
      expect(quickbooksService.verifyWebhookSignature(body, undefined)).toBe(false);
      expect(quickbooksService.verifyWebhookSignature(undefined, 'sig')).toBe(false);
    });

    it('rejects a short signature without throwing on the length mismatch', () => {
      expect(quickbooksService.verifyWebhookSignature(body, 'tooshort')).toBe(false);
    });
  });
});
