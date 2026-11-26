'use strict';

/**
 * QuickBooks Service
 * Issue #762 (epic #759): core Intuit QuickBooks Online API client
 * Spec: docs/prd/QUICKBOOKS_INTEGRATION_PRD.md sections 2 and 9
 *
 * Wraps the Intuit Accounting API v3 for the Capital Reconciliation feature,
 * following the conventions of services/mercuryService.js (axios, per-call
 * auth, status-specific error translation) and services/zerodbService.js (the
 * _withRetry transient-error wrapper).
 *
 * THE TOKEN MODEL, AND WHY IT DRIVES THE DESIGN HERE
 *
 * Intuit rotates the refresh token on every refresh: the response to a refresh
 * carries a NEW refresh_token, and the one just used stops working. That makes
 * a dropped persist unrecoverable — the connection is dead and the user has to
 * reconnect by hand. So refreshing and persisting are a single operation here
 * (_refreshAccessToken), never two steps a caller can get half-right, and the
 * row is written BEFORE the new access token is handed back.
 *
 * Access tokens last ~1 hour. Rather than waiting for a 401, a token inside
 * TOKEN_REFRESH_SKEW_MS of expiry is refreshed up front; a 401 mid-flight is
 * still handled, once, as the fallback for a clock skew or an early
 * invalidation.
 *
 * TENANT ISOLATION
 *
 * Every public method takes a companyId and resolves its connection through
 * AccountingConnection.findByCompany, which has no unscoped lookup by design.
 * No method accepts a connectionId or realmId from a caller as the thing that
 * decides which tenant's books are read — the realmId used in the request URL
 * always comes from the stored row.
 *
 * READ-ONLY BY CONSTRUCTION
 *
 * The PRD requires "no accounting write operations without explicit
 * authorization". There is no write method in this module: _get is the only
 * request helper that reaches the Accounting API, and it is GET-only. Adding a
 * write path is therefore a visible change rather than an accident.
 */

const axios = require('axios');
const AccountingConnection = require('../models/AccountingConnection');

/**
 * Intuit hosts sandbox and production on different domains, so this is an
 * environment switch rather than a constant. Defaults to sandbox: a
 * misconfigured deployment should read nobody's real books.
 */
const QBO_API_BASE = process.env.QUICKBOOKS_API_BASE_URL
  || (process.env.QUICKBOOKS_ENVIRONMENT === 'production'
    ? 'https://quickbooks.api.intuit.com'
    : 'https://sandbox-quickbooks.api.intuit.com');

const QBO_TOKEN_URL = process.env.QUICKBOOKS_TOKEN_URL
  || 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer';

const MINOR_VERSION = process.env.QUICKBOOKS_MINOR_VERSION || '70';

/** Refresh this far ahead of expiry rather than waiting for a 401. */
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

const DEFAULT_TIMEOUT_MS = Number(process.env.QUICKBOOKS_TIMEOUT_MS || 30000);

const PROVIDER = 'quickbooks';

/**
 * The QuickBooks entities this client reads, and the field on each that holds
 * its posting date. Centralised because the sync (#763) needs the same
 * date field per entity to drive incremental queries, and because a typo in a
 * date column silently produces an unfiltered query rather than an error.
 */
const SUPPORTED_ENTITIES = {
  Deposit: 'TxnDate',
  Payment: 'TxnDate',
  JournalEntry: 'TxnDate',
  Account: 'MetaData.LastUpdatedTime',
  Vendor: 'MetaData.LastUpdatedTime',
  Customer: 'MetaData.LastUpdatedTime',
};

/**
 * Redact anything token-shaped before it can reach a log line.
 *
 * The acceptance criterion for #762 is that the service "does not leak raw
 * QuickBooks credentials or tokens in logs". Intuit returns tokens in response
 * bodies and echoes them in some error payloads, and axios attaches the full
 * request config (headers included) to every error it throws — so the leak
 * route is an error object being logged, not a deliberate console.log of a
 * token. Everything logged here goes through this first.
 *
 * @param {Error} err
 * @returns {string} a message safe to log
 */
