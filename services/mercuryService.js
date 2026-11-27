'use strict';

/**
 * Mercury Banking Service
 * Issues #671-#675: Mercury API integration
 *
 * Provides methods to interact with Mercury's banking API:
 * - Account and balance retrieval
 * - Transaction listing and payment verification
 * - Statement listing and PDF download
 * - Token management with auto-refresh
 * - Rate limiting (100 req/min)
 *
 * Tokens are stored encrypted in the integrations table (Issue #680).
 */

const axios = require('axios');
const zerodbService = require('./zerodbService');
// Issue #1715: was a private function here; shared so googleIntegrationService
// (which had no decryption at all) and any future provider use the same one.
// Issue #1742: encryptTokenForStorageWithStatus for the same reason on the
// write side — this file's OWN inline encrypt/catch (immediately below, at
// the token-refresh write) silently stored plaintext on failure with no log
// line at all, not even the console.warn app.js's three sites had.
const { decryptStoredToken, encryptTokenForStorageWithStatus } = require('../utils/oauthTokenStorage');

const MERCURY_API_BASE = 'https://api.mercury.com/api/v1';
const MERCURY_OAUTH_URL = 'https://api.mercury.com/oauth/token';

// Rate limiter state
let _rateLimitState = {
    count: 0,
    windowStart: Date.now(),
    limit: 100,
    windowMs: 60000,
};

/**
 * Decrypt token if tokenEncryption is available and token looks encrypted.
 *
 * Issue #1715: this function's body was the ONLY correct handling of the stored
 * token format in the codebase, and it was private to this file — which is a
 * large part of why `services/googleIntegrationService` shipped without any
 * decryption at all. Moved to `utils/oauthTokenStorage` so the next integration
 * has one obvious thing to call. Behaviour is unchanged, deliberately: the
 * shared helper is this logic verbatim, including the swallow-and-return-
 * unchanged catch, because this is a live payments path and the fix this
 * extraction serves is in a different file.
 *
 * The local name is kept so this file's two call sites are untouched.
 */
const _maybeDecryptToken = decryptStoredToken;

/**
 * Retrieve and optionally refresh the Mercury OAuth token for a user.
 * @param {string} userId
 * @returns {string} Valid access token
 */
async function _getToken(userId) {
    // Shared-key auth for single-tenant deployments, as an alternative to
    // per-user Mercury OAuth.
    //
    // This previously returned MERCURY_API_KEY unconditionally for any userId,
    // before ever consulting the per-user integrations table — so with that env
    // var set (as it is in production) EVERY caller received the same real bank
    // connection. Combined with 'founder' being the default self-registration
    // role, an anonymous signup could read real balances and unmasked ACH
    // account and routing numbers (#853).
    //
    // The shared key is now bound to a specific owner. MERCURY_OWNER_USER_ID
    // names the user it belongs to; without that binding the key is not used at
    // all, and callers fall through to their own OAuth connection. A caller who
    // is neither the owner nor OAuth-connected gets "not connected" rather than
    // somebody else's bank account.
    const apiKey = process.env.MERCURY_API_KEY;
    if (apiKey) {
        const ownerUserId = process.env.MERCURY_OWNER_USER_ID;

        if (!ownerUserId) {
            // An unbound shared key cannot be attributed to anyone, so it must
            // not be used. Fail loudly rather than serving it to every caller.
            throw new Error(
                'Mercury shared credentials are not bound to an owner: set ' +
                'MERCURY_OWNER_USER_ID to the user that owns MERCURY_API_KEY'
            );
        }

        if (userId && String(userId) === String(ownerUserId)) {
            // Return the full API key as-is — _mercuryGet uses it directly
            return apiKey;
        }

        // Not the owner. Fall through to this caller's own OAuth connection
        // below rather than handing over the shared one.
    }

    const result = await zerodbService.queryRows(
        'integrations',
        { userId, provider: 'mercury' },
        { limit: 1 }
    );

    const rows = result?.data || [];
    if (rows.length === 0) {
        throw new Error('Mercury not connected for this user. Set MERCURY_API_KEY or connect via OAuth.');
    }

    const integration = rows[0].row_data;
    const expiry = integration.tokenExpiry
        ? new Date(integration.tokenExpiry)
        : null;

    // Token still valid
    if (!expiry || expiry > new Date()) {
        return _maybeDecryptToken(integration.accessToken);
    }

    // Token expired — attempt refresh
    if (!integration.refreshToken) {
        throw new Error('Mercury token expired and no refresh token available');
    }

    const refreshToken = _maybeDecryptToken(integration.refreshToken);
    const { data: tokens } = await axios.post(MERCURY_OAUTH_URL, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
    });

    // Encrypt new tokens before storing.
    // Issue #1742: this used to catch the encrypt failure with no log line at
    // all — not even the console.warn app.js's three OAuth-connect sites had
    // — so a refresh that silently downgraded to plaintext left zero trace
    // anywhere. encryptTokenForStorageWithStatus logs loudly (console.error)
    // and returns whether it actually encrypted, which is now persisted as
    // tokenEncrypted so the row is findable later rather than
    // indistinguishable from one that encrypted successfully.
    const encAccess = encryptTokenForStorageWithStatus(tokens.access_token);
    const encRefresh = encryptTokenForStorageWithStatus(tokens.refresh_token || refreshToken);

    await zerodbService.updateRows('integrations', {
        filter: { userId, provider: 'mercury' },
        update: {
            accessToken: encAccess.value,
            refreshToken: encRefresh.value,
            tokenEncrypted: encAccess.encrypted,
            refreshTokenEncrypted: encRefresh.encrypted,
            tokenExpiry: new Date(
                Date.now() + (tokens.expires_in || 3600) * 1000
            ).toISOString(),
        },
    });

    return tokens.access_token;
}

