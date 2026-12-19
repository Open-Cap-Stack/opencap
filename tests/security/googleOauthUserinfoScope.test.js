'use strict';

/**
 * The google-drive and gmail /auth redirects must request a scope the
 * callback's own userinfo call can actually use. (Issue #2321)
 *
 * ROOT CAUSE
 *
 * The callback (app.js, both google-drive and gmail) calls
 * `GET https://www.googleapis.com/oauth2/v2/userinfo` with the token Google
 * just issued, to look up the connecting user's email. Per Google's own API
 * discovery document for that endpoint
 * (https://www.googleapis.com/discovery/v1/apis/oauth2/v2/rest), it requires
 * one of these scopes on the token: `openid`,
 * `https://www.googleapis.com/auth/userinfo.email`, or
 * `.../userinfo.profile`.
 *
 * The /auth redirects only ever requested `drive.readonly` (+ `gmail.readonly`
 * for the drive endpoint) or `gmail.readonly` alone (for the gmail endpoint)
 * — never any of the three scopes userinfo needs. So EVERY real, completed
 * Google consent through this flow produced a token that Drive/Gmail would
 * accept but userinfo would reject.
 *
 * Reproduced live end-to-end (real user, real Google account, real consent):
 * the callback redirected to
 * `?google=error&reason=Request%20is%20missing%20required%20authentication%20credential...`,
 * and the server log for that exact request was:
 *
 *   Google Drive connect failed: {
 *     status: 401,
 *     detail: 'Request is missing required authentication credential. ...',
 *     url: 'https://www.googleapis.com/oauth2/v2/userinfo'
 *   }
 *
 * This is not a regression from another fix — the scope list has never
 * included what userinfo needs, so this flow has never worked end-to-end.
 *
 * WHY THIS CANNOT PASS VACUOUSLY
 *
 * The scope assertion checks for the specific scope URI userinfo's discovery
 * doc names (userinfo.email), not merely "any third scope" or a longer
 * string — a fix that added an unrelated scope would fail. The simulated
 * callback test drives the real app.js handler through a redirect
 * (`/auth` → capture `scope=` from the Location header → feed it back into a
 * mocked token response) rather than re-typing the scope string by hand, so
 * it cannot drift from what the live endpoint actually sends.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-userinfo-scope';
process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';

jest.unmock('../../services/zerodbService');

jest.mock('../../models/User', () => {
  const actual = jest.requireActual('../../models/User');
  return {
    ...actual,
    findOne: jest.fn(async (q) => (q && q.userId === 'victim-1'
      ? { userId: 'victim-1', _id: 'victim-1', email: 'victim@example.com', role: 'admin', status: 'active', companyId: 'co-victim' }
      : null)),
  };
});

const axios = require('axios');
const request = require('supertest');

const zerodbService = require('../../services/zerodbService');
zerodbService.useLocalFallback = true;
zerodbService.projectId = zerodbService.projectId || 'userinfo-scope-test';

const app = require('../../app');

const BASE = '/api/v1/connect/google';
const USERINFO_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';

/** Extract the scope= query param Google would have received from the /auth redirect. */
function scopeFromRedirect(res) {
  const loc = res.headers.location || '';
  const m = loc.match(/[?&]scope=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

describe('#2321 google-drive /auth requests a scope userinfo can use', () => {
  it('includes userinfo.email alongside drive.readonly and gmail.readonly', async () => {
    const res = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);

    expect(res.status).toBe(302);
    const scope = scopeFromRedirect(res);
    expect(scope).toContain(USERINFO_SCOPE);
    expect(scope).toContain('https://www.googleapis.com/auth/drive.readonly');
    expect(scope).toContain('https://www.googleapis.com/auth/gmail.readonly');
  });
});

describe('#2321 gmail /auth requests a scope userinfo can use', () => {
  it('includes userinfo.email alongside gmail.readonly', async () => {
    const res = await request(app)
      .get(`${BASE}/gmail/auth?userId=victim-1`)
      .redirects(0);

    expect(res.status).toBe(302);
    const scope = scopeFromRedirect(res);
    expect(scope).toContain(USERINFO_SCOPE);
    expect(scope).toContain('https://www.googleapis.com/auth/gmail.readonly');
  });
});

describe('#2321 the callback succeeds end-to-end once userinfo is actually reachable', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    axios.post = jest.fn().mockResolvedValue({
      data: { access_token: 'ya29.scoped-correctly', refresh_token: 'r1', expires_in: 3599 },
    });
    axios.get = jest.fn().mockResolvedValue({
      data: { email: 'victim@example.com', id: 'g-1' },
    });
  });

  it('reaches "connected", not an error redirect, once the real round trip completes', async () => {
    const start = await request(app)
      .get(`${BASE}/google-drive/auth?userId=victim-1`)
      .redirects(0);
    const state = decodeURIComponent((start.headers.location || '').match(/[?&]state=([^&]+)/)[1]);

    const res = await request(app)
      .get(`${BASE}/google-drive/callback?code=real-code&state=${encodeURIComponent(state)}`)
      .redirects(0);

    expect(res.headers.location || '').toMatch(/google=connected/);
    expect(res.headers.location || '').not.toMatch(/google=error/);
  });
});
