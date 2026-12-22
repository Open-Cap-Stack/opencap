'use strict';

/**
 * Issue #2349/#2350, end-to-end through supertest (same harness pattern as
 * tests/security/oauthTokenEncryptedMarkerPersisted.test.js):
 *
 * - Reconnecting Google with a DIFFERENT account must REPLACE the stored
 *   credential, not append a second row next to it. Before this fix, every
 *   OAuth callback called insertRow unconditionally, so checkGoogleConnection
 *   (a `limit: 1` query with no ordering guarantee over two matching rows)
 *   could non-deterministically return either account's token.
 * - Connecting via the Gmail-only button must store under the same
 *   provider:'google' value the Drive button uses (issue #2350), so Drive
 *   and Calendar don't report "not connected" after a Gmail-only connect.
 * - DELETE /disconnect must remove the stored credential so the account
 *   reports not-connected and a fresh connect can replace it cleanly.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-google-switch';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';
process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || require('crypto').randomBytes(32).toString('hex');

jest.unmock('../../services/zerodbService');

jest.mock('../../models/User', () => {
  const actual = jest.requireActual('../../models/User');
  const USERS = {
    'user-2349': {
      userId: 'user-2349', _id: 'user-2349', email: 'user2349@example.com',
      role: 'admin', status: 'active', companyId: 'co-2349',
    },
  };
  return { ...actual, findOne: jest.fn(async (q) => (q && USERS[q.userId]) || null) };
});

const axios = require('axios');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const zerodbService = require('../../services/zerodbService');
zerodbService.useLocalFallback = true;
zerodbService.projectId = zerodbService.projectId || 'google-switch-test';

const app = require('../../app');

function stateFromRedirect(res) {
  const loc = res.headers.location || '';
  const m = loc.match(/[?&]state=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

async function connectGoogle(userId, email, { via = 'google-drive' } = {}) {
  axios.post = jest.fn().mockResolvedValue({
    data: { access_token: `token-for-${email}`, refresh_token: `refresh-for-${email}`, expires_in: 3599 },
  });
  axios.get = jest.fn().mockResolvedValue({ data: { email } });

  const start = await request(app)
    .get(`/api/v1/connect/google/${via}/auth?userId=${userId}`)
    .redirects(0);
  const state = stateFromRedirect(start);
  expect(state).toBeTruthy();

  await request(app)
    .get(`/api/v1/connect/google/${via}/callback?code=abc&state=${encodeURIComponent(state)}`)
    .redirects(0);
}

async function authToken(userId, companyId) {
  return jwt.sign({ userId, companyId, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

async function integrationRowsFor(userId, provider) {
  const result = await zerodbService.queryTable('integrations', { filter: { userId, provider } });
  const rows = (result && result.data) || result || [];
  return rows.map((r) => r.row_data || r);
}

describe('#2349/#2350 Google account switch and disconnect, end-to-end', () => {
  it('reconnecting with a different Google account REPLACES the stored row rather than appending a second one', async () => {
    await connectGoogle('user-2349', 'toby@opencapstack.com');
    const afterFirst = await integrationRowsFor('user-2349', 'google');
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0].email).toBe('toby@opencapstack.com');

    await connectGoogle('user-2349', 'toby@ainative.studio');
    const afterSecond = await integrationRowsFor('user-2349', 'google');

    // The core #2349 assertion: exactly one row, for the NEW account — not two.
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0].email).toBe('toby@ainative.studio');
  });

  it('connecting via the Gmail-only button stores under provider:google, not a separate provider:gmail row', async () => {
    await connectGoogle('user-2349', 'gmail-only@example.com', { via: 'gmail' });

    const googleRows = await integrationRowsFor('user-2349', 'google');
    expect(googleRows.length).toBeGreaterThan(0);
    expect(googleRows[googleRows.length - 1].email).toBe('gmail-only@example.com');
  });

  it('DELETE /disconnect removes the stored credential so status reports not connected', async () => {
    await connectGoogle('user-2349', 'toby@opencapstack.com');
    const before = await integrationRowsFor('user-2349', 'google');
    expect(before.length).toBeGreaterThan(0);

    const token = await authToken('user-2349', 'co-2349');
    const res = await request(app)
      .delete('/api/v1/connect/google/disconnect')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.disconnected).toBe(true);

    const statusRes = await request(app)
      .get('/api/v1/connect/google/status')
      .set('Authorization', `Bearer ${token}`);
    expect(statusRes.body.google.connected).toBe(false);
  });
});
