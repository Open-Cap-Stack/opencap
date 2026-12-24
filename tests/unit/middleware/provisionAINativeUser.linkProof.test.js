/**
 * provisionAINativeUser account-linking security (issue #2369).
 *
 * THE VULNERABILITY (confirmed live in this codebase before this fix):
 * provisionAINativeUser matched purely by `User.findByEmail(ainativeUser.email)`.
 * If a local, password-based account (authProvider !== 'ainative') happened to
 * share an email with an AINative identity, an AINative login for that email
 * would call `User.updateLastLogin` on the password account and hand back
 * that account's record as the authenticated identity -- no proof that the
 * AINative login and the password account belong to the same person.
 *
 * THE FIX
 *   1. A returning AINative user is now matched by `ainativeId` first --
 *      trusted because it is only ever set after an explicit link.
 *   2. If no ainativeId match, and an email match finds a PASSWORD account
 *      (authProvider !== 'ainative'), that account is NOT signed into and NOT
 *      updated. provisionAINativeUser instead returns a "needs linking proof"
 *      result; no session is issued for it anywhere until that proof is given
 *      (see confirmAinativeLink, a separate endpoint).
 *   3. If no ainativeId match, and an email match finds an `ainative`-flagged
 *      row with a DIFFERENT ainativeId, the login is refused outright (a
 *      logged identity mismatch) -- never silently resolved either way.
 *   4. No existing local account for that email at all -- today's first-time
 *      provisioning, unchanged.
 */

jest.mock('../../../models/User');

const User = require('../../../models/User');

process.env.JWT_SECRET = 'test-secret-key-for-middleware-testing';
process.env.NODE_ENV = 'test';

const { provisionAINativeUser } = require('../../../middleware/authMiddleware');

describe('provisionAINativeUser — account-linking proof (#2369)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const ainativeUser = {
    userId: 'ainative-user-uuid-1',
    email: 'shared@example.com',
    name: 'Real AINative Person',
    isAINativeUser: true,
  };

  it('matches a returning AINative user by ainativeId, not email, and signs them in normally', async () => {
    const existingLinkedUser = {
      userId: 'local-1',
      email: 'shared@example.com',
      ainativeId: 'ainative-user-uuid-1',
      authProvider: 'ainative',
    };
    User.findByAinativeId.mockResolvedValue(existingLinkedUser);

    const result = await provisionAINativeUser(ainativeUser);

    expect(User.findByAinativeId).toHaveBeenCalledWith('ainative-user-uuid-1');
    expect(User.updateLastLogin).toHaveBeenCalledWith('local-1');
    expect(result).toEqual(existingLinkedUser);
    // Must not have fallen through to an email-based match at all.
    expect(User.findByEmail).not.toHaveBeenCalled();
  });

  it('THE VULNERABILITY: an AINative login must NOT sign into or update a password account that merely shares its email', async () => {
    User.findByAinativeId.mockResolvedValue(null);
    const passwordAccount = {
      userId: 'local-victim',
      email: 'shared@example.com',
      authProvider: 'jwt', // a genuine local password account, never linked
      password: '$2b$10$somehash',
    };
    User.findByEmail.mockResolvedValue(passwordAccount);

    const result = await provisionAINativeUser(ainativeUser);

    // The real regression guard: this must come back as "requires linking",
    // not as the password account's own identity.
    expect(result.requiresLinking).toBe(true);
    expect(result.userId).not.toBe('local-victim');
    expect(User.updateLastLogin).not.toHaveBeenCalled();
    expect(User.create).not.toHaveBeenCalled();
  });

  it('refuses the login outright when the AINative account is already linked to a DIFFERENT local account than the email suggests', async () => {
    User.findByAinativeId.mockResolvedValue(null);
    const differentlyLinkedUser = {
      userId: 'local-other',
      email: 'shared@example.com',
      authProvider: 'ainative',
      ainativeId: 'some-other-ainative-id', // NOT ainativeUser.userId
    };
    User.findByEmail.mockResolvedValue(differentlyLinkedUser);

    const result = await provisionAINativeUser(ainativeUser);

    expect(result.refused).toBe(true);
    expect(User.updateLastLogin).not.toHaveBeenCalled();
    expect(User.create).not.toHaveBeenCalled();
  });

  it('provisions a brand-new user when no local account exists for the email at all (unchanged first-login behavior)', async () => {
    User.findByAinativeId.mockResolvedValue(null);
    User.findByEmail.mockResolvedValue(null);
    User.getPermissionsForRole.mockReturnValue([]);
    User.create.mockResolvedValue({
      userId: ainativeUser.userId,
      email: ainativeUser.email,
      authProvider: 'ainative',
      ainativeId: ainativeUser.userId,
    });

    const result = await provisionAINativeUser(ainativeUser);

    expect(User.create).toHaveBeenCalledWith(
      expect.objectContaining({ ainativeId: 'ainative-user-uuid-1', authProvider: 'ainative' })
    );
    expect(result.ainativeId).toBe('ainative-user-uuid-1');
    expect(result.requiresLinking).toBeFalsy();
    expect(result.refused).toBeFalsy();
  });
});
