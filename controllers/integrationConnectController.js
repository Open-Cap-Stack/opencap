/**
 * Integration Connect Controller
 * Handles user integration connections (GitHub, Slack, Google Drive, etc.)
 * Stores connected integrations per user in ZeroDB via the User model.
 *
 * Endpoints:
 *   GET  /api/v1/integrations/connected   - list connected integrations
 *   POST /api/v1/integrations/connect      - connect an integration
 *   POST /api/v1/integrations/disconnect   - disconnect an integration
 */

const User = require('../models/User');

const SUPPORTED_INTEGRATIONS = [
  'github',
  'slack',
  'google-drive',
  'mercury',
  'clerk',
  'jira',
  'quickbooks',
  'xero',
  'docusign',
  'stripe'
];

// Issue #2319: an OAuth-based integration with no provider configured yet
// (no client id/secret) must refuse the connect, not silently record a fake
// "connected" row. `oauthUrls[id] === null` used to mean exactly that, but it
// was indistinguishable from "this integration needs no OAuth at all" and fell
// through to the same direct-connect path real non-OAuth integrations use —
// so clicking Connect for github/slack wrote a fabricated connectedIntegrations
// entry with zero verification, while showing a normal "connected successfully"
// UI. Reproduced live: POST .../connect for github returned 200 success with
// no redirect ever issued to GitHub.
const UNIMPLEMENTED_OAUTH_INTEGRATIONS = new Set(['github', 'slack']);

/**
 * GET /api/v1/integrations/connected
 * Returns the list of integrations the authenticated user has connected.
 */
async function getConnectedIntegrations(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const user = await User.findOne({ userId });
    const userIntegrations = user?.connectedIntegrations || [];

    // Also check the OAuth integrations table for real connections (Google, Mercury)
    try {
      const zerodbService = require('../services/zerodbService');
      // Issue #1451: shared unwrap, so #1082's queryFailed marker is not
      // discarded. Required locally to match this function's existing style.
      const { unwrapRows, markRowsFailed } = require('../services/zerodbRowUnwrap');
      const result = await zerodbService.queryTable('integrations', {
        filter: { userId },
        limit: 20,
      });
      // Issue #1451 (finishing #1326's sweep): this `.map(...)` built a new
      // array and so discarded #1082's NON-ENUMERABLE `queryFailed` marker —
      // a missing `integrations` table read as "no OAuth integrations
      // connected" rather than as a failed query, which is the one conclusion
      // this loop must not draw silently.
      //
      // Two latent bugs in the old expression, both fixed by delegating:
      //   - it handled only `{data}` and a bare array, so a `{rows}` envelope
      //     (which queryTable can return) THREW on `.map`;
      //   - `result.data` threw outright on a null result.
      // Equivalence on every input the original could actually handle is
      // asserted in tests/security/zerodbUnwrapRemainderEquivalence.test.js.
      const unwrapped = unwrapRows(result, 'integrations');
      const stripped = unwrapped.map((row) => {
        if (!row || typeof row !== 'object' || !('row_id' in row)) return row;
        const { row_id: _discardedRowId, ...rest } = row;
        return rest;
      });
      const oauthRows = unwrapped.queryFailed
        ? markRowsFailed(stripped, unwrapped.error, unwrapped.tableName)
        : stripped;
      for (const row of oauthRows) {
        const provider = row.provider;
        const id = provider === 'google' ? 'google-drive' : provider;
        if (id && !userIntegrations.some(i => i.id === id)) {
          userIntegrations.push({
            id,
            name: (id).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
            connectedAt: row.connectedAt,
            email: row.email,
          });
        }
      }
    } catch {
      // integrations table may not exist — ignore
    }

    return res.json({ integrations: userIntegrations });
  } catch (err) {
    console.error('[integrations] getConnected error:', err.message);
    return res.json({ integrations: [] });
  }
}

/**
 * POST /api/v1/integrations/connect
 * Connects an integration for the authenticated user.
 * Body: { integrationId: string }
 */
async function connectIntegration(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { integrationId } = req.body;
    if (!integrationId) {
      return res.status(400).json({ error: 'integrationId is required' });
    }

    if (!SUPPORTED_INTEGRATIONS.includes(integrationId)) {
      return res.status(400).json({
        error: `Integration "${integrationId}" is not supported`,
        supported: SUPPORTED_INTEGRATIONS
      });
    }

    const user = await User.findOne({ userId });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const existing = user.connectedIntegrations || [];
    if (existing.some(i => i.id === integrationId)) {
      return res.status(409).json({ error: 'Integration already connected' });
    }

    // Issue #2319: refuse before anything else runs — this must never reach
    // the direct-connect fallthrough below, which has no way to tell "not
    // built yet" apart from "doesn't need OAuth".
    if (UNIMPLEMENTED_OAUTH_INTEGRATIONS.has(integrationId)) {
      const label = integrationId.charAt(0).toUpperCase() + integrationId.slice(1);
      return res.status(501).json({
        error: `${label} connect is not yet available`,
      });
    }

    // OAuth-based integrations return a redirectUrl for the consent screen.
    // The frontend does window.location.href = redirectUrl to start the flow.
    const API_URL = process.env.NEXT_PUBLIC_API_URL || 'https://api.opencapstack.com';

    const oauthUrls = {
      'google-drive': `${API_URL}/api/v1/connect/google/google-drive/auth?userId=${userId}`,
      'mercury': `${API_URL}/api/v1/connect/mercury/auth?userId=${userId}`,
    };

    if (oauthUrls[integrationId] !== undefined) {
      return res.json({ success: true, redirectUrl: oauthUrls[integrationId] });
    }

    // For non-OAuth integrations, record the connection directly
    const newIntegration = {
      id: integrationId,
      name: integrationId
        .split('-')
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' '),
      connectedAt: new Date().toISOString()
    };

    await User.updateOne(
      { userId },
      {
        $set: {
          connectedIntegrations: [...existing, newIntegration],
          updatedAt: new Date().toISOString()
        }
      }
    );

    return res.json({ success: true, integration: newIntegration });
  } catch (err) {
    console.error('[integrations] connect error:', err.message);
    return res.status(500).json({ error: 'Failed to connect integration', message: err.message });
  }
}

/**
 * POST /api/v1/integrations/disconnect
 * Disconnects an integration for the authenticated user.
 * Body: { integrationId: string }
 */
async function disconnectIntegration(req, res) {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const { integrationId } = req.body;
    if (!integrationId) {
      return res.status(400).json({ error: 'integrationId is required' });
    }

    const user = await User.findOne({ userId });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const existing = user.connectedIntegrations || [];
    const found = existing.some(i => i.id === integrationId);
    if (!found) {
      return res.status(404).json({ error: 'Integration not connected' });
    }

    const updated = existing.filter(i => i.id !== integrationId);

    await User.updateOne(
      { userId },
      {
        $set: {
          connectedIntegrations: updated,
          updatedAt: new Date().toISOString()
        }
      }
    );

    return res.json({ success: true });
  } catch (err) {
    console.error('[integrations] disconnect error:', err.message);
    return res.status(500).json({ error: 'Failed to disconnect integration', message: err.message });
  }
}

module.exports = {
  getConnectedIntegrations,
  connectIntegration,
  disconnectIntegration,
  SUPPORTED_INTEGRATIONS
};
