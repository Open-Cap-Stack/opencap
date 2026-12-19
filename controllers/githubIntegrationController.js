'use strict';

/**
 * GitHub Integration Controller
 * Issue #2323: real GitHub connection, modeled directly on the existing
 * Clerk integration (clerkIntegrationController.js).
 *
 * Personal Access Token (PAT), not a GitHub OAuth App: no client secret or
 * callback to register, matches the existing Clerk card UX exactly (paste a
 * secret key -> validate live against the provider's own API -> encrypt ->
 * store -> show connected). AINative core's own production GitHub
 * integration (github_settings_service.py) validates the same way against
 * GET api.github.com/user, confirming this is a proven pattern here.
 *
 * Replaces the generic /integrations/connect 501 refusal for 'github' (#2319)
 * with a real, working connection — that refusal stays in place as a safety
 * net for any caller that still reaches the generic endpoint directly.
 *
 * Tokens are encrypted at rest using AES-256-GCM (ENCRYPTION_KEY env var).
 * The plaintext token is never logged or returned after storage.
 */

const crypto = require('crypto');
const axios = require('axios');
const zerodbService = require('../services/zerodbService');
const { unwrapRows, markRowsFailed } = require('../services/zerodbRowUnwrap');

const INTEGRATIONS_TABLE = 'integrations';

// ── Encryption helpers (same scheme as Clerk/Clerky) ─────────────────────────

function getEncryptionKey() {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64) {
    throw new Error('ENCRYPTION_KEY must be a 64-char hex string (32 bytes). Generate with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  }
  return Buffer.from(hex, 'hex');
}

function encryptToken(plaintext) {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    encryptedKey: encrypted.toString('hex'),
    iv: iv.toString('hex'),
    authTag: authTag.toString('hex'),
  };
}

// ── ZeroDB helpers ───────────────────────────────────────────────────────────

function unwrap(result) {
  const rows = unwrapRows(result, 'integrations');
  const renamed = rows.map((row) => {
    if (!row || typeof row !== 'object' || !('row_id' in row)) return row;
    const { row_id: rowId, ...rest } = row;
    return { ...rest, _rowId: rowId };
  });
  return rows.queryFailed
    ? markRowsFailed(renamed, rows.error, rows.tableName)
    : renamed;
}

// Scope integrations by companyId when available, fall back to userId —
// same reasoning as Clerk: lets a user connect GitHub before a company exists.
function getScope(user) {
  if (user?.companyId) return { id: user.companyId, field: 'companyId' };
  return { id: user?.userId, field: 'userId' };
}

async function getIntegration(scopeId, scopeField) {
  const result = await zerodbService.queryTable(INTEGRATIONS_TABLE, {
    filter: { [scopeField]: scopeId, provider: 'github' },
  });
  const rows = unwrap(result);
  return rows[0] || null;
}

// ── GitHub API client ────────────────────────────────────────────────────────

function githubClient(token) {
  return axios.create({
    baseURL: 'https://api.github.com',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'OpenCapStack',
    },
    timeout: 15000,
  });
}

// GitHub PAT formats: classic ("ghp_...") and fine-grained ("github_pat_...").
// Rejecting an obviously-wrong format before a live API call matches the
// Clerk card's sk_live_/sk_test_ prefix check.
function isPlausibleGithubToken(token) {
  return typeof token === 'string' && (token.startsWith('ghp_') || token.startsWith('github_pat_'));
}

// ── Endpoints ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/integrations/github/connect
 * Connect a GitHub account by providing a Personal Access Token.
 * The token is validated live against GitHub, then encrypted and stored.
 */
exports.connect = async (req, res) => {
  const { githubToken } = req.body;
  const scope = getScope(req.user);

  if (!scope.id) {
    return res.status(401).json({ message: 'Could not identify your account. Please log in again.' });
  }

  if (!githubToken || typeof githubToken !== 'string') {
    return res.status(400).json({ message: 'githubToken is required' });
  }

  if (!isPlausibleGithubToken(githubToken)) {
    return res.status(400).json({ message: 'Invalid GitHub token format. Must start with ghp_ or github_pat_' });
  }

  try {
    const client = githubClient(githubToken);
    const { data: ghUser } = await client.get('/user');

    const { encryptedKey, iv, authTag } = encryptToken(githubToken);
    const tokenHint = githubToken.slice(-4);
    const now = new Date().toISOString();

    const existing = await getIntegration(scope.id, scope.field);

    const record = {
      [scope.field]: scope.id,
      provider: 'github',
      encryptedKey,
      iv,
      authTag,
      tokenHint,
      githubUsername: ghUser.login,
      githubUserId: ghUser.id,
      validatedAt: now,
      updatedAt: now,
    };

    if (existing) {
      await zerodbService.updateRows(INTEGRATIONS_TABLE, {
        filter: { [scope.field]: scope.id, provider: 'github' },
        update: record,
      });
    } else {
      await zerodbService.insertRow(INTEGRATIONS_TABLE, {
        integrationId: `integration_${crypto.randomUUID()}`,
        createdAt: now,
        ...record,
      });
    }

    return res.status(200).json({
      connected: true,
      githubUsername: ghUser.login,
      tokenHint,
      message: `Connected as ${ghUser.login}.`,
    });
  } catch (err) {
    if (err.response?.status === 401) {
      return res.status(400).json({ message: 'Invalid GitHub token — authentication failed. Check the token in your GitHub settings.' });
    }
    console.error('github connect error:', err.message);
    return res.status(500).json({ message: 'Failed to validate GitHub token. Try again.' });
  }
};

/**
 * DELETE /api/v1/integrations/github/disconnect
 * Removes the stored GitHub integration for the company/user.
 */
exports.disconnect = async (req, res) => {
  const scope = getScope(req.user);
  if (!scope.id) return res.status(401).json({ message: 'Could not identify your account.' });

  try {
    await zerodbService.deleteRows(INTEGRATIONS_TABLE, {
      filter: { [scope.field]: scope.id, provider: 'github' },
    });
    return res.status(200).json({ disconnected: true });
  } catch (err) {
    console.error('github disconnect error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/v1/integrations/github/status
 * Returns the real connection state for the authenticated user's company.
 */
exports.getStatus = async (req, res) => {
  const scope = getScope(req.user);

  try {
    if (!scope.id) {
      return res.status(200).json({ connected: false });
    }

    const integration = await getIntegration(scope.id, scope.field);

    return res.status(200).json({
      connected: !!integration,
      githubUsername: integration?.githubUsername || null,
      tokenHint: integration?.tokenHint || null,
      validatedAt: integration?.validatedAt || null,
    });
  } catch (err) {
    console.error('github status error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};
