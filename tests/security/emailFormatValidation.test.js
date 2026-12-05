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
    // #2189: services/reportSchedulingService.js was a site in this sweep but
    // is deleted (dead report-scheduling subsystem), so it is removed here.
    'services/reportLibraryService.js',
    'services/stakeholderReportService.js',
    // Issue #1583: these were named in #1440's own header as part of the same
    // sweep and were NOT converted. Adding them here is what turns this block
    // from a list of successes into a list of obligations.
    'models/SPVInvestor.js',
    'models/employeeModel.js',
    'services/companyClaimService.js',
    // Issue #1583: a 10th copy #1440 never listed at all. It was found by the
    // scanning ratchet below, not by enumeration — which is the argument for
    // scanning in one line.
    'controllers/newsletterController.js',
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

  // Issue #1583: `controllers/SPVInvestor.js` is deliberately NOT in the list
  // above. It never hand-rolled a regex — it calls
  // `SPVInvestor.validators.isValidEmail`, so it was already fixed the moment
  // the model was, and requiring it to import `utils/emailFormat` directly
  // would be asking for a redundant second path to the same rule.
  //
  // Asserting the delegation is the right check instead: it is what makes the
  // bulk-invite path inherit the fix, and it is exactly the kind of link that
  // a later "tidy-up" could sever without any test noticing.
  it('controllers/SPVInvestor.js reaches the shared rule by delegating to the model', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../..', 'controllers/SPVInvestor.js'), 'utf8'
    );
    expect(src).toMatch(/SPVInvestor\.validators\.isValidEmail/);
    // And it must not grow its own copy later.
    expect(src).not.toMatch(/\[\^\\s@\]\+@\[\^\\s@\]\+\\\./);
  });

  it('the bulk-invite path actually rejects an RFC-invalid address end to end', () => {
    // The delegation above is structural. This is behavioural: it proves the
    // model's validator — as reached through the model's public surface, the
    // way the controller reaches it — refuses what #1440 reported.
    // eslint-disable-next-line global-require
    const SPVInvestor = require('../../models/SPVInvestor');
    expect(SPVInvestor.validators.isValidEmail('user..name@example.com')).toBe(false);
    expect(SPVInvestor.validators.isValidEmail('.user@example.com')).toBe(false);
    expect(SPVInvestor.validators.isValidEmail('user.@example.com')).toBe(false);
    // And still accepts the addresses people really use.
    expect(SPVInvestor.validators.isValidEmail('user+tag@example.co.uk')).toBe(true);
  });
});

/**
 * Issue #1583 — the ratchet #1440 needed and did not have.
 *
 * ## Why the previous block could not catch this
 *
 * The list above was hardcoded, and it contained exactly the five files that
 * HAD been converted. So it passed while the four files #1440's own header
 * named as part of the same sweep kept the vulnerable regex on live write
 * paths. A guard enumerating its successes cannot fail; it reassures without
 * covering, which is worse than no guard because `utils/emailFormat.js`
 * existing reads as "this is handled now".
 *
 * That is why this block SCANS instead of listing. A tenth copy added
 * tomorrow in a file nobody thought to enumerate fails here immediately.
 *
 * ## Why an allowlist rather than a flat ban
 *
 * `utils/emailFormat.js` itself must contain the pattern, and some files
 * legitimately mention a loose pattern inside a COMMENT explaining the bug
 * (this very suite does). So the scan looks for a regex literal being
 * constructed, and keeps a small, explicitly-justified allowlist. Anything
 * else is an offender.
 */
describe('#1583 no new hand-rolled email validator can be added anywhere', () => {
  const fs = require('fs');
  const path = require('path');

  const ROOT = path.join(__dirname, '../..');
  const DIRS = ['controllers', 'services', 'models', 'middleware', 'routes', 'utils'];

  // Every permissive shape actually found in this codebase, as a REGEX LITERAL
  // (leading `/`), so a mention inside a comment or a string does not trip it.
  const BAD_PATTERNS = [
    // /^[^\s@]+@[^\s@]+\.[^\s@]+$/  and the {2,} variant
    /\/\^\[\^\\s@\]\+@\[\^\\s@\]/,
    // /^\S+@\S+\.\S+$/
    /\/\^\\S\+@\\S\+\\\.\\S\+\$\//,
    // /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/  — domain-strict, local-part-broken
    /\/\^\[\^\\s@\]\+@\[\^\\s@\.\]\+/,
  ];

  // The ONE file allowed to define the rule. Nothing else needs an exception;
  // if a file genuinely does, the justification belongs here in writing.
  const ALLOWED = new Set(['utils/emailFormat.js']);

  const walk = (dir) => {
    const out = [];
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return out;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...walk(rel));
      } else if (entry.name.endsWith('.js')) {
        out.push(rel);
      }
    }
    return out;
  };

  const files = DIRS.flatMap(walk);

  it('scans a real set of files, so this ratchet cannot pass vacuously', () => {
    // Without this, a broken path or a renamed directory would make the guard
    // check nothing and report success — the exact failure mode it exists to
    // prevent, and the one that let #1440's sweep stop at 5 of 9.
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain(path.join('utils', 'emailFormat.js'));
  });

  it('finds no hand-rolled email regex outside utils/emailFormat.js', () => {
    const offenders = [];

    for (const rel of files) {
      if (ALLOWED.has(rel.split(path.sep).join('/'))) continue;
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      for (const pattern of BAD_PATTERNS) {
        if (pattern.test(src)) {
          offenders.push(`${rel} matches ${pattern}`);
          break;
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  it('the allowlist stays minimal and every entry still exists', () => {
    // An allowlist that accumulates entries silently re-authorises the bug.
    expect(ALLOWED.size).toBe(1);
    for (const rel of ALLOWED) {
      expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
    }
  });
});
