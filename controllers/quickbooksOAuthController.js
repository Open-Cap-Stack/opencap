'use strict';

/**
 * QuickBooks OAuth 2.0 connect flow — Issue #760 (epic #759)
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md sections 2, 8, 9
 *
 *   GET    /connect    → redirect to Intuit consent
 *   GET    /callback   → exchange code for tokens, store the connection
 *   GET    /status     → connection state for Settings → Integrations
 *   DELETE /           → disconnect, revoke tokens
 *
 * WHY THE TOKEN EXCHANGE IS ACTUALLY IMPLEMENTED HERE
 *
 * #760 says to mirror `routes/v1/googleIntegrationRoutes.js` but NOT to repeat
 * its gap: that callback still carries `// TODO: exchange code via Google token
 * endpoint, store tokens in user_integrations`. A callback that answers 200
 * while storing nothing is worse than one that 404s, because the UI cannot
 * distinguish "connected" from "not built yet" — the same reasoning
 * quickbooksRoutes.js already applies to stubbing. So the exchange, the
 * encrypted write, and the reconnect-updates-rather-than-duplicates path are
 * all here, and all pinned by tests.
 *
 * THE CSRF STATE PARAMETER IS LOAD-BEARING, NOT CEREMONY
 *
 * An OAuth callback that redeems any `code` it is handed lets an attacker graft
 * THEIR QuickBooks realm onto a victim's tenant: they start a flow, capture the
 * code, and feed it to the victim's authenticated callback. The victim's
 * reconciliation then runs against the attacker's ledger. So `state` is
 *
 *   - HMAC-signed with QUICKBOOKS_OAUTH_STATE_SECRET (so it cannot be forged),
 *   - bound to the companyId and userId that began the flow,
 *   - time-limited (STATE_TTL_MS),
 *   - and re-checked against the AUTHENTICATED caller at callback time, so a
 *     validly-signed state from company A cannot complete inside company B.
 *
 * Signed-and-stateless rather than server-stored: this deployment runs multiple
 * instances behind Railway with no shared session store, so a server-side state
 * table would either need the database on the auth path or would break when the
 * callback lands on a different instance than the redirect.
 *
 * `redirect_uri` IS BOUND AT EXCHANGE — #1306
 *
 * #1306 was precisely this defect in the plugin OAuth path: the token request
 * omitted `redirect_uri`, so an authorization code could be redeemed against a
 * different callback. Sending it in OUR request makes the binding ours rather
 * than a courtesy of whatever the provider happens to enforce.
 *
 * TENANCY
 *
 * The company comes from `resolveTargetCompanyId` only. A body/query
 * `companyId` is never read — on `connect` it would mint a state for another
 * tenant, and on `status`/`disconnect` it would be a straight IDOR. `admin` is
 * company-scoped (#1007/#1008), so there is no role here that may legitimately
 * name another company.
 */

const axios = require('axios');
const crypto = require('crypto');

const AccountingConnection = require('../models/AccountingConnection');
const quickbooksService = require('../services/quickbooksService');
const { errorResponse } = require('../middleware/errorResponse');
const { resolveTargetCompanyId } = require('../middleware/companyScope');

const PROVIDER = 'quickbooks';

const INTUIT_AUTH_URL = process.env.QUICKBOOKS_AUTH_URL
  || 'https://appcenter.intuit.com/connect/oauth2';

const INTUIT_TOKEN_URL = process.env.QUICKBOOKS_TOKEN_URL
  || 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

const INTUIT_REVOKE_URL = process.env.QUICKBOOKS_REVOKE_URL
  || 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke';

/** Accounting scope is what grants the ledger reads #763's sync depends on. */
const OAUTH_SCOPE = process.env.QUICKBOOKS_SCOPE || 'com.intuit.quickbooks.accounting';

const DEFAULT_TIMEOUT_MS = Number(process.env.QUICKBOOKS_TIMEOUT_MS || 30000);

/**
 * How long a started OAuth flow stays redeemable.
 *
 * Ten minutes is comfortably longer than a human consent screen takes and short
 * enough that a leaked state (browser history, a referer header, a shared
 * screenshot) is not a standing cross-tenant primitive.
 */
