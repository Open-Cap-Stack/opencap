'use strict';

/**
 * Issue #2050 — the seam between what a document parser EMITS and what the
 * cap-table models DECLARE.
 *
 * `clerkyDocumentParser` defines its own output vocabulary, chosen to read well
 * in an LLM prompt (`sharesGranted`, `exercisePrice`, `granteeName`,
 * `discountRate` as a percentage). The models declare a different one
 * (`numberOfShares`, `strikePrice`, `employeeId`, `discountRate` as a
 * fraction). Nothing reconciled the two, and `commitRecord` spread the parsed
 * payload straight into `Model.create`, so three things happened:
 *
 *   1. Two recordTypes the parser can emit (`boardConsent`, `generic`) were
 *      not in PendingExtraction's enum, and `commitRecord`'s `default:` threw
 *      `Unknown record type`. The row still landed — schema enforcement is
 *      opt-in (`enforceSchema !== true` on every model) — so the extraction
 *      sat in the review queue looking normal and failed only at APPROVAL,
 *      with an opaque 500 and nothing to tell the reviewer why.
 *   2. `discountRate` crossed as a percentage into a field declared
 *      `{ min: 0, max: 1 }`, and `SAFEConversion:444` computes
 *      `seriesPrice * (1 - discountRate)` — so a 20% discount produced a
 *      NEGATIVE conversion price. This is the only one of the three that
 *      silently persisted corrupt data, which makes it the severe one.
 *   3. No grant field name matched, so `numberOfShares` resolved to 0 and
 *      `EquityGrant.create` threw `Number of shares must be positive`.
 *
 * WHY A TABLE RATHER THAN RENAMING THE PROMPT FIELDS. Two reasons. The prompt
 * names are part of an LLM contract that reads better in human words, and
 * changing them changes extraction quality in a way no unit test can see. And
 * the unit conversions (percent -> fraction, a duration in years -> a date)
 * have to live somewhere regardless; a rename would scatter them across four
 * prompts instead of collecting them next to the enum check that catches (1).
 *
 * Normalisation is DEFENSIVE, never lossy: a payload already using the
 * models' own names passes through untouched, because `commitRecord` is shared
 * with the non-Clerky extract path (`extractRecords`), which emits the model
 * spellings directly. That path must keep working byte-for-byte.
 */

/**
 * Record types that carry no cap-table row of their own.
 *
 * A board consent and a generic document are *documents*, not cap-table
 * records: there is no Stakeholder/ShareClass/EquityGrant/SAFE to create from
 * them. Before #2050 they reached `commitRecord`'s `default:` and threw.
 *
 * NOTE the enum itself is deliberately NOT widened — that is #2076's decision
 * and #2076 argues against widening, because `recordType` is read at approval
 * time and should not carry both "which table does this go to" and "we could
 * not classify this document". So these rows still violate
 * PendingExtraction's enum (warn-only, #1189) until #2076 is resolved.
 *
 * What this list fixes is the half that needs no decision: approval no longer
 * dies in `commitRecord`'s `default:` with an opaque `Unknown record type`.
 * That is correct under any of #2076's three options, because none of them
 * makes a board consent into a cap-table row. What must NOT happen either way
 * is inventing a Stakeholder or ShareClass to satisfy the switch.
 */
const NON_COMMITTING_RECORD_TYPES = ['boardConsent', 'generic'];

/**
 * Coerce a possibly-string numeric (ZeroDB returns numbers as strings on some
 * paths) and return null when it is not a finite number, so a missing value
 * stays distinguishable from a real zero.
 */
