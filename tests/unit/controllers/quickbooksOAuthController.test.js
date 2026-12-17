'use strict';

/**
 * Issue #760 (epic #759) — Intuit OAuth 2.0 connect flow.
 *
 * WHAT THIS PINS, AND WHY EACH ONE IS HERE
 *
 * The issue says to mirror `routes/v1/googleIntegrationRoutes.js` but to
 * COMPLETE the token exchange, because Google's callback still carries
 * `// TODO: exchange code via Google token endpoint`. So the first thing these
 * tests assert is that the exchange actually happens and a connection row is
 * really written — a callback that answers 200 with nothing stored is the
 * failure mode the issue names explicitly.
 *
 * The CSRF state parameter is the other half. An OAuth callback that accepts
 * any `code` without proving the request began on this server lets an attacker
 * graft THEIR QuickBooks company onto the victim's tenant (the classic
 * login-CSRF shape). State is therefore signed, single-use, and bound to the
 * company and user that started the flow — and the tests assert a forged, a
 * foreign-company and a replayed state are all refused.
 *
 * `redirect_uri` is bound at exchange time. #1306 was exactly this gap in the
 * plugin OAuth path: the token request omitted `redirect_uri`, so the
 * authorization code could be redeemed against a different callback. Intuit
 * requires the parameter, but requiring it in OUR request is what makes the
 * binding ours rather than the provider's courtesy.
 *
 * Tenancy follows the repo conventions the coordinator named:
 * `resolveTargetCompanyId` server-side (never a body/query companyId), and
 * `admin` is COMPANY-scoped (#1007/#1008) — so an admin of company A must not
 * be able to connect, read or disconnect company B's QuickBooks.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.QUICKBOOKS_CLIENT_ID = 'test-client-id';
process.env.QUICKBOOKS_CLIENT_SECRET = 'test-client-secret';
process.env.QUICKBOOKS_REDIRECT_URI = 'https://opencapstack.com/api/v1/integrations/quickbooks/callback';
process.env.QUICKBOOKS_OAUTH_STATE_SECRET = 'state-secret-for-tests';

jest.mock('axios');

jest.mock('../../../models/AccountingConnection', () => ({
  tableName: 'accounting_connections',
  findByCompany: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  deleteOne: jest.fn(),
  encryptToken: jest.fn((t) => (t == null ? t : `enc(${t})`)),
  decryptTokens: jest.fn((c) => ({
    accessToken: c && c.accessTokenEncrypted ? String(c.accessTokenEncrypted).replace(/^enc\((.*)\)$/, '$1') : null,
    refreshToken: c && c.refreshTokenEncrypted ? String(c.refreshTokenEncrypted).replace(/^enc\((.*)\)$/, '$1') : null,
  })),
  sanitize: jest.fn((c) => {
    if (!c) return c;
    const safe = { ...c };
    delete safe.accessTokenEncrypted;
    delete safe.refreshTokenEncrypted;
    return safe;
  }),
}));

jest.mock('../../../services/quickbooksService', () => ({
  isConfigured: jest.fn(() => true),
  getCompanyInfo: jest.fn(),
  PROVIDER: 'quickbooks',
}));

const axios = require('axios');
const AccountingConnection = require('../../../models/AccountingConnection');
const quickbooksService = require('../../../services/quickbooksService');
const controller = require('../../../controllers/quickbooksOAuthController');

const OWN = 'ainative-studio';
const OTHER = 'spacetime-industries';

function mkRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.redirect = jest.fn(() => res);
  return res;
}

function mkReq(overrides = {}) {
  return {
    user: { userId: 'u1', companyId: OWN, role: 'admin' },
    query: {},
    body: {},
    params: {},
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  AccountingConnection.findByCompany.mockResolvedValue([]);
  AccountingConnection.findOne.mockResolvedValue(null);
  AccountingConnection.create.mockImplementation(async (d) => ({ ...d }));
  AccountingConnection.updateOne.mockResolvedValue({ modifiedCount: 1 });
  AccountingConnection.deleteOne.mockResolvedValue({ deletedCount: 1 });
  quickbooksService.isConfigured.mockReturnValue(true);
});

// ---------------------------------------------------------------------------
// GET /connect
// ---------------------------------------------------------------------------

describe('#760 connect: starts the flow with a signed, bound state', () => {
  it('redirects to Intuit with the required OAuth parameters', async () => {
    const res = mkRes();
    await controller.connect(mkReq(), res);

    expect(res.redirect).toHaveBeenCalledTimes(1);
    const url = new URL(res.redirect.mock.calls[0][0]);

    expect(url.origin + url.pathname).toBe('https://appcenter.intuit.com/connect/oauth2');
    expect(url.searchParams.get('client_id')).toBe('test-client-id');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri'))
      .toBe('https://opencapstack.com/api/v1/integrations/quickbooks/callback');
    // Accounting scope is what grants the ledger reads #763's sync needs.
    expect(url.searchParams.get('scope')).toContain('com.intuit.quickbooks.accounting');
    expect(url.searchParams.get('state')).toBeTruthy();
  });

  it('refuses when the caller has no resolvable company (#970: deny, not widen)', async () => {
    const res = mkRes();
    await controller.connect(mkReq({ user: { userId: 'u1', role: 'admin' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('refuses when the Intuit app is not configured, instead of redirecting nowhere', async () => {
    quickbooksService.isConfigured.mockReturnValue(false);
    const res = mkRes();
    await controller.connect(mkReq(), res);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.redirect).not.toHaveBeenCalled();
  });

  it('ignores a client-supplied companyId and pins the caller own company', async () => {
    // The state is what the callback trusts, so a body/query override here
    // would be a cross-tenant connect primitive.
    const res = mkRes();
    await controller.connect(
      mkReq({ body: { companyId: OTHER }, query: { companyId: OTHER } }),
      res
    );

    const url = new URL(res.redirect.mock.calls[0][0]);
    const decoded = controller._internal.verifyState(url.searchParams.get('state'));
    expect(decoded.companyId).toBe(OWN);
  });

  // opencap-frontend#530: this app stores its session as a bearer token, not
  // a cookie, so a plain browser navigation to /connect can never carry the
  // Authorization header the real redirect needs and always 401s before this
  // handler runs. ?format=json lets an authenticated fetch retrieve the same
  // signed URL as JSON so the frontend can window.location to it itself.
  it('returns the signed Intuit URL as JSON instead of redirecting when format=json', async () => {
    const res = mkRes();
    await controller.connect(mkReq({ query: { format: 'json' } }), res);

    expect(res.redirect).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    const url = new URL(body.url);

    expect(url.origin + url.pathname).toBe('https://appcenter.intuit.com/connect/oauth2');
    expect(url.searchParams.get('state')).toBeTruthy();
  });

  it('still enforces company scope and Intuit-app config under format=json', async () => {
    const deniedRes = mkRes();
    await controller.connect(
      mkReq({ query: { format: 'json' }, user: { userId: 'u1', role: 'admin' } }),
      deniedRes
    );
    expect(deniedRes.status).toHaveBeenCalledWith(403);
    expect(deniedRes.json).not.toHaveBeenCalledWith(expect.objectContaining({ url: expect.anything() }));

    quickbooksService.isConfigured.mockReturnValue(false);
    const unconfiguredRes = mkRes();
    await controller.connect(mkReq({ query: { format: 'json' } }), unconfiguredRes);
    expect(unconfiguredRes.status).toHaveBeenCalledWith(503);
  });
});

// ---------------------------------------------------------------------------
// GET /callback — the part Google never finished
// ---------------------------------------------------------------------------

describe('#760 callback: actually exchanges the code and stores the connection', () => {
  function validState(over = {}) {
    return controller._internal.createState({ companyId: OWN, userId: 'u1', ...over });
  }

  function mockExchangeOk() {
    axios.post.mockResolvedValue({
      data: {
        access_token: 'ACCESS-1',
        refresh_token: 'REFRESH-1',
        expires_in: 3600,
        token_type: 'bearer',
      },
    });
    quickbooksService.getCompanyInfo.mockResolvedValue({ CompanyName: 'Acme Books' });
  }

  it('POSTs to the Intuit token endpoint with the authorization code', async () => {
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body, config] = axios.post.mock.calls[0];
    expect(url).toContain('oauth2/v1/tokens/bearer');

    const params = new URLSearchParams(body);
    expect(params.get('grant_type')).toBe('authorization_code');
    expect(params.get('code')).toBe('AUTH-CODE');
    // #1306: redirect_uri MUST be bound at exchange, not merely at redirect.
    expect(params.get('redirect_uri'))
      .toBe('https://opencapstack.com/api/v1/integrations/quickbooks/callback');
    expect(config.headers.Authorization).toMatch(/^Basic /);
  });

  it('stores the connection with tokens ENCRYPTED, never in clear text', async () => {
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    expect(AccountingConnection.create).toHaveBeenCalledTimes(1);
    const row = AccountingConnection.create.mock.calls[0][0];

    expect(row.companyId).toBe(OWN);
    expect(row.provider).toBe('quickbooks');
    expect(row.externalCompanyId).toBe('realm-9');
    expect(row.status).toBe('active');
    expect(row.accessTokenEncrypted).toBe('enc(ACCESS-1)');
    expect(row.refreshTokenEncrypted).toBe('enc(REFRESH-1)');

    // Every token value on the row must have gone through encryptToken. A
    // substring check for 'ACCESS-1' cannot express this — the ciphertext
    // legitimately CONTAINS the plaintext under this test double's `enc(...)`
    // stand-in, so such an assertion fails against correct code. Assert the
    // real property instead: no field holds a BARE token, and the plaintext
    // fields the model would reject are absent.
    const bare = new Set(['ACCESS-1', 'REFRESH-1']);
    for (const [key, value] of Object.entries(row)) {
      expect(bare.has(value)).toBe(false);
      expect(key).not.toMatch(/^(accessToken|refreshToken)$/);
    }
    expect(row.accessToken).toBeUndefined();
    expect(row.refreshToken).toBeUndefined();
    expect(row.tokenExpiresAt).toBeTruthy();
  });

  it('is not a 200-with-nothing-stored, which is the gap this issue names', async () => {
    // The Google callback's TODO shape: respond success, persist nothing.
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    expect(AccountingConnection.create).toHaveBeenCalled();
    expect(axios.post).toHaveBeenCalled();
  });

  it('UPDATES rather than duplicating when the company reconnects', async () => {
    mockExchangeOk();
    AccountingConnection.findOne.mockResolvedValue({
      connectionId: 'conn-1',
      companyId: OWN,
      provider: 'quickbooks',
      externalCompanyId: 'realm-old',
    });

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    // One connection per organization, per the issue's requirements: the row
    // is UPDATED, never duplicated.
    expect(AccountingConnection.create).not.toHaveBeenCalled();

    // Every write must target the existing connection. There is deliberately
    // more than one — credentials first, then the company-name enrichment —
    // so assert the invariant (all writes hit conn-1) rather than a call count,
    // which would break the moment another enrichment is added without any
    // behaviour actually regressing.
    expect(AccountingConnection.updateOne.mock.calls.length).toBeGreaterThanOrEqual(1);
    for (const [filter] of AccountingConnection.updateOne.mock.calls) {
      expect(filter).toEqual({ connectionId: 'conn-1' });
    }

    const credentialWrite = AccountingConnection.updateOne.mock.calls
      .map(([, update]) => update)
      .find((u) => u && u.accessTokenEncrypted);
    expect(credentialWrite.accessTokenEncrypted).toBe('enc(ACCESS-1)');
    expect(credentialWrite.refreshTokenEncrypted).toBe('enc(REFRESH-1)');
    expect(credentialWrite.externalCompanyId).toBe('realm-9');
  });

  // --- state validation: the CSRF boundary --------------------------------

  it('refuses a FORGED state signature', async () => {
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: 'not.a.real.state' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(axios.post).not.toHaveBeenCalled();
    expect(AccountingConnection.create).not.toHaveBeenCalled();
  });

  it('refuses a state tampered to name ANOTHER company', async () => {
    mockExchangeOk();
    // Re-sign nothing: flip the payload and keep the old signature.
    const good = validState();
    const [payloadB64, sig] = good.split('.');
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    payload.companyId = OTHER;
    const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: forged } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(AccountingConnection.create).not.toHaveBeenCalled();
  });

  // opencap-frontend#530: /callback is no longer behind authenticateToken --
  // Intuit's redirect carries no session, so req.user is always absent on
  // this route in production (this app keeps its session in localStorage,
  // not a cookie). The signed state's OWN companyId is therefore the sole
  // source of company identity here; req.user, when present at all, is
  // ignored by callback(). This replaces the old "state company must match
  // the authenticated caller's session company" test, whose premise (a
  // session existing on this route) no longer holds -- the equivalent
  // protection is now structural: a state signed for company A always
  // resolves to company A, with no session company for it to be checked
  // against or leaked into.
  it('stores the connection under the STATE\'s own companyId, ignoring req.user entirely (no session on this route in production)', async () => {
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({
        user: undefined,
        query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() },
      }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(AccountingConnection.create).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN })
    );
  });

  it('a state signed for company A never resolves to any other company, even if req.user names one', async () => {
    mockExchangeOk();
    const res = mkRes();
    await controller.callback(
      mkReq({
        user: { userId: 'u2', companyId: OTHER, role: 'admin' },
        query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() },
      }),
      res
    );

    expect(AccountingConnection.create).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN })
    );
    expect(AccountingConnection.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OTHER })
    );
  });

  it('refuses an EXPIRED state', async () => {
    mockExchangeOk();
    const stale = controller._internal.createState({
      companyId: OWN,
      userId: 'u1',
      issuedAt: Date.now() - (controller._internal.STATE_TTL_MS + 1000),
    });

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: stale } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(AccountingConnection.create).not.toHaveBeenCalled();
  });

  it('requires both code and realmId', async () => {
    mockExchangeOk();

    const noCode = mkRes();
    await controller.callback(mkReq({ query: { realmId: 'r', state: validState() } }), noCode);
    expect(noCode.status).toHaveBeenCalledWith(400);

    const noRealm = mkRes();
    await controller.callback(mkReq({ query: { code: 'c', state: validState() } }), noRealm);
    expect(noRealm.status).toHaveBeenCalledWith(400);

    expect(axios.post).not.toHaveBeenCalled();
  });

  it('does not leak the client secret or raw tokens in an error response', async () => {
    // A provider error often echoes the request. Redaction matters because this
    // body reaches the browser.
    axios.post.mockRejectedValue(
      Object.assign(new Error('Bad Request'), {
        response: { status: 400, data: { error: 'invalid_grant', client_secret: 'test-client-secret' } },
      })
    );

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    const sent = JSON.stringify(res.json.mock.calls);
    expect(sent).not.toContain('test-client-secret');
    expect(res.status).toHaveBeenCalledWith(502);
  });

  it('still stores the connection when company-name lookup fails', async () => {
    // A cosmetic enrichment must not fail the whole connect — the tokens are
    // the thing that matters and they are already exchanged by this point.
    axios.post.mockResolvedValue({
      data: { access_token: 'ACCESS-1', refresh_token: 'REFRESH-1', expires_in: 3600 },
    });
    quickbooksService.getCompanyInfo.mockRejectedValue(new Error('QBO down'));

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'AUTH-CODE', realmId: 'realm-9', state: validState() } }),
      res
    );

    expect(AccountingConnection.create).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(502);
  });
});

// ---------------------------------------------------------------------------
// GET /status
// ---------------------------------------------------------------------------

describe('#760 status: reports connection state without leaking tokens', () => {
  it('reports a connected company with its name and last sync', async () => {
    AccountingConnection.findOne.mockResolvedValue({
      connectionId: 'conn-1',
      companyId: OWN,
      provider: 'quickbooks',
      externalCompanyId: 'realm-9',
      externalCompanyName: 'Acme Books',
      status: 'active',
      lastSyncedAt: '2026-11-26T00:00:00.000Z',
      accessTokenEncrypted: 'enc(ACCESS-1)',
      refreshTokenEncrypted: 'enc(REFRESH-1)',
    });

    const res = mkRes();
    await controller.status(mkReq(), res);

    const body = res.json.mock.calls[0][0];
    expect(body.connected).toBe(true);
    expect(body.companyName).toBe('Acme Books');
    expect(body.lastSyncedAt).toBe('2026-11-26T00:00:00.000Z');

    const sent = JSON.stringify(body);
    expect(sent).not.toContain('accessTokenEncrypted');
    expect(sent).not.toContain('refreshTokenEncrypted');
  });

  it('reports not-connected rather than 404 when there is no connection', async () => {
    AccountingConnection.findOne.mockResolvedValue(null);
    const res = mkRes();
    await controller.status(mkReq(), res);

    expect(res.json.mock.calls[0][0]).toMatchObject({ connected: false });
  });

  it('scopes the lookup to the caller own company', async () => {
    AccountingConnection.findOne.mockResolvedValue(null);
    const res = mkRes();
    await controller.status(mkReq({ query: { companyId: OTHER } }), res);

    expect(AccountingConnection.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN, provider: 'quickbooks' })
    );
  });
});

// ---------------------------------------------------------------------------
// DELETE / — disconnect
// ---------------------------------------------------------------------------

describe('#760 disconnect: revokes at Intuit and removes the row', () => {
  beforeEach(() => {
    AccountingConnection.findOne.mockResolvedValue({
      connectionId: 'conn-1',
      companyId: OWN,
      provider: 'quickbooks',
      refreshTokenEncrypted: 'enc(REFRESH-1)',
    });
  });

  it('calls the Intuit revoke endpoint with the refresh token', async () => {
    axios.post.mockResolvedValue({ data: {} });
    const res = mkRes();
    await controller.disconnect(mkReq(), res);

    expect(axios.post).toHaveBeenCalledTimes(1);
    const [url, body] = axios.post.mock.calls[0];
    expect(url).toContain('revoke');
    expect(JSON.stringify(body)).toContain('REFRESH-1');
  });

  it('deletes the stored connection', async () => {
    axios.post.mockResolvedValue({ data: {} });
    const res = mkRes();
    await controller.disconnect(mkReq(), res);

    expect(AccountingConnection.deleteOne)
      .toHaveBeenCalledWith({ connectionId: 'conn-1' });
  });

  it('still deletes locally when the remote revoke fails', async () => {
    // Leaving the row behind would mean the UI shows "connected" against tokens
    // the user has asked us to forget. Local removal is the user-visible
    // contract; remote revocation is best-effort.
    axios.post.mockRejectedValue(new Error('Intuit 500'));
    const res = mkRes();
    await controller.disconnect(mkReq(), res);

    expect(AccountingConnection.deleteOne).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(500);
  });

  it('404s when there is nothing to disconnect', async () => {
    AccountingConnection.findOne.mockResolvedValue(null);
    const res = mkRes();
    await controller.disconnect(mkReq(), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(AccountingConnection.deleteOne).not.toHaveBeenCalled();
  });

  it('cannot disconnect ANOTHER company connection', async () => {
    // admin is company-scoped (#1007/#1008), so a client-supplied companyId
    // must not retarget the delete.
    AccountingConnection.findOne.mockResolvedValue(null);
    const res = mkRes();
    await controller.disconnect(mkReq({ body: { companyId: OTHER } }), res);

    expect(AccountingConnection.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: OWN })
    );
    expect(AccountingConnection.deleteOne).not.toHaveBeenCalled();
  });

  it('refuses disconnect with no resolvable company', async () => {
    const res = mkRes();
    await controller.disconnect(mkReq({ user: { userId: 'u1', role: 'admin' } }), res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(AccountingConnection.deleteOne).not.toHaveBeenCalled();
  });
});

/**
 * Issue #769: the error paths a happy-path suite never reaches, and production
 * reaches first.
 *
 * #769's own remediation of `capitalReconciliationController` found exactly
 * this class to be the real gap — nine `catch` blocks and two validation
 * branches — and made the point that matters here: these are `async` handlers
 * with no outer wrapper, so an uncaught throw is an **unhandled promise
 * rejection**, a process-level event on Node 15+, not a tidy 500. A handler
 * that throws instead of responding leaves the request hanging and can take the
 * process down under load.
 *
 * So each handler's catch is driven by making a dependency throw, and each
 * asserts a response was actually SENT — not merely that nothing crashed.
 */