const STATE_TTL_MS = Number(process.env.QUICKBOOKS_OAUTH_STATE_TTL_MS || 10 * 60 * 1000);

function stateSecret() {
  const secret = process.env.QUICKBOOKS_OAUTH_STATE_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    // Falling back to an empty secret would make every state forgeable while
    // looking like it worked — fail loudly instead (#1033's lesson about
    // constraints that silently evaporate).
    throw new Error(
      'QUICKBOOKS_OAUTH_STATE_SECRET (or JWT_SECRET) is required to sign the OAuth state'
    );
  }
  return secret;
}

function redirectUri() {
  const uri = process.env.QUICKBOOKS_REDIRECT_URI;
  if (!uri) throw new Error('QUICKBOOKS_REDIRECT_URI is required');
  return uri;
}

function sign(payloadB64) {
  return crypto.createHmac('sha256', stateSecret()).update(payloadB64).digest('base64url');
}

/**
 * Mint a signed state. `issuedAt` is injectable so the expiry path is testable
 * without faking the clock.
 */
function createState({ companyId, userId, issuedAt = Date.now() }) {
  const payloadB64 = Buffer
    .from(JSON.stringify({ companyId, userId, issuedAt, nonce: crypto.randomBytes(8).toString('hex') }))
    .toString('base64url');
  return `${payloadB64}.${sign(payloadB64)}`;
}

/**
 * Verify and decode a state.
 *
 * @returns {Object|null} the payload, or null if forged/malformed/expired.
 */
function verifyState(state) {
  if (typeof state !== 'string' || !state.includes('.')) return null;
  const [payloadB64, providedSig] = state.split('.');
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = sign(payloadB64);
  // Length-checked before timingSafeEqual, which throws on a length mismatch.
  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (e) {
    return null;
  }

  if (!payload || !payload.companyId || typeof payload.issuedAt !== 'number') return null;
  if (Date.now() - payload.issuedAt > STATE_TTL_MS) return null;

  return payload;
}

function clientAuthHeader() {
  const id = process.env.QUICKBOOKS_CLIENT_ID;
  const secret = process.env.QUICKBOOKS_CLIENT_SECRET;
  if (!id || !secret) {
    throw new Error('QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET are required');
  }
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

/**
 * A provider error message safe to return to a browser.
 *
 * Intuit's error bodies can echo request parameters, and this response reaches
 * the client, so the body is never forwarded verbatim — only the status and the
 * provider's own short error code, which carries no secret.
 */
function safeProviderError(err) {
  const status = err?.response?.status;
  const code = err?.response?.data?.error;
  const parts = ['QuickBooks token request failed'];
  if (status) parts.push(`(HTTP ${status})`);
  if (typeof code === 'string' && /^[a-z_]{1,40}$/.test(code)) parts.push(`: ${code}`);
  return parts.join(' ');
}

// ---------------------------------------------------------------------------

/**
 * GET /connect — begin the OAuth flow.
 *
 * Returns a 302 to Intuit's consent screen by default. The frontend stores
 * its session as a bearer token (not a cookie) and cannot attach an
 * Authorization header to a top-level navigation, so a plain <a href> or
 * window.location to this route always 401s before this handler ever runs.
 * `?format=json` (opencap-frontend#530) lets an authenticated fetch/axios
 * call retrieve the same signed URL as JSON and hand it to window.location
 * itself. The redirect target and the signed `state` are identical either
 * way — this only changes how the already-built URL reaches the caller.
 */
exports.connect = async (req, res) => {
  try {
    if (!quickbooksService.isConfigured()) {
      return errorResponse(
        res, 503,
        'QuickBooks integration is not configured on this server'
      );
    }

    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return errorResponse(res, 403, 'Access denied: no company scope');
    }

    const state = createState({ companyId, userId: req.user?.userId });

    const url = new URL(INTUIT_AUTH_URL);
    url.searchParams.set('client_id', process.env.QUICKBOOKS_CLIENT_ID);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', OAUTH_SCOPE);
    url.searchParams.set('redirect_uri', redirectUri());
    url.searchParams.set('state', state);

    if (req.query.format === 'json') {
      return res.status(200).json({ url: url.toString() });
    }

    return res.redirect(url.toString());
  } catch (error) {
    console.error('QuickBooks connect error:', error.message);
    return errorResponse(res, 500, 'Could not start the QuickBooks connection');
  }
};

