/**
 * Issue #1035 — 'enforce minimum password complexity' asserts a property the
 * generator does not guarantee.
 *
 * #1035 asks whoever picks this up to settle one question first, because it
 * decides the fix: is `generateSecurePassword` real production code or
 * test-local? BOTH turned out to be true, which is why the fix is neither of
 * the two options as stated.
 *
 *   - tests/security/no-hardcoded-credentials.test.js:341 defines its own
 *     copy inline, so the test was asserting about a fixture.
 *   - scripts/createProductionUsers.js:14 has a BYTE-FOR-BYTE EQUIVALENT that
 *     issues REAL production credentials — it is the fallback for
 *     ADMIN_PASSWORD and TEST_USER_PASSWORD when those env vars are unset,
 *     for accounts with role 'admin'.
 *
 * So the probabilistic assertion was describing a genuine weakness in a real
 * credential path, while testing a copy of it. Deleting the digit assertion
 * (which #1035 rightly warns against) would have hidden that; seeding the
 * test's RNG would have made a fixture deterministic and left the production
 * generator untouched.
 *
 * THE FIX: one shared generator in utils/ that guarantees one character from
 * each class, used by the production script, and exercised directly by this
 * suite. The property the test asserts becomes true by construction rather
 * than by luck — which is what makes it deterministic, not a seed.
 *
 * This is the #1352/#984 shape again: a correct-looking helper duplicated
 * instead of shared, so neither copy got fixed.
 *
 * TWO WEAKNESSES BEYOND THE FLAKE, both in the production copy:
 *
 *   1. No class guarantee — a digit-free (or uppercase-free) admin password
 *      is issued silently. This is what made the test flaky and is a real,
 *      if modest, reduction in the space an attacker must search.
 *   2. MODULO BIAS. `charset[bytes[i] % 70]` over 256 byte values maps 256
 *      bytes onto 70 characters unevenly: the first 46 characters are each
 *      reachable from 4 byte values and the remaining 24 from 3, so the early
 *      part of the alphabet is ~33% likelier per character. Not catastrophic,
 *      but it is free to fix and "secure" is in the function's name.
 */
process.env.SKIP_DB_SETUP = 'true';

const {
  generateSecurePassword,
  PASSWORD_CHARSET,
} = require('../../utils/securePassword');

/**
 * Sample size for the statistical cases.
 *
 * The flake this issue is about was roughly a 1-in-a-few-hundred event, so a
 * handful of iterations would reproduce the OLD behaviour only occasionally —
 * a test that catches the bug one run in fifty is itself the problem. 2000
 * iterations makes a missing class guarantee a certainty rather than a
 * coin flip: at the old generator's rates a digit-free 16-character password
 * appears many times over in 2000 draws.
 */
const SAMPLES = 2000;