function _safeErrorMessage(err) {
  const status = err?.response?.status;
  const fault = err?.response?.data?.Fault || err?.response?.data?.fault;
  const detail = Array.isArray(fault?.Error) && fault.Error.length > 0
    ? `${fault.Error[0].code || ''} ${fault.Error[0].Message || ''}`.trim()
    : '';

  const raw = [status ? `HTTP ${status}` : null, detail || err?.message]
    .filter(Boolean)
    .join(': ');

  // Belt and braces: strip any bearer/refresh token that still slipped into
  // the assembled string.
  return String(raw || 'QuickBooks request failed')
    .replace(/Bearer\s+[A-Za-z0-9._\-*]+/gi, 'Bearer [REDACTED]')
    .replace(/(refresh_token|access_token)["'\s:=]+[A-Za-z0-9._\-*]+/gi, '$1=[REDACTED]');
}

/**
 * Retry transient failures, mirroring zerodbService._withRetry.
 *
 * 401 is deliberately NOT retried here: a 401 means the token is wrong, and
 * retrying the same token just burns the rate limit. _get handles 401 by
 * refreshing once and reissuing, which is a different operation.
 *
 * 429 backs off harder than the 5xx family, and honours Retry-After when
 * Intuit sends one rather than guessing.
 */
async function _withRetry(fn, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await fn();
    } catch (err) {
      const status = err.response?.status;
      const isTransient = status === 429 || status === 502 || status === 503 || status === 504
        || err.code === 'ECONNRESET' || err.code === 'ECONNABORTED'
        || err.code === 'ETIMEDOUT'
        || (err.message && err.message.includes('timeout'));

      if (!isTransient || attempt === maxAttempts) throw err;
      lastError = err;

      const retryAfter = Number(err.response?.headers?.['retry-after']);
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1000
        : (status === 429 ? 2000 * attempt : 1000 * attempt);

      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

/** The OAuth client credentials, as an Intuit Basic auth header. */
function _clientAuthHeader() {
  const id = process.env.QUICKBOOKS_CLIENT_ID;
  const secret = process.env.QUICKBOOKS_CLIENT_SECRET;
  if (!id || !secret) {
    throw new Error('QUICKBOOKS_CLIENT_ID and QUICKBOOKS_CLIENT_SECRET are required');
  }
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

/**
 * Exchange the stored refresh token for a new access token AND persist the
 * rotated refresh token, as one operation.
 *
 * Intuit invalidates the used refresh token, so persisting is not optional
 * bookkeeping — if the new one is not stored, the connection is permanently
 * broken. The row is therefore updated before the access token is returned.
 *
 * On a refused refresh the connection is marked `expired` rather than left
 * `active`, so the UI can tell the user to reconnect instead of silently
 * failing every sync (the "Sync failed" state in PRD section 2).
 *
 * @param {Object} connection - the stored accounting_connections row
 * @returns {Promise<string>} the new access token
 */
async function _refreshAccessToken(connection) {
  const { refreshToken } = AccountingConnection.decryptTokens(connection);
  if (!refreshToken) {
    await AccountingConnection.updateOne(
      { connectionId: connection.connectionId },
      { status: 'expired', lastSyncError: 'No refresh token stored; reconnect required', updatedAt: new Date().toISOString() }
    );
    throw new Error('QuickBooks connection has no refresh token; reconnect required');
  }

  let tokens;
  try {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }).toString();

    const { data } = await _withRetry(() => axios.post(QBO_TOKEN_URL, body, {
      headers: {
        Authorization: _clientAuthHeader(),
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      timeout: DEFAULT_TIMEOUT_MS,
    }));
    tokens = data;
  } catch (err) {
    const message = _safeErrorMessage(err);
    // A 400 invalid_grant is Intuit saying the refresh token is dead. That is
    // terminal, not transient: record it so the user is told to reconnect.
    await AccountingConnection.updateOne(
      { connectionId: connection.connectionId },
      { status: 'expired', lastSyncError: `Token refresh failed: ${message}`, updatedAt: new Date().toISOString() }
    );
    throw new Error(`QuickBooks token refresh failed: ${message}`);
  }

  if (!tokens || !tokens.access_token) {
    throw new Error('QuickBooks token refresh returned no access token');
  }

  const expiresInMs = (Number(tokens.expires_in) || 3600) * 1000;
  const update = {
    accessTokenEncrypted: AccountingConnection.encryptToken(tokens.access_token),
    tokenExpiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    status: 'active',
    lastSyncError: null,
    updatedAt: new Date().toISOString(),
  };

  // Only overwrite the refresh token when Intuit actually sent a new one.
  // Clobbering a working refresh token with undefined would be the same
  // unrecoverable failure this function exists to avoid.
  if (tokens.refresh_token) {
    update.refreshTokenEncrypted = AccountingConnection.encryptToken(tokens.refresh_token);
  }

  await AccountingConnection.updateOne({ connectionId: connection.connectionId }, update);

  return tokens.access_token;
}

/**
 * Resolve a company's QuickBooks connection, or throw a message the API layer
 * can surface as a 404/409 rather than a 500.
 */
async function _requireConnection(companyId) {
  if (!companyId) {
    throw new Error('companyId is required');
  }

  const connection = await AccountingConnection.findByCompany(companyId, PROVIDER);
  if (!connection) {
    throw new Error('QuickBooks is not connected for this company');
  }
  if (connection.status === 'revoked') {
    throw new Error('QuickBooks connection was disconnected; reconnect required');
  }

  return connection;
}

/**
 * A usable access token for this connection, refreshing first if the stored
 * one is at or near expiry.
 *
 * @returns {Promise<string>}
 */
async function _getAccessToken(connection) {
  const { accessToken } = AccountingConnection.decryptTokens(connection);
  const expiresAt = connection.tokenExpiresAt ? new Date(connection.tokenExpiresAt).getTime() : 0;

  const stale = !accessToken
    || !Number.isFinite(expiresAt)
    || expiresAt - Date.now() <= TOKEN_REFRESH_SKEW_MS;

  if (stale) {
    return _refreshAccessToken(connection);
  }
  return accessToken;
}

/**
 * Authenticated GET against the Accounting API for one company.
 *
 * This is the only function in the module that calls the Accounting API, and
 * it is GET-only — which is how "no accounting write operations" (PRD §9) is
 * enforced structurally rather than by convention.
 *
 * The realmId in the path comes from the stored connection, never from an
 * argument, so a caller cannot redirect the request at another tenant's books.
 *
 * @param {Object} connection - stored connection row
 * @param {string} path - path after /v3/company/<realmId>
 * @param {Object} [params] - query params
 */
async function _get(connection, path, params = {}) {
  const realmId = connection.externalCompanyId;
  if (!realmId) {
    throw new Error('QuickBooks connection is missing its realm id');
  }

  const url = `${QBO_API_BASE}/v3/company/${encodeURIComponent(realmId)}${path}`;

  const issue = async (token) => _withRetry(() => axios.get(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
    params: { minorversion: MINOR_VERSION, ...params },
    timeout: DEFAULT_TIMEOUT_MS,
  }));

  let token = await _getAccessToken(connection);

  try {
    const { data } = await issue(token);
    return data;
  } catch (err) {
    // A 401 after a pre-emptive refresh means the token was invalidated early
    // (revoked app, clock skew). Refresh once and reissue — but only once, so
    // a genuinely unauthorised connection cannot loop.
    if (err.response?.status === 401) {
      token = await _refreshAccessToken(connection);
      try {
        const { data } = await issue(token);
        return data;
      } catch (retryErr) {
        throw new Error(`QuickBooks API request failed: ${_safeErrorMessage(retryErr)}`);
      }
    }
    if (err.response?.status === 403) {
      throw new Error('QuickBooks denied access to this resource; check the granted scopes');
    }
    if (err.response?.status === 429) {
      throw new Error('QuickBooks API rate limit exceeded');
    }
    throw new Error(`QuickBooks API request failed: ${_safeErrorMessage(err)}`);
  }
}

/**
 * Escape a value for inclusion in an Intuit SQL-like query string.
 *
 * Intuit's query endpoint takes a SQL-ish string, so an unescaped single quote
 * in a caller-supplied value would let that value change the query's meaning.
 * Dates and ids are the only values interpolated by this module, but escaping
 * them is cheaper than relying on that staying true.
 */
function _escapeQueryValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/**
 * Run a query for one entity, paging until Intuit stops returning rows.
 *
 * Intuit caps a single response at 1000 rows and has no cursor — paging is
 * STARTPOSITION/MAXRESULTS, 1-based. maxPages bounds the walk so one very
 * large company cannot turn a sync into an unbounded loop.
 *
 * @param {string} companyId - OpenCap tenant
 * @param {string} entity - a key of SUPPORTED_ENTITIES
 * @param {Object} [options]
 * @param {string} [options.updatedSince] - ISO date for incremental sync
 * @param {number} [options.pageSize=1000]
 * @param {number} [options.maxPages=20]
 * @returns {Promise<Array>} the entity rows
 */
async function queryEntity(companyId, entity, options = {}) {
  const dateField = SUPPORTED_ENTITIES[entity];
  if (!dateField) {
    throw new Error(`Unsupported QuickBooks entity: ${entity}`);
  }

  const connection = await _requireConnection(companyId);

  const pageSize = Math.min(Number(options.pageSize) || 1000, 1000);
  const maxPages = Number(options.maxPages) || 20;

  const where = options.updatedSince
    ? ` WHERE ${dateField} >= '${_escapeQueryValue(options.updatedSince)}'`
    : '';

  const rows = [];
  for (let page = 0; page < maxPages; page += 1) {
    const startPosition = page * pageSize + 1;
    const query = `SELECT * FROM ${entity}${where} ORDERBY ${dateField} STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`;

    // eslint-disable-next-line no-await-in-loop
    const data = await _get(connection, '/query', { query });
    const batch = data?.QueryResponse?.[entity] || [];
    rows.push(...batch);

    // A short page is the last page; Intuit gives no explicit "more" flag.
    if (batch.length < pageSize) break;
  }

  return rows;
}

/** Bank deposits — the primary signal for an incoming investment (PRD §3). */
async function getDeposits(companyId, options = {}) {
  return queryEntity(companyId, 'Deposit', options);
}

/** Payments received. */
async function getPayments(companyId, options = {}) {
  return queryEntity(companyId, 'Payment', options);
}

/** Journal entries — where equity and SAFE bookings usually land. */
async function getJournalEntries(companyId, options = {}) {
  return queryEntity(companyId, 'JournalEntry', options);
}

/** Chart of accounts. */
async function getAccounts(companyId, options = {}) {
  return queryEntity(companyId, 'Account', options);
}

/** Vendors. */
async function getVendors(companyId, options = {}) {
  return queryEntity(companyId, 'Vendor', options);
}

/** Customers — investors are often booked as customers. */
async function getCustomers(companyId, options = {}) {
  return queryEntity(companyId, 'Customer', options);
}

/**
 * The connected QuickBooks company's own profile (name, country, fiscal year),
 * used by the status panel in PRD section 2.
 */
async function getCompanyInfo(companyId) {
  const connection = await _requireConnection(companyId);
  const realmId = connection.externalCompanyId;
  const data = await _get(connection, `/companyinfo/${encodeURIComponent(realmId)}`);
  return data?.CompanyInfo || null;
}

/**
 * A financial statement report, "where API access permits" (PRD §2).
 *
 * Reports are a different Intuit surface from the query endpoint and a plan
 * may not include them, so a 403 here is translated into a null result rather
 * than failing an entire sync — a missing report is a degraded sync, not a
 * broken one.
 *
 * @param {string} companyId
 * @param {string} reportName - e.g. 'BalanceSheet', 'ProfitAndLoss'
 * @param {Object} [params] - start_date / end_date etc.
 * @returns {Promise<Object|null>} the report, or null when unavailable
 */
async function getReport(companyId, reportName, params = {}) {
  if (!reportName || !/^[A-Za-z]+$/.test(reportName)) {
    throw new Error('reportName must be an alphabetic report identifier');
  }

  const connection = await _requireConnection(companyId);
  try {
    return await _get(connection, `/reports/${reportName}`, params);
  } catch (err) {
    if (/denied access|rate limit/i.test(err.message)) {
      console.warn(`QuickBooks report ${reportName} unavailable for company ${companyId}: ${err.message}`);
      return null;
    }
    throw err;
  }
}

/**
 * Connection status for the settings panel. Never returns tokens — the row is
 * passed through AccountingConnection.sanitize.
 */
async function getConnectionStatus(companyId) {
  if (!companyId) {
    return { connected: false, provider: PROVIDER };
  }

  const connection = await AccountingConnection.findByCompany(companyId, PROVIDER);
  if (!connection) {
    return { connected: false, provider: PROVIDER };
  }

  return {
    connected: connection.status === 'active',
    provider: PROVIDER,
    status: connection.status,
    externalCompanyId: connection.externalCompanyId,
    lastSyncedAt: connection.lastSyncedAt || null,
    lastSyncError: connection.lastSyncError || null,
    connection: AccountingConnection.sanitize(connection),
  };
}

/**
 * Validate an Intuit webhook signature (PRD §9, "webhook/API signature
 * validation where applicable").
 *
 * Intuit signs the raw request body with the verifier token using HMAC-SHA256
 * and sends base64 in `intuit-signature`.
 *
 * FAILS CLOSED when the verifier token is unset. #1062 and #947 are both the
 * same bug on the Mercury webhook — verification that returns true when the
 * secret is missing, which turns the only guard on an unauthenticated route
 * into a no-op in exactly the environment where it was misconfigured. Not
 * repeating it here.
 *
 * @param {string|Buffer} rawBody - the body EXACTLY as received
 * @param {string} signature - the `intuit-signature` header
 * @returns {boolean}
 */
function verifyWebhookSignature(rawBody, signature) {
  const verifier = process.env.QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN;
  if (!verifier) {
    console.error('QUICKBOOKS_WEBHOOK_VERIFIER_TOKEN is not set; rejecting webhook');
    return false;
  }
  if (!rawBody || !signature) return false;

  // Required lazily so the module stays loadable where crypto is stubbed.
  // eslint-disable-next-line global-require
  const crypto = require('crypto');

  const expected = crypto.createHmac('sha256', verifier)
    .update(rawBody)
    .digest('base64');

  const given = Buffer.from(String(signature), 'utf8');
  const mine = Buffer.from(expected, 'utf8');

  // Length check first: timingSafeEqual throws on a length mismatch, and the
  // length of a signature is not a secret.
  if (given.length !== mine.length) return false;
  return crypto.timingSafeEqual(given, mine);
}

/** True when the OAuth app is configured well enough to attempt a connection. */
function isConfigured() {
  return Boolean(process.env.QUICKBOOKS_CLIENT_ID && process.env.QUICKBOOKS_CLIENT_SECRET);
}

module.exports = {
  // Reads
  queryEntity,
  getDeposits,
  getPayments,
  getJournalEntries,
  getAccounts,
  getVendors,
  getCustomers,
  getCompanyInfo,
  getReport,
  getConnectionStatus,
  // Webhooks / config
  verifyWebhookSignature,
  isConfigured,
  // Constants the sync (#763) and matching engine (#764) build on
  SUPPORTED_ENTITIES,
  PROVIDER,
  TOKEN_REFRESH_SKEW_MS,
  // Exported for tests only: token rotation is the part most worth asserting
  // directly, and the retry/redaction helpers are the ones most likely to
  // regress silently.
  _internal: {
    _withRetry,
    _refreshAccessToken,
    _getAccessToken,
    _safeErrorMessage,
    _escapeQueryValue,
  },
};
