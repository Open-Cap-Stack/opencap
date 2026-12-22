'use strict';

/**
 * Issue #1742, end-to-end: the google-drive, gmail and mercury OAuth connect
 * callbacks in app.js must persist `tokenEncrypted`/`refreshTokenEncrypted`
 * on the `integrations` row, so a plaintext fallback (key absent, malformed,
 * or wrong) is FINDABLE later instead of indistinguishable from a row that
 * encrypted successfully.
 *
 * Unlike tests/security/oauthTokenEncryptionMarker.test.js (which drives the
 * helper function directly), this drives the REAL route handlers in app.js
 * end-to-end through supertest, with only the outbound HTTP calls (Google /
 * Mercury) and ENCRYPTION_KEY stubbed — the same harness pattern
 * tests/security/googleOauthStateBinding.test.js already established for
 * this file, reused rather than re-invented (#984).
 *
 * Non-vacuity: these assert the STORED VALUE's shape and the marker's value,
 * not merely that insertRow was called — a call-shape assertion is exactly
 * what would pass unchanged if the marker were hardcoded `true`.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-oauth-marker';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';
process.env.MERCURY_CLIENT_ID = process.env.MERCURY_CLIENT_ID || 'test-mercury-client-id';
process.env.MERCURY_CLIENT_SECRET = process.env.MERCURY_CLIENT_SECRET || 'test-mercury-client-secret';

jest.unmock('../../services/zerodbService');

jest.mock('../../models/User', () => {
  const actual = jest.requireActual('../../models/User');
  const USERS = {
    'user-1742': {
      userId: 'user-1742', _id: 'user-1742', email: 'user1742@example.com',
      role: 'admin', status: 'active', companyId: 'co-1742',
    },
  };
  return { ...actual, findOne: jest.fn(async (q) => (q && USERS[q.userId]) || null) };
});

const axios = require('axios');
const request = require('supertest');

const zerodbService = require('../../services/zerodbService');
zerodbService.useLocalFallback = true;
zerodbService.projectId = zerodbService.projectId || 'oauth-marker-test';

const app = require('../../app');

function stateFromRedirect(res) {
  const loc = res.headers.location || '';
  const m = loc.match(/[?&]state=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** Find the most recently inserted integrations row for a provider. */
async function latestIntegrationRow(provider) {
  const result = await zerodbService.queryTable('integrations', { filter: { provider } });
  const rows = (result && result.data) || result || [];
  expect(rows.length).toBeGreaterThan(0);
  const row = rows[rows.length - 1];
  return row.row_data || row;
}

describe('#1742 tokenEncrypted marker, persisted end-to-end', () => {
  const ORIGINAL_KEY = process.env.ENCRYPTION_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    axios.post = jest.fn().mockResolvedValue({
      data: { access_token: 'ya29.real-marker-test', refresh_token: 'r1742', expires_in: 3599 },
    });
    axios.get = jest.fn().mockResolvedValue({
      data: { email: 'someone1742@gmail.com', id: 'g-1742' },
    });
  });

  afterEach(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = ORIGINAL_KEY;
  });

  it('google-drive callback stores tokenEncrypted: true with a valid key, and the value is real ciphertext', async () => {
    const crypto = require('crypto');
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

    const start = await request(app)
      .get('/api/v1/connect/google/google-drive/auth?userId=user-1742')
      .redirects(0);
    const state = stateFromRedirect(start);
    expect(state).toBeTruthy();

    await request(app)
      .get(`/api/v1/connect/google/google-drive/callback?code=abc&state=${encodeURIComponent(state)}`)
      .redirects(0);

    const row = await latestIntegrationRow('google');
    expect(row.tokenEncrypted).toBe(true);
    expect(row.refreshTokenEncrypted).toBe(true);
    // The stored value must not be the plaintext token Google returned.
    expect(row.accessToken).not.toBe('ya29.real-marker-test');
    expect(row.accessToken.split(':')).toHaveLength(3);
  });

  it('google-drive callback stores tokenEncrypted: false and the PLAINTEXT token when ENCRYPTION_KEY is missing', async () => {
    delete process.env.ENCRYPTION_KEY;

    const start = await request(app)
      .get('/api/v1/connect/google/google-drive/auth?userId=user-1742')
      .redirects(0);
    const state = stateFromRedirect(start);

    await request(app)
      .get(`/api/v1/connect/google/google-drive/callback?code=abc&state=${encodeURIComponent(state)}`)
      .redirects(0);

    const row = await latestIntegrationRow('google');
    expect(row.tokenEncrypted).toBe(false);
    expect(row.refreshTokenEncrypted).toBe(false);
    // The integration must still be USABLE on a bad key (#1742's own
    // constraint: fail-closed is a product decision this fix does not make).
    expect(row.accessToken).toBe('ya29.real-marker-test');
  });

  it('gmail callback stores the marker too — not just the google-drive site', async () => {
    const crypto = require('crypto');
    process.env.ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

    const start = await request(app)
      .get('/api/v1/connect/google/gmail/auth?userId=user-1742')
      .redirects(0);
    const state = stateFromRedirect(start);

    await request(app)
      .get(`/api/v1/connect/google/gmail/callback?code=abc&state=${encodeURIComponent(state)}`)
      .redirects(0);

    // Issue #2350: the gmail callback now stores under provider:'google', the
    // same value the google-drive callback uses — both buttons authenticate
    // the same Google account, and searchDriveFiles/listUpcomingEvents only
    // ever look for provider:'google', so a gmail-only connect must land
    // there too rather than under a separate 'gmail' value.
    const row = await latestIntegrationRow('google');
    expect(row.tokenEncrypted).toBe(true);
  });
});
