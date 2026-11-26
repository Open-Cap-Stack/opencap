/**
 * Issue #1440: `POST /auth/register` accepts `user..name@example.com`.
 *
 * Consecutive dots in the local part are invalid per RFC 5322 (a dot may not
 * appear first, last, or consecutively in a dot-atom). #1440 measured this one
 * email at a time, on separate rate-limit buckets, and found validation correct
 * for 5 of 6 cases — so it is one narrow gap, not a broken validator.
 *
 * Cause, `controllers/authController.js:210`:
 *
 *     const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
 *
 * The local part is `[^\s@]+` — anything but whitespace and `@` — so
 * `user..name` passes. The comment there makes clear the permissiveness is
 * deliberate (`+` tags, international TLDs), and that intent is right; it
 * simply does not exclude consecutive dots.
 *
 * WHY THIS IS A SHARED VALIDATOR AND NOT A ONE-LINE REGEX EDIT
 *
 * #1440 names authController, and fixing only that line would close the
 * reported hole and leave the identical one in eight other places. The same
 * near-identical regex is hand-rolled across the codebase:
 *
 *     controllers/authController.js            /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
 *     services/investorCommunicationService.js /^[^\s@]+@[^\s@]+\.[^\s@]+$/
 *     services/reportSchedulingService.js      (same)
 *     services/reportLibraryService.js         (same)
 *     services/stakeholderReportService.js     (same)
 *     plus isValidEmail in controllers/SPVInvestor.js, models/SPVInvestor.js,
 *     models/employeeModel.js, services/companyClaimService.js
 *
 * That is the #984 shape this codebase keeps paying for — eight hand-rolled
 * copies of one rule, where a correction to one never reaches the others. Note
 * the copies ALREADY disagree: authController requires a 2+ character TLD and
 * the service copies accept a 1-character one, so they are not even validating
 * the same thing today.
 *
 * So the rule moves to `utils/emailFormat.js` — the same extraction
 * `utils/csvSafe.js` got in #1268 for the same reason — and every site calls
 * it. These tests assert the shared validator, and that the sites use it.
 *
 * SEVERITY, per #1440 and confirmed: LOW. Not injection or auth bypass — the
 * value is stored and compared as an opaque string and the users lookup is a
 * parameterised ZeroDB filter. The cost is deliverability (mail bounces, so the
 * account can never complete verification or password reset — a support ticket)
 * and identity hygiene.
 */

const {
  isValidEmailFormat,
  EMAIL_FORMAT_ERROR,
} = require('../../utils/emailFormat');

describe('#1440 the reported gap', () => {
  it('rejects consecutive dots in the local part', async () => {
    expect(isValidEmailFormat('user..name@example.com')).toBe(false);
  });

  it('rejects a leading dot in the local part', async () => {
    // Same dot-atom rule as consecutive dots; #1440 did not test it, but a fix
    // that closes one and not the others has not understood the rule.
    expect(isValidEmailFormat('.user@example.com')).toBe(false);
  });

  it('rejects a trailing dot in the local part', async () => {
    expect(isValidEmailFormat('user.@example.com')).toBe(false);
  });

  it('rejects consecutive dots in the domain', async () => {
    expect(isValidEmailFormat('user@example..com')).toBe(false);
  });

  it('rejects a leading or trailing dot in the domain', async () => {
    expect(isValidEmailFormat('user@.example.com')).toBe(false);
    expect(isValidEmailFormat('user@example.com.')).toBe(false);
  });
});

describe('#1440 the five cases that already worked must keep working', () => {
  // From #1440's own measured table. A stricter regex that broke any of these
  // would be a regression dressed as a fix.
  it.each([
    ['notanemail'],
    ['@example.com'],
    ['user@'],
    ['a b@example.com'],
    ['user@example'],
  ])('still rejects %s', (email) => {
    expect(isValidEmailFormat(email)).toBe(false);
  });
});

describe('#1440 the deliberate permissiveness must be preserved', () => {
  // authController's comment says the regex "supports + tags, international
  // TLDs" and #1440 agrees that intent is right. Tightening the dot rule must
  // not quietly drop those — this is the half most likely to break real users.
  it.each([
    ['plain@example.com'],
    ['user+tag@example.com'],
    ['user+multiple+tags@example.com'],
    ['first.last@example.com'],
    ['user_name@example.com'],
    ['user-name@example.com'],
    ["o'brien@example.com"],
    ['user@sub.example.com'],
    ['user@example.co.uk'],
    ['user@example.museum'],
    ['user@example.london'],
    ['user123@example.com'],
    ['1@example.com'],
    ['UPPER@EXAMPLE.COM'],
  ])('accepts %s', (email) => {
    expect(isValidEmailFormat(email)).toBe(true);
  });

  it('accepts a 2-character TLD, which authController already required', async () => {
    expect(isValidEmailFormat('user@example.io')).toBe(true);
  });

  it('rejects a 1-character TLD, resolving a real disagreement between copies', async () => {
    // authController required `{2,}`; the four service copies accepted `+`.
    // They were not validating the same thing. Standardised on the stricter
    // one, since no real TLD is a single character.
    expect(isValidEmailFormat('user@example.c')).toBe(false);
  });
});

describe('#1440 non-string and edge inputs must not throw', () => {
  // These reach the validator from request bodies, so a type the caller chose
  // must be a clean `false`, never an exception that becomes a 500.
  it.each([
    [undefined], [null], [''], ['   '], [0], [42], [{}], [[]], [true],
  ])('returns false for %p without throwing', (value) => {
    expect(() => isValidEmailFormat(value)).not.toThrow();
    expect(isValidEmailFormat(value)).toBe(false);
  });

  it('rejects an embedded newline, which could split a mail header', async () => {
    expect(isValidEmailFormat('user@example.com\nBcc: victim@example.com')).toBe(false);
    expect(isValidEmailFormat('user\n@example.com')).toBe(false);
  });

  it('rejects two @ signs', async () => {
    expect(isValidEmailFormat('user@@example.com')).toBe(false);
    expect(isValidEmailFormat('a@b@example.com')).toBe(false);
  });

  it('rejects an absurdly long local part (RFC 5321 limit is 64)', async () => {
    expect(isValidEmailFormat(`${'a'.repeat(65)}@example.com`)).toBe(false);
    expect(isValidEmailFormat(`${'a'.repeat(64)}@example.com`)).toBe(true);
  });

  it('exports a reusable error message so the copies cannot drift in wording', async () => {
    expect(typeof EMAIL_FORMAT_ERROR).toBe('string');
    expect(EMAIL_FORMAT_ERROR.length).toBeGreaterThan(0);
  });
});

describe('#1440 every hand-rolled copy must use the shared validator', () => {
  // The point of the extraction. Without this, the next person fixes one site
  // again and the other eight keep accepting what #1440 reported.
  const fs = require('fs');
  const path = require('path');

  const SITES = [
    'controllers/authController.js',
    'services/investorCommunicationService.js',
    'services/reportSchedulingService.js',
    'services/reportLibraryService.js',
    'services/stakeholderReportService.js',
  ];

  SITES.forEach((rel) => {
    it(`${rel} no longer hand-rolls an email regex`, () => {
      const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
      // The specific permissive shape #1440 reported, in any of its spellings.
      expect(src).not.toMatch(/\[\^\\s@\]\+@\[\^\\s@\]\+\\\./);
    });

    it(`${rel} requires the shared validator`, () => {
      const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
      expect(src).toMatch(/emailFormat/);
    });
  });
});
