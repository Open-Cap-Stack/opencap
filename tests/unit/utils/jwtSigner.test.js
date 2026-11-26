'use strict';

/**
 * Issue #1180 — regression tests.
 *
 * Three controllers used to sign login JWTs with
 * `process.env.JWT_SECRET || 'default_secret'`. 'default_secret' is a public
 * literal in a public repo, so a deploy that lost JWT_SECRET would silently mint
 * tokens anyone could forge for any userId/role/companyId, super_admin included.
 *
 * These tests assert the shared signer fails closed, that the forgeable literal
 * is gone from the three call sites, and that config.JWT_SECRET no longer
 * defaults to 'test-secret' (which made financialReportingController's own
 * falsy guard dead code).
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');

const REPO_ROOT = path.resolve(__dirname, '../../..');

const { signUserToken, getAccessTokenSecret } = require('../../../utils/jwtSigner');

const VALID_SECRET = 'a'.repeat(48);

describe('Issue #1180: utils/jwtSigner', () => {
  const originalSecret = process.env.JWT_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  describe('fails closed when JWT_SECRET is missing', () => {
    it('throws rather than signing when JWT_SECRET is unset', () => {
      delete process.env.JWT_SECRET;
      expect(() => signUserToken({ userId: 'u1', role: 'super_admin' })).toThrow(
        'JWT_SECRET environment variable is required'
      );
    });

    it('throws when JWT_SECRET is an empty string', () => {
      process.env.JWT_SECRET = '';
      expect(() => signUserToken({ userId: 'u1' })).toThrow(
        'JWT_SECRET environment variable is required'
      );
    });

    it('throws when JWT_SECRET is whitespace only', () => {
      process.env.JWT_SECRET = '   ';
      expect(() => signUserToken({ userId: 'u1' })).toThrow(
        'JWT_SECRET environment variable is required'
      );
    });

    it('does NOT fall back to the public literal "default_secret"', () => {
      delete process.env.JWT_SECRET;
      let token;
      try {
        token = signUserToken({ userId: 'attacker', role: 'super_admin' });
      } catch (err) {
        // Expected path: it threw. Nothing was minted, so nothing is forgeable.
        expect(err.message).toMatch(/JWT_SECRET/);
        return;
      }
      // If it ever returns a token with no secret configured, prove it is at
      // least not verifiable with the literal an attacker already knows.
      expect(() => jwt.verify(token, 'default_secret')).toThrow();
    });
  });

  describe('signs correctly when JWT_SECRET is configured', () => {
    beforeEach(() => {
      process.env.JWT_SECRET = VALID_SECRET;
    });

    it('produces a token verifiable with the configured secret', () => {
      const token = signUserToken({
        userId: 'user-123',
        email: 'a@b.com',
        role: 'employee',
        companyId: 'COMP-1',
      });
      const decoded = jwt.verify(token, VALID_SECRET);
      expect(decoded.userId).toBe('user-123');
      expect(decoded.role).toBe('employee');
      expect(decoded.companyId).toBe('COMP-1');
    });

    it('is NOT verifiable with the old hardcoded fallback', () => {
      const token = signUserToken({ userId: 'user-123' });
      expect(() => jwt.verify(token, 'default_secret')).toThrow();
    });

    it('defaults to a 24h expiry, matching the replaced inline calls', () => {
      const token = signUserToken({ userId: 'user-123' });
      const decoded = jwt.verify(token, VALID_SECRET);
      expect(decoded.exp - decoded.iat).toBe(24 * 60 * 60);
    });

    it('allows the expiry to be overridden', () => {
      const token = signUserToken({ userId: 'user-123' }, { expiresIn: '1h' });
      const decoded = jwt.verify(token, VALID_SECRET);
      expect(decoded.exp - decoded.iat).toBe(60 * 60);
    });

    it('re-reads process.env per call rather than caching at module load', () => {
      const rotated = 'b'.repeat(48);
      process.env.JWT_SECRET = rotated;
      const token = signUserToken({ userId: 'user-123' });
      expect(jwt.verify(token, rotated).userId).toBe('user-123');
      expect(() => jwt.verify(token, VALID_SECRET)).toThrow();
    });

    it('rejects a non-object payload', () => {
      expect(() => signUserToken('not-an-object')).toThrow(
        'signUserToken requires an object payload'
      );
      expect(() => signUserToken(null)).toThrow('signUserToken requires an object payload');
    });

    it('getAccessTokenSecret returns the configured secret', () => {
      expect(getAccessTokenSecret()).toBe(VALID_SECRET);
    });
  });
});

describe('Issue #1180: the forgeable fallback is gone from source', () => {
  const CALL_SITES = [
    'controllers/companyClaimController.js',
    'controllers/employeeInviteController.js',
    'controllers/serviceProviderController.js',
  ];

  it.each(CALL_SITES)('%s no longer contains a "default_secret" literal', (relPath) => {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(src).not.toContain('default_secret');
  });

  it.each(CALL_SITES)('%s signs through the shared helper', (relPath) => {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    expect(src).toContain("require('../utils/jwtSigner')");
    expect(src).toContain('signUserToken(');
    // No inline jwt.sign with an inline `||` secret fallback.
    expect(src).not.toMatch(/jwt\.sign\([^)]*process\.env\.JWT_SECRET\s*\|\|/);
  });
});

describe("Issue #1180: config.JWT_SECRET has no 'test-secret' fallback", () => {
  const originalSecret = process.env.JWT_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = originalSecret;
    }
  });

  it('is undefined when JWT_SECRET is unset, so the falsy guard in financialReportingController is live', () => {
    delete require.cache[require.resolve('../../../config/index.js')];
    const config = require('../../../config/index.js');
    delete process.env.JWT_SECRET;
    expect(config.JWT_SECRET).toBeUndefined();
    expect(config.JWT_SECRET).not.toBe('test-secret');
  });

  it('reflects the configured secret when JWT_SECRET is set', () => {
    delete require.cache[require.resolve('../../../config/index.js')];
    const config = require('../../../config/index.js');
    process.env.JWT_SECRET = VALID_SECRET;
    expect(config.JWT_SECRET).toBe(VALID_SECRET);
  });
});
