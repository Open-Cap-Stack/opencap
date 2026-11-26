/**
 * Regression tests for #853 — Mercury shared-key cross-tenant leak.
 *
 * `_getToken(userId)` returned the global MERCURY_API_KEY for ANY userId,
 * before ever consulting the per-user integrations table. With that env var
 * set (as it is in production) every caller received the same real bank
 * connection.
 *
 * Combined with 'founder' being both an allowed Mercury role and the default
 * role for a self-registered account with companyId null, an anonymous signup
 * could read a real production bank connection — live repro returned a
 * $184,220.83 balance and two ACH recipients with full unmasked account and
 * routing numbers for named individuals and businesses.
 *
 * The invariant: the shared key is used only for the user it is bound to, and
 * never as a fallback for anyone else.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  insertRow: jest.fn(),
  updateRows: jest.fn(),
}));

jest.mock('../../../utils/tokenEncryption', () => ({
  encrypt: jest.fn((t) => t),
  decrypt: jest.fn((t) => t),
}));

const mockAxiosGet = jest.fn();
const mockAxiosPost = jest.fn();
jest.mock('axios', () => ({
  get: mockAxiosGet,
  post: mockAxiosPost,
  create: jest.fn(() => ({ get: mockAxiosGet, post: mockAxiosPost })),
}));

const zerodbService = require('../../../services/zerodbService');
const mercuryService = require('../../../services/mercuryService');

const SHARED_KEY = 'mercury_secret_live_key';
const OWNER_ID = 'toby-enterprise-001';
// The shape of the attacker account from the live repro: a self-registered
// founder with no company and no Mercury connection of its own.
const ATTACKER_ID = 'qa-scopeless-1795653955_abc';

describe('#853 — Mercury shared key must be bound to its owner', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.MERCURY_API_KEY = SHARED_KEY;
    process.env.MERCURY_OWNER_USER_ID = OWNER_ID;
    // No per-user OAuth connection exists for anyone by default.
    zerodbService.queryRows.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('gives the shared key to the user it is bound to', async () => {
    await expect(mercuryService._getToken(OWNER_ID)).resolves.toBe(SHARED_KEY);
  });

  it('does NOT give the shared key to an unrelated self-registered account', async () => {
    await expect(mercuryService._getToken(ATTACKER_ID)).rejects.toThrow(/not connected/i);
  });

  it.each([
    ['a different real user', 'some-other-user-123'],
    ['an empty userId', ''],
    ['a null userId', null],
    ['an undefined userId', undefined],
  ])('does NOT give the shared key for %s', async (_label, userId) => {
    await expect(mercuryService._getToken(userId)).rejects.toThrow();
  });

  it('refuses to use the shared key at all when no owner is configured', async () => {
    // An unbound key cannot be attributed to anyone, so it must not be used —
    // this is the exact pre-fix condition that served one bank connection to
    // every caller.
    delete process.env.MERCURY_OWNER_USER_ID;

    await expect(mercuryService._getToken(OWNER_ID)).rejects.toThrow(/not bound to an owner/i);
    await expect(mercuryService._getToken(ATTACKER_ID)).rejects.toThrow(/not bound to an owner/i);
  });

  it('never reaches the Mercury API for a non-owner', async () => {
    await expect(mercuryService.getAccounts(ATTACKER_ID)).rejects.toThrow();
    // The strong assertion: no outbound request was made at all, so no real
    // banking data could have been returned.
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('still lets a non-owner use their OWN OAuth connection', async () => {
    // The shared key must not block legitimate per-user connections.
    zerodbService.queryRows.mockResolvedValue({
      data: [{ row_data: { accessToken: 'their-own-token', tokenExpiry: null } }],
    });

    await expect(mercuryService._getToken(ATTACKER_ID)).resolves.toBe('their-own-token');
  });

  it('falls back to per-user OAuth when no shared key is configured', async () => {
    delete process.env.MERCURY_API_KEY;
    zerodbService.queryRows.mockResolvedValue({
      data: [{ row_data: { accessToken: 'oauth-token', tokenExpiry: null } }],
    });

    await expect(mercuryService._getToken(OWNER_ID)).resolves.toBe('oauth-token');
  });
});
