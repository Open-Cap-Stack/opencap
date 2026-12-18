'use strict';

/**
 * The google/gmail OAuth callbacks' error redirect must never put the literal
 * text "[object Object]" in `reason=`. (Issue #2316)
 *
 * ROOT CAUSE
 *
 * Both callbacks (app.js, google-drive and gmail) built the redirect's
 * `reason` with:
 *
 *     err.response?.data?.error_description || err.response?.data?.error
 *       || err.response?.data?.message || err.message
 *
 * Google's OAuth TOKEN endpoint returns a flat string error
 * (`{error: "invalid_grant", error_description: "..."}`), but other Google
 * APIs this flow also calls (userinfo) return a NESTED error object
 * (`{error: {code, message, status}}`). The expression above picks whichever
 * field exists without checking its type, so when `data.error` is an object
 * it becomes `detail`, and `encodeURIComponent(detail)` calls `String()` on
 * it — producing the literal text "[object Object]" in a user-facing URL
 * (reproduced in production as
 * /data-rooms/reconstruct?google=error&reason=%5Bobject%20Object%5D).
 *
 * The fix (`extractGoogleOAuthErrorDetail`) only ever selects a string: when
 * `data.error` is an object it falls through to that object's own `.message`
 * instead of the object itself.
 *
 * WHY THIS CANNOT PASS VACUOUSLY
 *
 * The negative assertion (`not.toContain('object Object')`) alone would be
 * satisfied by returning an empty or constant placeholder string, which fixes
 * the symptom but throws away the diagnostic value of `reason=`. Each case
 * also asserts the SPECIFIC expected text survives, so a fix that replaced
 * the object with a generic fallback (rather than digging out its `.message`)
 * would fail the positive assertion even though it also happens to dodge the
 * literal "[object Object]" string.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-oauth-error-detail';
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
zerodbService.projectId = zerodbService.projectId || 'oauth-error-detail-test';

const app = require('../../app');

const BASE = '/api/v1/connect/google';

/** Drive one google-drive /auth -> /callback round trip and return the final redirect Location. */
async function runCallback(path) {
  const start = await request(app)
    .get(`${BASE}/google-drive/auth?userId=victim-1`)
    .redirects(0);
  const state = decodeURIComponent((start.headers.location || '').match(/[?&]state=([^&]+)/)[1]);

  const res = await request(app)
    .get(`${path}?code=real-code&state=${encodeURIComponent(state)}`)
    .redirects(0);
  return res.headers.location || '';
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('google-drive callback: reason= must not serialize an error object as [object Object]', () => {
  it('extracts the nested .message when the token exchange fails with a Google-API-shaped object error', async () => {
    axios.post = jest.fn().mockRejectedValue({
      response: {
        status: 400,
        data: { error: { code: 400, message: 'invalid_grant: Bad Request', status: 'INVALID_ARGUMENT' } },
      },
    });

    const location = await runCallback(`${BASE}/google-drive/callback`);

    expect(location).toMatch(/google=error/);
    expect(location).not.toContain('object%20Object');
    expect(location).not.toContain('object Object');
    expect(decodeURIComponent(location)).toContain('invalid_grant: Bad Request');
  });

  it('still surfaces the flat string error_description from the OAuth token endpoint', async () => {
    axios.post = jest.fn().mockRejectedValue({
      response: {
        status: 400,
        data: { error: 'invalid_grant', error_description: 'Malformed auth code.' },
      },
    });

    const location = await runCallback(`${BASE}/google-drive/callback`);

    expect(location).not.toContain('object Object');
    expect(decodeURIComponent(location)).toContain('Malformed auth code.');
  });

  it('falls back to the underlying error message when there is no response body at all', async () => {
    axios.post = jest.fn().mockRejectedValue({ message: 'getaddrinfo ENOTFOUND oauth2.googleapis.com' });

    const location = await runCallback(`${BASE}/google-drive/callback`);

    expect(location).not.toContain('object Object');
    expect(decodeURIComponent(location)).toContain('getaddrinfo ENOTFOUND');
  });

  it('extracts the object-shaped error from the userinfo call too, not just the token exchange', async () => {
    axios.post = jest.fn().mockResolvedValue({
      data: { access_token: 'ya29.real', refresh_token: 'r1', expires_in: 3599 },
    });
    axios.get = jest.fn().mockRejectedValue({
      response: {
        status: 403,
        data: { error: { code: 403, message: 'Insufficient Permission', status: 'PERMISSION_DENIED' } },
      },
    });

    const location = await runCallback(`${BASE}/google-drive/callback`);

    expect(location).toMatch(/google=error/);
    expect(location).not.toContain('object Object');
    expect(decodeURIComponent(location)).toContain('Insufficient Permission');
  });
});

describe('gmail callback: same object-error shape, same fix applies', () => {
  async function runGmailCallback() {
    const start = await request(app)
      .get(`${BASE}/gmail/auth?userId=victim-1`)
      .redirects(0);
    const state = decodeURIComponent((start.headers.location || '').match(/[?&]state=([^&]+)/)[1]);

    const res = await request(app)
      .get(`${BASE}/gmail/callback?code=real-code&state=${encodeURIComponent(state)}`)
      .redirects(0);
    return res.headers.location || '';
  }

  it('extracts the nested .message instead of serializing the error object', async () => {
    axios.post = jest.fn().mockRejectedValue({
      response: {
        status: 400,
        data: { error: { code: 400, message: 'invalid_grant: Bad Request', status: 'INVALID_ARGUMENT' } },
      },
    });

    const location = await runGmailCallback();

    expect(location).toMatch(/gmail=error/);
    expect(location).not.toContain('object Object');
    expect(decodeURIComponent(location)).toContain('invalid_grant: Bad Request');
  });
});