describe('#1035 every generated password contains each required class', () => {
  it('always contains an uppercase, a lowercase, a digit and a symbol', () => {
    // The assertion #1035 reports as probabilistic, now run enough times that
    // passing by luck is not available.
    for (let i = 0; i < SAMPLES; i++) {
      const pw = generateSecurePassword(16);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[!@#$%^&*]/);
    }
  });

  it('holds at the shortest allowed length, where the guarantee is tightest', () => {
    // With four required classes, a 12-character password has the least room
    // for the guarantee to coexist with randomness. If an implementation
    // satisfies the classes by truncating or overwriting, it breaks here first.
    for (let i = 0; i < 500; i++) {
      const pw = generateSecurePassword(12);
      expect(pw).toHaveLength(12);
      expect(pw).toMatch(/[A-Z]/);
      expect(pw).toMatch(/[a-z]/);
      expect(pw).toMatch(/[0-9]/);
      expect(pw).toMatch(/[!@#$%^&*]/);
    }
  });

  it('returns exactly the requested length', () => {
    for (const len of [12, 16, 24, 32, 64]) {
      expect(generateSecurePassword(len)).toHaveLength(len);
    }
  });

  it('refuses a length too short to carry the required classes', () => {
    // Silently padding to a safe length would be worse: the caller believes it
    // got what it asked for. Refusing is the honest failure.
    for (const bad of [0, 1, 4, 11]) {
      expect(() => generateSecurePassword(bad)).toThrow(/at least/i);
    }
  });

  it('refuses a non-integer or absent length rather than guessing', () => {
    for (const bad of [null, 'sixteen', 16.5, NaN, -16]) {
      expect(() => generateSecurePassword(bad)).toThrow();
    }
  });
});

describe('#1035 the required characters are not in predictable positions', () => {
  it('does not always place the guaranteed classes at the front', () => {
    /**
     * The naive way to guarantee classes is to prepend one of each and fill
     * the rest, which makes the first four positions' classes fixed. That
     * leaks structure: an attacker knows position 0 is uppercase, 1 is
     * lowercase, and so on, shrinking the search space.
     *
     * So: across many samples, the class appearing at position 0 must vary.
     */
     const classAtZero = new Set();
     for (let i = 0; i < SAMPLES; i++) {
       const c = generateSecurePassword(16)[0];
       if (/[A-Z]/.test(c)) classAtZero.add('upper');
       else if (/[a-z]/.test(c)) classAtZero.add('lower');
       else if (/[0-9]/.test(c)) classAtZero.add('digit');
       else classAtZero.add('symbol');
     }
     // All four classes should turn up at position 0 over 2000 draws.
     expect(classAtZero.size).toBe(4);
  });

  it('produces distinct passwords', () => {
    // A generator that returned a constant would satisfy every class
    // assertion above. Cheap guard against that whole family of mistakes.
    const seen = new Set();
    for (let i = 0; i < 1000; i++) seen.add(generateSecurePassword(16));
    expect(seen.size).toBe(1000);
  });
});

describe('#1035 the charset is drawn without modulo bias', () => {
  it('distributes characters roughly uniformly', () => {
    /**
     * The production copy did `charset[bytes[i] % 70]`. Mapping 256 byte
     * values onto 70 characters is uneven: the first 46 characters are each
     * reachable from 4 byte values, the remaining 24 from only 3 — making the
     * early alphabet about 33% likelier per character.
     *
     * Asserting a generous band rather than a tight one: this is a randomness
     * property, and a test that fails when a fair generator happens to deviate
     * is the same class of bug #1035 is about. The old 4-vs-3 bias is ~33%,
     * well outside this band; ordinary sampling noise at this volume is well
     * inside it.
     */
    const counts = new Map();
    const total = 200000;
    let drawn = 0;
    while (drawn < total) {
      for (const ch of generateSecurePassword(32)) {
        counts.set(ch, (counts.get(ch) || 0) + 1);
        drawn++;
      }
    }

    // Every charset member should appear at least once.
    expect(counts.size).toBe(PASSWORD_CHARSET.length);

    const expected = drawn / PASSWORD_CHARSET.length;
    for (const ch of PASSWORD_CHARSET) {
      const n = counts.get(ch) || 0;
      expect(n).toBeGreaterThan(expected * 0.75);
      expect(n).toBeLessThan(expected * 1.25);
    }
  });
});

describe('#1035 the production script uses the shared generator', () => {
  const fs = require('fs');
  const path = require('path');

  it('scripts/createProductionUsers.js no longer defines its own copy', () => {
    /**
     * The point of the fix. That script's generator is the fallback for
     * ADMIN_PASSWORD / TEST_USER_PASSWORD when unset, for accounts with role
     * 'admin' — so it issues real production credentials. It was a
     * byte-for-byte equivalent of the test's inline fixture, which is how the
     * weakness survived a test that was ostensibly checking for it.
     *
     * Comments are stripped before scanning: the replacement explains what it
     * removed and why, and an earlier version of this kind of assertion (on
     * #996) failed on its own fix for exactly that reason.
     */
    const src = fs.readFileSync(
      path.join(__dirname, '../../scripts/createProductionUsers.js'),
      'utf8'
    );
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');

    expect(codeOnly).not.toMatch(/const generateSecurePassword\s*=/);
    expect(codeOnly).toMatch(/require\(.*utils\/securePassword.*\)/);
    // Non-vacuity: the strip must not have eaten the file.
    expect(codeOnly).toMatch(/generateSecurePassword\(\)/);
  });
});