/**
 * Make an authenticated GET request to Mercury API.
 */
async function _mercuryGet(token, path, params) {
    // Rate limit check
    const now = Date.now();
    if (now - _rateLimitState.windowStart > _rateLimitState.windowMs) {
        _rateLimitState.count = 0;
        _rateLimitState.windowStart = now;
    }
    _rateLimitState.count++;

    try {
        const config = {
            headers: { 'Content-Type': 'application/json' },
            // Mercury supports Basic Auth (token as username, empty password)
            // and Bearer auth. Basic Auth is recommended per their docs.
            auth: { username: token, password: '' },
        };
        if (params) config.params = params;

        const { data } = await axios.get(`${MERCURY_API_BASE}${path}`, config);
        return data;
    } catch (err) {
        if (err.response?.status === 401) {
            throw new Error('Mercury API authentication failed');
        }
        if (err.response?.status === 429) {
            throw new Error('Mercury API rate limit exceeded');
        }
        throw err;
    }
}

/**
 * Make an authenticated POST request to Mercury API.
 */
async function _mercuryPost(token, path, body) {
    // Rate limit check
    const now = Date.now();
    if (now - _rateLimitState.windowStart > _rateLimitState.windowMs) {
        _rateLimitState.count = 0;
        _rateLimitState.windowStart = now;
    }
    _rateLimitState.count++;

    try {
        const config = {
            headers: { 'Content-Type': 'application/json' },
            auth: { username: token, password: '' },
        };

        const { data } = await axios.post(`${MERCURY_API_BASE}${path}`, body, config);
        return data;
    } catch (err) {
        if (err.response?.status === 401) {
            throw new Error('Mercury API authentication failed');
        }
        if (err.response?.status === 429) {
            throw new Error('Mercury API rate limit exceeded');
        }
        throw err;
    }
}

// --- Public methods ---

async function getAccounts(userId) {
    const token = await _getToken(userId);
    return _mercuryGet(token, '/accounts');
}

async function getBalance(userId, accountId) {
    if (!accountId) throw new Error('accountId is required');
    const token = await _getToken(userId);
    return _mercuryGet(token, `/accounts/${accountId}`);
}

async function getTransactions(userId, params = {}) {
    if (!params.accountId) throw new Error('accountId is required');
    const { accountId, ...queryParams } = params;
    const token = await _getToken(userId);
    return _mercuryGet(
        token,
        `/accounts/${accountId}/transactions`,
        queryParams
    );
}

/**
 * List statements for an account, optionally filtered by date range.
 * @param {string} userId
 * @param {string} accountId
 * @param {string} [startDate] - ISO date string
 * @param {string} [endDate] - ISO date string
 * @returns {Object} { statements: [...] }
 */
async function getStatements(userId, accountId, startDate, endDate) {
    const token = await _getToken(userId);
    return _mercuryGet(token, `/accounts/${accountId}/statements`);
}

/**
 * Download a statement PDF as a Buffer.
 * @param {string} userId
 * @param {string} url - Direct URL to the PDF
 * @returns {Buffer} PDF file content
 */
async function downloadStatementPdf(userId, url) {
    const token = await _getToken(userId);
    const response = await axios.get(url, {
        auth: { username: token, password: '' },
        responseType: 'arraybuffer',
    });
    return Buffer.from(response.data);
}

/**
 * Verify a payment by searching transactions for a matching amount.
 */
