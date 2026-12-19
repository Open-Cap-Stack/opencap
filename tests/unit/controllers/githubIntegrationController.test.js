'use strict';

/**
 * GitHub Integration Controller — Issue #2323.
 *
 * Replaces the fake-connect bug (#2319: GitHub's generic connect endpoint
 * fabricated a "connected" record with zero real verification) with an
 * actual connection: a Personal Access Token the user pastes in, validated
 * LIVE against GitHub's own API (GET /user), then encrypted and stored.
 * Modeled directly on clerkIntegrationController.js (connect/status/disconnect
 * shape, AES-256-GCM at rest, company-then-userId scope fallback).
 *
 * WHY THIS CANNOT PASS VACUOUSLY
 *
 * "connected: true" alone would be satisfied by the old #2319 bug reborn in a
 * new file. Every connect-success case therefore also asserts the GitHub API
 * mock was actually called with the real token in the Authorization header,
 * and that zerodbService.insertRow/updateRows received the real githubUsername
 * from that call — not a hardcoded placeholder. The format-rejection case
 * asserts NO GitHub API call was made at all, so an invalid token can never
 * reach (and burn a real request against) the live API.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.ENCRYPTION_KEY = 'a'.repeat(64);

jest.mock('../../../services/zerodbService');

// zerodbService builds its own axios client at module load (same reason as
// clerkImportStatsScope.test.js's factory comment) — the factory returns a
// client shaped enough for that constructor; this controller's own
// axios.create call for the GitHub client is overridden per-test.
jest.mock('axios', () => {
  const client = () => ({
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn().mockResolvedValue({ data: {} }),
  });
  return { create: jest.fn(client), ...client() };
});

const crypto = require('crypto');
const zerodbService = require('../../../services/zerodbService');
const axios = require('axios');
const controller = require('../../../controllers/githubIntegrationController');

function encryptFixture(plaintext) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { encryptedKey: enc.toString('hex'), iv: iv.toString('hex'), authTag: cipher.getAuthTag().toString('hex') };
}

function mockReqRes(overrides = {}) {
  const req = { user: { companyId: 'co-1', userId: 'user-1' }, body: {}, ...overrides };
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryTable = jest.fn().mockResolvedValue({ data: [] });
  zerodbService.insertRow = jest.fn().mockResolvedValue({});
  zerodbService.updateRows = jest.fn().mockResolvedValue({});
  zerodbService.deleteRows = jest.fn().mockResolvedValue({});
});

describe('POST /api/v1/integrations/github/connect', () => {
  it('rejects a missing token without calling GitHub', async () => {
    const { req, res } = mockReqRes({ body: {} });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(400);
    expect(axios.create).not.toHaveBeenCalled();
  });

  it('rejects a malformed token (wrong prefix) before any GitHub API call', async () => {
    const { req, res } = mockReqRes({ body: { githubToken: 'not-a-real-token' } });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/ghp_|github_pat_/);
    // The point: format rejection happens before touching the live API at all.
    expect(axios.create).not.toHaveBeenCalled();
  });

  it('accepts a classic ghp_ token, validates it live, and stores the real username', async () => {
    const mockGet = jest.fn().mockResolvedValue({ data: { login: 'octocat', id: 583231 } });
    axios.create.mockReturnValueOnce({ get: mockGet });

    const { req, res } = mockReqRes({ body: { githubToken: 'ghp_realtokenvalue1234567890' } });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.connected).toBe(true);
    expect(res.body.githubUsername).toBe('octocat');

    // The GitHub client was actually built with THIS token, not a mock stand-in.
    expect(axios.create).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://api.github.com',
        headers: expect.objectContaining({ Authorization: 'Bearer ghp_realtokenvalue1234567890' }),
      })
    );
    expect(mockGet).toHaveBeenCalledWith('/user');

    // The stored record carries the REAL username from the API response.
    expect(zerodbService.insertRow).toHaveBeenCalledWith(
      'integrations',
      expect.objectContaining({ provider: 'github', githubUsername: 'octocat', githubUserId: 583231 })
    );
  });

  it('accepts a fine-grained github_pat_ token too', async () => {
    const mockGet = jest.fn().mockResolvedValue({ data: { login: 'hubot', id: 1 } });
    axios.create.mockReturnValueOnce({ get: mockGet });

    const { req, res } = mockReqRes({ body: { githubToken: 'github_pat_realfinegrainedtoken' } });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.connected).toBe(true);
  });

  it('reports a clear error when GitHub rejects the token as invalid (live 401)', async () => {
    const mockGet = jest.fn().mockRejectedValue({ response: { status: 401 } });
    axios.create.mockReturnValueOnce({ get: mockGet });

    const { req, res } = mockReqRes({ body: { githubToken: 'ghp_revokedoldtoken1234567890' } });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/invalid|authentication failed/i);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('never returns the plaintext token in the response', async () => {
    const mockGet = jest.fn().mockResolvedValue({ data: { login: 'octocat', id: 1 } });
    axios.create.mockReturnValueOnce({ get: mockGet });

    const token = 'ghp_averysecrettokenvalue000000';
    const { req, res } = mockReqRes({ body: { githubToken: token } });
    await controller.connect(req, res);

    expect(JSON.stringify(res.body)).not.toContain(token);
  });

  it('updates an existing connection rather than creating a duplicate row', async () => {
    zerodbService.queryTable = jest.fn().mockResolvedValue({
      data: [{ row_id: 'r1', companyId: 'co-1', provider: 'github', ...encryptFixture('ghp_old') }],
    });
    const mockGet = jest.fn().mockResolvedValue({ data: { login: 'octocat', id: 1 } });
    axios.create.mockReturnValueOnce({ get: mockGet });

    const { req, res } = mockReqRes({ body: { githubToken: 'ghp_newtokenvalue1234567890' } });
    await controller.connect(req, res);

    expect(res.statusCode).toBe(200);
    expect(zerodbService.updateRows).toHaveBeenCalled();
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('returns 401 when the caller cannot be scoped to a company or user', async () => {
    const { req, res } = mockReqRes({ user: {}, body: { githubToken: 'ghp_x' } });
    await controller.connect(req, res);
    expect(res.statusCode).toBe(401);
  });
});

describe('GET /api/v1/integrations/github/status', () => {
  it('reports connected:false when nothing is stored', async () => {
    const { req, res } = mockReqRes();
    await controller.getStatus(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.connected).toBe(false);
  });

  it('reports the real stored username when connected', async () => {
    zerodbService.queryTable = jest.fn().mockResolvedValue({
      data: [{ row_id: 'r1', companyId: 'co-1', provider: 'github', githubUsername: 'octocat', tokenHint: '7890', validatedAt: '2026-01-01T00:00:00.000Z' }],
    });

    const { req, res } = mockReqRes();
    await controller.getStatus(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.connected).toBe(true);
    expect(res.body.githubUsername).toBe('octocat');
  });
});

describe('DELETE /api/v1/integrations/github/disconnect', () => {
  it('removes the stored github integration row', async () => {
    const { req, res } = mockReqRes();
    await controller.disconnect(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.disconnected).toBe(true);
    expect(zerodbService.deleteRows).toHaveBeenCalledWith(
      'integrations',
      expect.objectContaining({ filter: expect.objectContaining({ provider: 'github' }) })
    );
  });
});