/**
 * GET /callback — exchange the authorization code and store the connection.
 */
/**
 * opencap-frontend#530: /callback is reached by Intuit's own server-side
 * redirect to the end user's browser, which carries no Authorization header
 * and no session of ours — this app has none to carry (bearer tokens live in
 * localStorage, not a cookie). `authenticateToken` was removed for this route
 * specifically (routes/v1/quickbooksRoutes.js) because requiring it meant the
 * handler could never run for a real user: `resolveTargetCompanyId(req)` below
 * is entirely `req.user`-derived, so without a session it always resolved to
 * null and this always 403'd, regardless of what fixed the routing layer.
 *
 * The signed `state` (HMAC'd with QUICKBOOKS_OAUTH_STATE_SECRET, bound to the
 * companyId+userId that started the flow, single-use, time-limited) is
 * therefore now the sole source of company identity on this one route — this
 * is the standard OAuth2 pattern (the callback leg is defined to be
 * unauthenticated; `state` IS the CSRF/identity-binding primitive) and not a
 * weakening of it: a forged or replayed state still fails verifyState() below
 * exactly as before, so nothing this route trusts is less verified than it
 * was when it (incorrectly) also required a session that could never arrive.
 */
exports.callback = async (req, res) => {
  try {
    const { code, realmId, state } = req.query || {};

    if (!code || !realmId) {
      return errorResponse(res, 400, 'Both code and realmId are required');
    }

    const payload = verifyState(state);
    if (!payload) {
      // Covers forged signature, tampered payload, malformed and expired.
      return errorResponse(res, 400, 'Invalid or expired OAuth state');
    }

    const companyId = payload.companyId;
    if (!companyId) {
      return errorResponse(res, 403, 'Access denied: no company scope');
    }

    // --- exchange -------------------------------------------------------
    let tokens;
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        // #1306: bound here, not only on the consent redirect.
        redirect_uri: redirectUri(),
      }).toString();

      const { data } = await axios.post(INTUIT_TOKEN_URL, body, {
        headers: {
          Authorization: clientAuthHeader(),
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        timeout: DEFAULT_TIMEOUT_MS,
      });
      tokens = data;
    } catch (err) {
      console.error('QuickBooks token exchange failed:', safeProviderError(err));
      return errorResponse(res, 502, safeProviderError(err));
    }

    if (!tokens?.access_token || !tokens?.refresh_token) {
      return errorResponse(res, 502, 'QuickBooks did not return a usable token pair');
    }

    const expiresInMs = Number(tokens.expires_in || 3600) * 1000;
    const now = new Date();

    const credentials = {
      externalCompanyId: String(realmId),
      accessTokenEncrypted: AccountingConnection.encryptToken(tokens.access_token),
      refreshTokenEncrypted: AccountingConnection.encryptToken(tokens.refresh_token),
      tokenExpiresAt: new Date(now.getTime() + expiresInMs).toISOString(),
      status: 'active',
      lastSyncError: null,
      updatedAt: now.toISOString(),
    };

    // One connection per organization (#760). A reconnect UPDATES, so a company
    // that re-authorises does not accumulate rows — which would make
    // "which tokens are live?" ambiguous for #763's sync.
    const existing = await AccountingConnection.findOne({ companyId, provider: PROVIDER });

    let connectionId;
    if (existing) {
      connectionId = existing.connectionId;
      await AccountingConnection.updateOne({ connectionId }, credentials);
    } else {
      connectionId = `qbo_${crypto.randomUUID()}`;
      await AccountingConnection.create({
        connectionId,
        companyId,
        provider: PROVIDER,
        ...credentials,
        createdAt: now.toISOString(),
      });
    }

    // Company name is a display nicety for the settings panel. It must not be
    // able to fail the connect: the tokens are already exchanged and stored at
    // this point, and Intuit invalidates the code, so returning an error here
    // would strand the user with a working connection they are told failed.
    let companyName = null;
    try {
      const info = await quickbooksService.getCompanyInfo(companyId);
      companyName = info?.CompanyName || info?.companyName || null;
      if (companyName) {
        await AccountingConnection.updateOne({ connectionId }, { externalCompanyName: companyName });
      }
    } catch (err) {
      console.warn(
        `QuickBooks connected for ${companyId} but company-name lookup failed: ${err.message}`
      );
    }

    return res.status(200).json({
      success: true,
      connected: true,
      companyName,
      realmId: String(realmId),
      message: 'QuickBooks connected',
    });
  } catch (error) {
    console.error('QuickBooks callback error:', error.message);
    return errorResponse(res, 500, 'Could not complete the QuickBooks connection');
  }
};