async function verifyPayment(userId, amount, sinceDate) {
    const token = await _getToken(userId);
    const accountsData = await _mercuryGet(token, '/accounts');
    const accounts = accountsData.accounts || [];

    for (const account of accounts) {
        const txnData = await getTransactions(userId, {
            accountId: account.id,
        });
        const match = (txnData.transactions || []).find(
            (t) =>
                t.amount === amount &&
                t.kind === 'externalTransfer' &&
                t.status === 'sent' &&
                new Date(t.createdAt) >= new Date(sinceDate)
        );
        if (match) {
            return { found: true, transaction: match };
        }
    }

    return { found: false, transaction: null };
}

/**
 * Add a payment recipient.
 * POST /recipients
 */
async function addRecipient(userId, recipientData) {
    if (!recipientData || !recipientData.name) {
        throw new Error('recipientData with name is required');
    }
    const token = await _getToken(userId);
    return _mercuryPost(token, '/recipients', recipientData);
}

/**
 * List all payment recipients.
 * GET /recipients
 */
async function getRecipients(userId) {
    const token = await _getToken(userId);
    return _mercuryGet(token, '/recipients');
}

/**
 * Send a payment (wire or ACH).
 * POST /payments
 */
async function sendPayment(userId, paymentData) {
    if (!paymentData || !paymentData.recipientId || !paymentData.amount) {
        throw new Error('paymentData with recipientId and amount is required');
    }
    const token = await _getToken(userId);
    return _mercuryPost(token, '/payments', paymentData);
}

/**
 * Create an internal transfer between Mercury accounts.
 * POST /internal-transfers
 */
async function createInternalTransfer(userId, transferData) {
    if (!transferData || !transferData.amount) {
        throw new Error('transferData with amount is required');
    }
    const token = await _getToken(userId);
    return _mercuryPost(token, '/internal-transfers', transferData);
}

/**
 * Get a single transaction by ID.
 * GET /transactions/{id}
 */
async function getTransactionById(userId, transactionId) {
    if (!transactionId) throw new Error('transactionId is required');
    const token = await _getToken(userId);
    return _mercuryGet(token, `/transactions/${transactionId}`);
}

// --- Rate limiter helpers for tests ---

function _resetRateLimiter() {
    _rateLimitState = {
        count: 0,
        windowStart: Date.now(),
        limit: 100,
        windowMs: 60000,
    };
}

function _getRateLimitRemaining() {
    return Math.max(0, _rateLimitState.limit - _rateLimitState.count);
}

function _getRateLimitStatus() {
    return {
        remaining: _getRateLimitRemaining(),
        limit: _rateLimitState.limit,
        windowMs: _rateLimitState.windowMs,
    };
}

/**
 * Search transactions across all accounts with amount/direction filtering.
 * Used by SAFE funding verification (#674).
 *
 * @param {Object} params - { userId, minAmount, maxAmount, direction, since }
 * @returns {Promise<Array>} matching transactions
 */
async function searchTransactions(params = {}) {
    const { userId, minAmount, maxAmount, direction, since } = params;
    if (!userId) {
        throw new Error('userId is required for searchTransactions');
    }

    const token = await _getToken(userId);
    const { accounts } = await _mercuryGet(token, '/accounts');

    const allMatches = [];
    for (const account of (accounts || [])) {
        const queryParams = {};
        if (since) queryParams.start = since;

        const { transactions } = await _mercuryGet(
            token,
            `/accounts/${account.id}/transactions`,
            queryParams
        );

        for (const txn of (transactions || [])) {
            const amt = Math.abs(txn.amount);
            if (minAmount !== undefined && amt < minAmount) continue;
            if (maxAmount !== undefined && amt > maxAmount) continue;
            if (direction === 'credit' && txn.amount < 0) continue;
            if (direction === 'debit' && txn.amount > 0) continue;
            allMatches.push(txn);
        }
    }

    return allMatches;
}

/**
 * Check whether Mercury is connected for a given user.
 *
 * @param {string} userId
 * @returns {Promise<Object>} { connected, provider, connectedAt }
 */
async function getConnectionStatus(userId) {
    const result = await zerodbService.queryRows(
        'integrations',
        { userId, provider: 'mercury' },
        { limit: 1 }
    );

    const rows = result?.data || [];
    if (rows.length === 0) {
        return { connected: false };
    }

    const record = rows[0].row_data;
    return {
        connected: true,
        provider: 'mercury',
        connectedAt: record.connectedAt || null,
    };
}

module.exports = {
    getAccounts,
    getBalance,
    getTransactions,
    getStatements,
    downloadStatementPdf,
    verifyPayment,
    searchTransactions,
    getConnectionStatus,
    addRecipient,
    getRecipients,
    sendPayment,
    createInternalTransfer,
    getTransactionById,
    _getToken,
    _mercuryGet,
    _mercuryPost,
    _resetRateLimiter,
    _getRateLimitRemaining,
    _getRateLimitStatus,
};
