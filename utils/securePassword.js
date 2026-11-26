/**
 * Secure password generation.
 *
 * Issue #1035: `tests/security/no-hardcoded-credentials.test.js` asserted that
 * a generated password contains an uppercase, a lowercase AND a digit — a
 * property the generator did not guarantee. It drew every character
 * independently from a mixed alphabet, so a digit-free password was uncommon
 * but routine, and the test failed intermittently. It had turned up in BOTH
 * the "fixed by your change" and "newly failing" columns of separate
 * full-suite comparisons, which is what makes a flaky security test expensive:
 * it invites misattribution in either direction.
 *
 * #1035 asked which of two fixes applied, depending on whether the generator
 * was real or test-local. BOTH were true:
 *
 *   - the test defined its own copy inline (so it was asserting about a
 *     fixture), and
 *   - `scripts/createProductionUsers.js` carried a byte-for-byte equivalent
 *     that issues REAL production credentials — the fallback for
 *     ADMIN_PASSWORD / TEST_USER_PASSWORD when those are unset, on accounts
 *     with role 'admin'.
 *
 * So the probabilistic assertion was describing a genuine weakness in a live
 * credential path while testing a copy of it. Seeding the test's RNG would
 * have made a fixture deterministic and left production alone; deleting the
 * digit assertion (which #1035 rightly warns against) would have hidden it.
 *
 * One shared implementation instead, which the test exercises directly. The
 * #1352/#984 shape: a correct-looking helper duplicated rather than shared, so
 * neither copy got fixed.
 *
 * TWO FIXES OVER THE ORIGINAL
 *
 * 1. CLASS GUARANTEE. One character from each of the four classes is included,
 *    then the remainder is filled from the full alphabet and the whole string
 *    is shuffled. The test's property is now true BY CONSTRUCTION — which is
 *    what makes it deterministic, rather than a seeded RNG.
 *
 *    The shuffle matters. Prepending one of each class and filling the rest
 *    would also satisfy the assertions, while fixing the class of the first
 *    four positions — leaking structure and shrinking the space an attacker
 *    must search. A Fisher-Yates shuffle over crypto-random indices removes
 *    the positional tell.
 *
 * 2. NO MODULO BIAS. The original did `charset[bytes[i] % 70]`. Mapping 256
 *    byte values onto a 70-character alphabet is uneven: the first 46
 *    characters are each reachable from 4 byte values and the remaining 24
 *    from 3, so the early alphabet is ~33% likelier per character. Rejection
 *    sampling draws uniformly instead. Modest on its own, but it is free and
 *    "secure" is in the function's name.
 *
 * Both use `crypto.randomBytes`, never `Math.random`.
 */

const crypto = require('crypto');

/**
 * Character classes. Each is guaranteed to contribute at least one character,
 * so the number of classes sets the minimum usable length.
 *
 * The symbol set deliberately matches the original's `!@#$%^&*` rather than
 * widening it: a generated credential may be pasted into a shell, a URL or a
 * connection string by whoever receives it, and quoting bugs in those places
 * are a real operational cost. Entropy comes from length, which callers
 * control.
 */
const UPPERCASE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWERCASE = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const SYMBOLS = '!@#$%^&*';

const CHARACTER_CLASSES = [UPPERCASE, LOWERCASE, DIGITS, SYMBOLS];

/** The full alphabet, identical in membership to the generators this replaces. */
const PASSWORD_CHARSET = CHARACTER_CLASSES.join('');

/** Below this, the four class guarantees leave no room for randomness. */
const MIN_PASSWORD_LENGTH = 12;

/**
 * A uniformly distributed integer in [0, max), via rejection sampling.
 *
 * `randomBytes(n) % max` is biased whenever `max` does not divide the byte
 * range evenly — the #1035 secondary finding. Here, byte values at or above
 * the largest multiple of `max` are discarded and redrawn, so every outcome
 * is equally likely.
 *
 * Draws one byte at a time: `max` is always well under 256 for this module
 * (the alphabet is 70, the largest shuffle index is the password length), and
 * the expected number of rejections is below one.
 */
function randomIndex(max) {
  if (!Number.isInteger(max) || max <= 0 || max > 256) {
    throw new Error(`randomIndex: max must be an integer in 1..256, got ${max}`);
  }
  // Largest multiple of `max` that fits in a byte; values at or above it bias.
  const limit = Math.floor(256 / max) * max;
  for (;;) {
    const byte = crypto.randomBytes(1)[0];
    if (byte < limit) return byte % max;
  }
}

/** One uniformly chosen character from `charset`. */
function randomChar(charset) {
  return charset[randomIndex(charset.length)];
}

/**
 * Fisher-Yates shuffle in place, using crypto-random indices.
 *
 * Without this, the guaranteed characters would sit in fixed positions and
 * their classes would be predictable — see the header.
 */
function shuffleInPlace(chars) {
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars;
}

/**
 * Generate a cryptographically random password containing at least one
 * uppercase letter, one lowercase letter, one digit and one symbol.
 *
 * @param {number} length - total length; must be an integer >= 12
 * @returns {string} the generated password
 * @throws {Error} when `length` is not an integer >= MIN_PASSWORD_LENGTH
 */
function generateSecurePassword(length = 16) {
  // Refuses rather than padding to a safe length: silently returning
  // something other than what was asked for is how a caller ends up believing
  // it has a 16-character credential when it does not.
  if (!Number.isInteger(length) || length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `generateSecurePassword: length must be an integer of at least ${MIN_PASSWORD_LENGTH}, got ${length}`
    );
  }

  // One from each class first, so the guarantee cannot fail.
  const chars = CHARACTER_CLASSES.map(randomChar);

  // Remainder from the full alphabet.
  while (chars.length < length) {
    chars.push(randomChar(PASSWORD_CHARSET));
  }

  return shuffleInPlace(chars).join('');
}

module.exports = {
  generateSecurePassword,
  PASSWORD_CHARSET,
  MIN_PASSWORD_LENGTH,
  CHARACTER_CLASSES,
};