function numeric(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Normalise a discount rate to the FRACTION the SAFE schema declares.
 *
 * The parser prompt says "percentage, e.g. 20 for 20%"; `models/SAFE.js:29`
 * says `{ min: 0, max: 1 }`; `SAFEConversion:444` reads it as a fraction. The
 * ambiguity is real and unavoidable — 0.2 could be "0.2%" in principle — so
 * the rule is the one the schema already states: anything above 1 is a
 * percentage and is divided by 100; anything within [0, 1] is already a
 * fraction and is left exactly alone.
 *
 * This is the same two-unit hazard `safeDilutionService:18-34` documents as
 * #1786; that sweep did not reach this path.
 *
 * Clamped to 1 at the top: a parsed 150 is not a 150% discount, and letting it
 * through would hand SAFEConversion a negative price, which is the very
 * outcome being fixed. Clamping is visible in the stored row, where a reviewer
 * can see a 100% discount and question it.
 */
function normaliseDiscountRate(value) {
  const n = numeric(value);
  if (n === null) return null;
  if (n < 0) return 0;
  const fraction = n > 1 ? n / 100 : n;
  return fraction > 1 ? 1 : fraction;
}

/**
 * Pick the first key present on `data`, so an already-correct payload wins
 * over a parser alias and neither is clobbered by the other.
 */
function firstPresent(data, keys) {
  for (const key of keys) {
    const value = data[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

/**
 * Keys the parser emits that no schema declares. `commitRecord` spreads
 * `...data`, so these previously rode along as undeclared junk — the
 * #1873/#1906 class — and every vesting calculation silently fell back to the
 * schema's 48/12 defaults instead of the values actually extracted.
 */
const PARSER_ONLY_KEYS = [
  'sharesGranted',
  'exercisePrice',
  'granteeName',
  'granteeEmail',
  'vestingCliffMonths',
  'vestingTotalMonths',
  'expirationYears',
  'mfnClause',
];

function omit(data, keys) {
  const out = { ...data };
  for (const key of keys) delete out[key];
  return out;
}

/**
 * Map a parsed option-grant payload onto EquityGrant's declared field names.
 */
function normaliseEquityGrant(data) {
  const out = omit(data, PARSER_ONLY_KEYS);

  const shares = numeric(firstPresent(data, ['numberOfShares', 'shares', 'sharesGranted']));
  if (shares !== null) out.numberOfShares = shares;

  const strike = numeric(firstPresent(data, ['strikePrice', 'exercisePrice']));
  if (strike !== null) out.strikePrice = strike;

  // Prefer the email: `employeeId` is an identifier, and an email is the only
  // stable one a document gives us. A display name is not an id — writing
  // `granteeName` here is what produced unattributable grants.
  const grantee = firstPresent(data, ['employeeId', 'grantee', 'granteeEmail']);
  if (grantee !== undefined) out.employeeId = String(grantee);

  // Keep the human name, under a field that exists for it rather than as the id.
  const granteeName = firstPresent(data, ['granteeName']);
  if (granteeName !== undefined && out.employeeName === undefined) {
    out.employeeName = String(granteeName);
  }

  // Vesting durations belong inside `vestingSchedule`, which is where
  // EquityGrant declares `cliffMonths` and `vestingPeriodMonths`.
  const cliff = numeric(firstPresent(data, ['vestingCliffMonths']));
  const total = numeric(firstPresent(data, ['vestingTotalMonths']));
  if (cliff !== null || total !== null) {
    out.vestingSchedule = { ...(data.vestingSchedule || {}) };
    if (cliff !== null && out.vestingSchedule.cliffMonths === undefined) {
      out.vestingSchedule.cliffMonths = cliff;
    }
    if (total !== null && out.vestingSchedule.vestingPeriodMonths === undefined) {
      out.vestingSchedule.vestingPeriodMonths = total;
    }
  }

  // `expirationYears` is a DURATION; `expirationDate` is a DATE. EquityGrant
  // already derives a 10-year default when none is given, so this only has to
  // honour a non-default term the document actually states.
  const years = numeric(firstPresent(data, ['expirationYears']));
  if (years !== null && out.expirationDate === undefined) {
    const base = new Date(out.grantDate || data.grantDate || Date.now());
    if (!Number.isNaN(base.getTime())) {
      const expires = new Date(base);
      expires.setFullYear(expires.getFullYear() + years);
      out.expirationDate = expires.toISOString();
    }
  }

  return out;
}

/**
 * Map a parsed SAFE payload onto SAFE's declared field names and units.
 */
function normaliseSafe(data) {
  const out = omit(data, PARSER_ONLY_KEYS);

  const discount = normaliseDiscountRate(firstPresent(data, ['discountRate', 'discount']));
  if (discount !== null) out.discountRate = discount;

  // `mfnClause` is a boolean the parser invents; SAFE expresses the same fact
  // as a `safeType` enum member. Spreading the boolean left the MFN term
  // unrepresented on the row, so it was extracted and then lost.
  if (data.mfnClause === true && data.safeType === undefined) {
    out.safeType = 'mfn';
  }

  return out;
}

/**
 * Normalise an extracted payload for one recordType.
 *
 * Unknown record types pass through untouched rather than throwing: this is a
 * translation layer, and deciding what is committable is `commitRecord`'s job.
 */
function normaliseExtractedData(recordType, data) {
  if (!data || typeof data !== 'object') return data;

  switch (recordType) {
    case 'equityGrant':
      return normaliseEquityGrant(data);
    case 'safe':
      return normaliseSafe(data);
    default:
      return { ...data };
  }
}

module.exports = {
  NON_COMMITTING_RECORD_TYPES,
  normaliseExtractedData,
  normaliseDiscountRate,
  normaliseEquityGrant,
  normaliseSafe,
};