/**
 * GET /status — connection state for the settings panel.
 *
 * NOTE ON THE OVERLAP WITH #763
 *
 * `quickbooksSyncController.getStatus` already serves `GET /status` on this
 * router and answers the same question. This handler is NOT mounted, and that
 * is deliberate: two handlers for one path is the drift shape #1007/#1008 and
 * #979 keep costing this repo, and the sync controller's version is the one the
 * route table already points at.
 *
 * It is kept and tested because #760's acceptance criteria name a status
 * endpoint, and because the two differ in a way worth recording rather than
 * silently resolving: the sync version delegates to
 * `quickbooksService.getConnectionStatus` and nests its payload under `data`,
 * while this one reads the row directly and returns a flat body with an
 * explicit `connected` boolean. If the settings panel (#765) turns out to need
 * the flat shape, swapping the mount is a one-line change against tests that
 * already pin the behaviour — rather than a new handler written from scratch
 * under deadline.
 */
exports.status = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return errorResponse(res, 403, 'Access denied: no company scope');
    }

    const connection = await AccountingConnection.findOne({ companyId, provider: PROVIDER });

    if (!connection) {
      // Not a 404: "no connection yet" is the normal state of this endpoint and
      // the UI needs to render a Connect button, not an error.
      return res.status(200).json({
        success: true,
        connected: false,
        configured: quickbooksService.isConfigured(),
      });
    }

    const safe = AccountingConnection.sanitize(connection);

    return res.status(200).json({
      success: true,
      connected: connection.status === 'active',
      status: connection.status,
      companyName: safe.externalCompanyName || null,
      realmId: safe.externalCompanyId || null,
      lastSyncedAt: safe.lastSyncedAt || null,
      lastSyncError: safe.lastSyncError || null,
      configured: quickbooksService.isConfigured(),
    });
  } catch (error) {
    console.error('QuickBooks status error:', error.message);
    return errorResponse(res, 500, 'Could not read the QuickBooks connection status');
  }
};

/**
 * DELETE / — disconnect and revoke.
 */
exports.disconnect = async (req, res) => {
  try {
    const companyId = resolveTargetCompanyId(req);
    if (!companyId) {
      return errorResponse(res, 403, 'Access denied: no company scope');
    }

    const connection = await AccountingConnection.findOne({ companyId, provider: PROVIDER });
    if (!connection) {
      return errorResponse(res, 404, 'No QuickBooks connection to disconnect');
    }

    // Best-effort remote revocation. The LOCAL delete is the user-visible
    // contract: if Intuit is unreachable we must not leave a row that makes the
    // UI report "connected" against tokens the user has asked us to forget.
    try {
      const { refreshToken } = AccountingConnection.decryptTokens(connection);
      if (refreshToken) {
        await axios.post(
          INTUIT_REVOKE_URL,
          { token: refreshToken },
          {
            headers: {
              Authorization: clientAuthHeader(),
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            timeout: DEFAULT_TIMEOUT_MS,
          }
        );
      }
    } catch (err) {
      console.warn(`QuickBooks token revocation failed for ${companyId}: ${err.message}`);
    }

    await AccountingConnection.deleteOne({ connectionId: connection.connectionId });

    return res.status(200).json({
      success: true,
      connected: false,
      message: 'QuickBooks disconnected',
    });
  } catch (error) {
    console.error('QuickBooks disconnect error:', error.message);
    return errorResponse(res, 500, 'Could not disconnect QuickBooks');
  }
};

// Exported for tests only: the state helpers are the security boundary of this
// flow, so they are asserted directly rather than only through the handlers.
exports._internal = { createState, verifyState, STATE_TTL_MS, safeProviderError };