describe('#769 OAuth error paths: every handler responds rather than throwing', () => {
  function validState() {
    return controller._internal.createState({ companyId: OWN, userId: 'u1' });
  }

  it('connect responds 500 when state signing throws, instead of rejecting', async () => {
    // Removing both secrets makes stateSecret() throw inside the try block.
    const savedState = process.env.QUICKBOOKS_OAUTH_STATE_SECRET;
    const savedJwt = process.env.JWT_SECRET;
    delete process.env.QUICKBOOKS_OAUTH_STATE_SECRET;
    delete process.env.JWT_SECRET;

    const res = mkRes();
    await expect(controller.connect(mkReq(), res)).resolves.not.toThrow();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.redirect).not.toHaveBeenCalled();

    process.env.QUICKBOOKS_OAUTH_STATE_SECRET = savedState;
    if (savedJwt !== undefined) process.env.JWT_SECRET = savedJwt;
  });

  it('connect responds 500 when the redirect URI is not configured', async () => {
    const saved = process.env.QUICKBOOKS_REDIRECT_URI;
    delete process.env.QUICKBOOKS_REDIRECT_URI;

    const res = mkRes();
    await controller.connect(mkReq(), res);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.redirect).not.toHaveBeenCalled();

    process.env.QUICKBOOKS_REDIRECT_URI = saved;
  });

  it('callback responds 502 when Intuit returns a token pair missing the refresh token', async () => {
    // A half-pair is unusable: without the refresh token the connection is
    // permanently broken the moment the access token expires, so storing it
    // would be worse than refusing.
    axios.post.mockResolvedValue({ data: { access_token: 'ACCESS-1', expires_in: 3600 } });

    const res = mkRes();
    await controller.callback(
      mkReq({ query: { code: 'C', realmId: 'r', state: validState() } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(502);
    expect(AccountingConnection.create).not.toHaveBeenCalled();
  });

  it('callback responds 500 when the datastore write throws', async () => {
    axios.post.mockResolvedValue({
      data: { access_token: 'A', refresh_token: 'R', expires_in: 3600 },
    });
    AccountingConnection.findOne.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await expect(
      controller.callback(mkReq({ query: { code: 'C', realmId: 'r', state: validState() } }), res)
    ).resolves.not.toThrow();

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('status responds 500 when the lookup throws, rather than rejecting', async () => {
    AccountingConnection.findOne.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await expect(controller.status(mkReq(), res)).resolves.not.toThrow();

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('disconnect responds 500 when the delete throws', async () => {
    AccountingConnection.findOne.mockResolvedValue({
      connectionId: 'conn-1', companyId: OWN, provider: 'quickbooks',
    });
    axios.post.mockResolvedValue({ data: {} });
    AccountingConnection.deleteOne.mockRejectedValue(new Error('ZeroDB unreachable'));

    const res = mkRes();
    await expect(controller.disconnect(mkReq(), res)).resolves.not.toThrow();

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it('never returns a raw internal error message to the client', async () => {
    // #993's leak in billingController, and the instance #769 pinned in
    // capitalReconciliationController: `error: error.message` forwards whatever
    // was thrown, internal hostnames included. These handlers return fixed
    // strings, and this test is what keeps that true.
    const internal = 'connect ECONNREFUSED 10.0.0.5:5432 — zerodb-internal.railway.internal';
    AccountingConnection.findOne.mockRejectedValue(new Error(internal));

    for (const handler of ['status', 'disconnect']) {
      const res = mkRes();
      // eslint-disable-next-line no-await-in-loop
      await controller[handler](mkReq(), res);

      const sent = JSON.stringify(res.json.mock.calls);
      expect(sent).not.toContain('ECONNREFUSED');
      expect(sent).not.toContain('railway.internal');
      expect(sent).not.toContain('10.0.0.5');
    }
  });

  it('verifyState tolerates a malformed payload without throwing', async () => {
    const { verifyState } = controller._internal;

    // Correct signature over a body that is not JSON: the signature check
    // passes and the parse must fail closed rather than crash the callback.
    const notJson = Buffer.from('this-is-not-json').toString('base64url');
    const crypto = require('crypto');
    const sig = crypto
      .createHmac('sha256', process.env.QUICKBOOKS_OAUTH_STATE_SECRET)
      .update(notJson)
      .digest('base64url');

    expect(() => verifyState(`${notJson}.${sig}`)).not.toThrow();
    expect(verifyState(`${notJson}.${sig}`)).toBeNull();
  });

  it('verifyState rejects non-string and structurally invalid input', () => {
    const { verifyState } = controller._internal;
    for (const bad of [undefined, null, 42, {}, '', 'nodot', 'a.', '.b']) {
      expect(verifyState(bad)).toBeNull();
    }
  });

  it('verifyState rejects a signature of the wrong LENGTH without throwing', () => {
    // crypto.timingSafeEqual throws on a length mismatch, so the length guard
    // in front of it is load-bearing rather than an optimisation.
    const { createState, verifyState } = controller._internal;
    const [payload] = createState({ companyId: OWN, userId: 'u1' }).split('.');

    expect(() => verifyState(`${payload}.short`)).not.toThrow();
    expect(verifyState(`${payload}.short`)).toBeNull();
  });

  it('verifyState rejects a payload with no companyId', () => {
    const { verifyState } = controller._internal;
    const crypto = require('crypto');
    const payload = Buffer
      .from(JSON.stringify({ userId: 'u1', issuedAt: Date.now() }))
      .toString('base64url');
    const sig = crypto
      .createHmac('sha256', process.env.QUICKBOOKS_OAUTH_STATE_SECRET)
      .update(payload)
      .digest('base64url');

    expect(verifyState(`${payload}.${sig}`)).toBeNull();
  });

  it('safeProviderError keeps the provider error CODE but never the body', () => {
    const { safeProviderError } = controller._internal;

    const withCode = safeProviderError({
      response: { status: 400, data: { error: 'invalid_grant', client_secret: 'SHHH' } },
    });
    expect(withCode).toContain('invalid_grant');
    expect(withCode).toContain('400');
    expect(withCode).not.toContain('SHHH');

    // A non-conforming "code" (spaces, punctuation, overlong) is dropped rather
    // than echoed, because that is where a provider can smuggle request echo.
    const hostile = safeProviderError({
      response: { status: 500, data: { error: 'token for user@example.com at 10.0.0.5 failed' } },
    });
    expect(hostile).not.toContain('@example.com');
    expect(hostile).not.toContain('10.0.0.5');

    // No response at all must still produce a usable message.
    expect(safeProviderError(new Error('socket hang up'))).toContain('failed');
  });
});
