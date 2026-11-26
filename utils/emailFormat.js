'use strict';

/**
 * Email format validation — ONE definition.
 * Issue #1440.
 *
 * THE BUG THIS FIXES. `POST /auth/register` accepted
 * `user..name@example.com`. Consecutive dots in the local part are invalid per
 * RFC 5322: a dot may not appear first, last, or consecutively in a dot-atom.
 * The validator was
 *
 *     /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
 *
 * whose local part is "anything but whitespace and @", so `user..name` passed.
 *
 * WHY THIS FILE EXISTS RATHER THAN A ONE-LINE REGEX EDIT.
 *
 * #1440 names `controllers/authController.js:210`. Fixing only that line would
 * close the reported hole and leave the identical one in eight other places —
 * the same near-identical regex is hand-rolled across:
 *
 *     controllers/authController.js            /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/
 *     services/investorCommunicationService.js /^[^\s@]+@[^\s@]+\.[^\s@]+$/
 *     services/reportSchedulingService.js      (same)
 *     services/reportLibraryService.js         (same)
 *     services/stakeholderReportService.js     (same)
 *     + isValidEmail in controllers/SPVInvestor.js, models/SPVInvestor.js,
 *       models/employeeModel.js, services/companyClaimService.js
 *
 * That is the #984 shape this codebase keeps paying for: N hand-rolled copies
 * of one rule, where a correction to one never reaches the others. The copies
 * ALREADY disagree — authController required a 2+ character TLD while the
 * service copies accept a 1-character one, so they were not validating the
 * same thing. Standardised here on the stricter form, since no real TLD is one
 * character.
 *
 * Extracted to utils/ for the same reason utils/csvSafe.js was in #1268.
 *
 * WHAT IS DELIBERATELY STILL PERMITTED. authController's comment says the
 * regex "supports + tags, international TLDs", and that intent is correct —
 * `user+tag@example.com` and `user@example.london` are real addresses people
 * use, and rejecting them would be a worse bug than the one being fixed. This
 * tightens ONLY the dot-placement rule and adds the RFC 5321 length limit.
 *
 * NOT a deliverability check. A syntactically valid address may still bounce;
 * that is what the verification email is for. The goal is to refuse addresses
 * that CANNOT be valid, not to predict which will work.
 */

/** RFC 5321 §4.5.3.1: local part max 64 octets, domain max 255. */
const MAX_LOCAL_PART = 64;
const MAX_DOMAIN = 255;

/**
 * A dot-atom: one or more atoms joined by single dots, with no leading,
 * trailing, or consecutive dots. Applied to both the local part and the
 * domain, which is what rejects `user..name`, `.user`, `user.`,
 * `example..com`, `.example.com` and `example.com.` alike.
 *
 * The atom character class stays deliberately broad — RFC 5322 atext plus the
 * characters real-world addresses use — so `+` tags, apostrophes, underscores
 * and hyphens keep working.
 */
const ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const DOT_ATOM = new RegExp(`^${ATOM}(?:\\.${ATOM})*$`);

/**
 * The domain's final label (the TLD) must be at least two characters and
 * alphabetic. `{2,}` is what authController already required; the four service
 * copies accepted a single character, which no real TLD is.
 */
const TLD = /^[A-Za-z]{2,}$/;

const EMAIL_FORMAT_ERROR = 'Invalid email format';

/**
 * Is this a syntactically valid email address?
 *
 * Returns false for every non-string and for the empty string rather than
 * throwing: these values arrive from request bodies, so a type the caller
 * chose must become a clean validation failure, never a 500.
 *
 * @param {*} value
 * @returns {boolean}
 */
function isValidEmailFormat(value) {
  if (typeof value !== 'string') return false;

  const email = value.trim();
  if (email.length === 0) return false;

  // Exactly one @. Checked before splitting so `a@b@c` and `user@@example.com`
  // are refused rather than silently parsed as something else.
  const atCount = (email.match(/@/g) || []).length;
  if (atCount !== 1) return false;

  const [localPart, domain] = email.split('@');

  if (!localPart || !domain) return false;
  if (localPart.length > MAX_LOCAL_PART) return false;
  if (domain.length > MAX_DOMAIN) return false;

  // Any whitespace anywhere — including the newline that could split a mail
  // header if the value were ever interpolated into one.
  if (/\s/.test(email)) return false;

  if (!DOT_ATOM.test(localPart)) return false;
  if (!DOT_ATOM.test(domain)) return false;

  // The domain must be dotted, and its last label must look like a TLD. This
  // is what rejects `user@example`, one of #1440's five already-working cases.
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!TLD.test(labels[labels.length - 1])) return false;

  return true;
}

module.exports = {
  isValidEmailFormat,
  EMAIL_FORMAT_ERROR,
  // Exported for tests and for any caller that genuinely needs the limits.
  MAX_LOCAL_PART,
  MAX_DOMAIN,
};
