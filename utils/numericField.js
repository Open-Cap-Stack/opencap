'use strict';

/**
 * Issue #1779: the one place that answers "this stored field is supposed to be
 * a number — make it one."
 *
 * THE DATA REALITY, measured rather than assumed
 *
 * ZeroDB returns numeric fields as STRINGS for real rows. That is not a
 * hypothesis; #1220 measured it against live production data:
 *
 *   "ZeroDB returns these as STRINGS for real rows — the live ainative-studio
 *    share classes come back as issuedShares "500000" / authorizedShares
 *    "2000000" — and `"500000" > "2000000"` is TRUE in JS, because string
 *    operands compare lexicographically."
 *
 * #1189 compounds it: the ZeroDB base model never enforces declared schema
 * types or `required`, so a field can also arrive absent, null, or as a
 * non-numeric string, and nothing upstream will have rejected it.
 *
 * WHY A SHARED HELPER RATHER THAN A FOURTH LOCAL COPY
 *
 * This exact data reality has now been fixed THREE times, one service at a
 * time, by three different pieces of work:
 *
 *   #1220  capTableHealthService     COMPARISON   `Number(x) || 0` inline
 *   #1772  waterfallAnalysisService  ARITHMETIC   a private `_shareCount`
 *   #1779  safeDilutionService       BOTH         this file
 *
 * Three independent rediscoveries of one fact is the #984/#1148 drift shape
 * this codebase keeps paying for, and it is the case `utils/rowKey.js` (#1661)
 * makes for itself about the id-resolution family. The author of the #1772 fix
 * is the author of this one, which is the most direct evidence available that
 * a private helper per service does not generalise: it did not even survive
 * one hop.
 *
 * TWO FAILURE MODES, ONE CAUSE — worth naming both, because they look
 * unrelated in a diff and a sweep for one misses the other:
 *
 *   ARITHMETIC   `+` on strings CONCATENATES.
 *                "1000000" + "4000000" -> "010000004000000"  (#1772)
 *                "250000" + "500000"   -> "0250000500000"    (#1779)
 *
 *   COMPARISON   `<` and `>` on strings are LEXICOGRAPHIC.
 *                '9000000' < '10000000'  -> false   (9M < 10M is true)
 *                '20' > '9'              -> false   (20 > 9 is true)
 *                '500000' > '2000000'    -> true    (#1220)
 *
 * Neither throws. Both produce plausible-looking wrong answers in money and
 * share counts, which is why they survive review: the arithmetic case still
 * sums to the right total (it just allocates to the wrong parties), and the
 * comparison case still returns one of the real candidate values.
 *
 * Note the comparison bias is systematic, not random: longer numeric strings
 * sort after shorter ones regardless of magnitude, so a bigger number written
 * with more digits reliably "wins" a `>` test and reliably "loses" a `<` test.
 *
 * `Number(x)` plus a finite check, NOT `parseFloat` and not a unary `+`:
 *
 *   - `parseFloat('1e5abc')` is 100000 — it silently accepts trailing garbage,
 *     so a corrupted field becomes a confident wrong number instead of a zero.
 *   - the finite check is what keeps `undefined`/`NaN`/`Infinity` from
 *     poisoning a sum. `+undefined` is NaN and NaN propagates through every
 *     subsequent operation silently.
 *
 * WHICH VALUES REACH THE FALLBACK — #1973 decided this (option B), and it is
 * the single most consequential line in this file to get wrong:
 *
 *     numericField(undefined, 99)  ->  99     absent
 *     numericField(null,      99)  ->  99     absent
 *     numericField('',        99)  ->  99     absent
 *     numericField('   ',     99)  ->  99     absent (whitespace-only string)
 *     numericField([],        99)  ->  99     absent (empty array)
 *     numericField(NaN,       99)  ->  99     present, not a usable number
 *     numericField('ninety',  99)  ->  99     present, not a usable number
 *     numericField(Infinity,  99)  ->  99     present, not finite
 *     numericField(0,         99)  ->   0     a VALUE, not an absence
 *     numericField('0',       99)  ->   0     a VALUE, not an absence
 *
 * So `numericField(x, N)` now means what every caller believed it meant:
 * "absent means N". Before #1973, `null`, `''` and `[]` returned 0 here,
 * because `Number()` maps them to a finite 0 and the finite check accepted
 * that 0 as a genuine value. #1973 catalogued six-plus callers who wrote
 * `numericField(schedule.vestingPeriodMonths, 48)` and got a 0-month period
 * (a division by zero) for a stored `null`, and four different workarounds
 * for it; #2117 was one where this file's own warning was quoted correctly in
 * the calling file and the bug shipped 30 lines below the quote. The warning
 * did not land, so the semantics moved instead.
 *
 * The one-argument form is unaffected: its fallback is 0, and `null`/`''`/`[]`
 * were 0 before and are 0 now. Callers passing an EXPLICIT `undefined` or
 * `null` fallback do see a change — an absent value now comes back as
 * `undefined`/`null` rather than a silent 0 — and every such caller was
 * checked on #1973's PR: each either gates absence itself first, or wanted
 * "absent stays absent" and was being handed a 0.
 *
 * Booleans are NOT treated as absent: `false` is 0 and `true` is 1, as
 * `Number()` says. They are wrong-typed values rather than empties, and the
 * callers that must refuse them gate by `typeof` before calling.
 *
 * A STORED 0 IS NOT ABSENT, and that is the remaining thing a caller has to
 * decide. If 0 is a legitimate value for the field (no cliff, nothing
 * refunded yet), `numericField(x, N)` alone is right. If 0 is impossible for
 * the field (a divisor, a retry ceiling, a conversion ratio) a stored 0 still
 * needs the caller's own guard:
 *
 *     numericField(x, N)            0 is legitimate, absence means N
 *     numericField(x, N) || N       0 is invalid and must also mean N
 *     an explicit presence check    0 and absence differ in a way N cannot
 *                                   express (#2113's exercise window)
 *
 * `tests/security/numericFieldFallbackLedger.test.js` records that decision
 * for every caller passing a non-zero fallback, so a new one has to make it.
 *
 * WHAT THIS IS NOT FOR. Do not use it to paper over a field that should have
 * been validated at the boundary — it is a read-side adaptation to a store
 * that does not enforce types, not a substitute for rejecting bad input. And
 * do not use it on an id: ids are resolved by `utils/rowKey.js`, and coercing
 * one to a number would corrupt it.
 *
 * THE FALLBACK IS NOT A DEFAULT PARAMETER, and that is deliberate. Written as
 * `(value, fallback = 0)`, an explicit `numericField(x, undefined)` — the
 * natural way to ask for "absent stays absent" — silently became
 * `fallback = 0`, because ES default parameters fire on `undefined`. I hit
 * exactly that while writing #1779's `calculateMFNTerms` fix: a SAFE with no
 * valuation cap would have come back as a cap of **0**, which wins every `<`
 * comparison and would have reported a $0 MFN cap for a company whose SAFEs
 * simply have no caps — a worse bug than the one being fixed, introduced by
 * the fix. Using `arguments.length` makes "I passed undefined on purpose"
 * distinguishable from "I passed nothing".
 *
 * @param {*} value - a stored field that is supposed to hold a number
 * @param {number} [fallback=0] - what to return when `value` is ABSENT
 *   (`undefined`, `null`, an empty or whitespace-only string, an empty array)
 *   or is present but not a finite number. A stored `0` / `'0'` is a value and
 *   returns 0, never this fallback — see "A STORED 0 IS NOT ABSENT" above.
 *   Pass `undefined` explicitly to have an absent or unusable field stay
 *   `undefined` rather than becoming 0.
 * @returns {number|*} a finite number, or the fallback
 */
/**
 * Issue #1973: the values that mean "no value was stored". `Number()` maps
 * every one of them to a finite 0, which is why they need naming explicitly.
 */
function isAbsent(value) {
  return value === undefined
    || value === null
    || (typeof value === 'string' && value.trim() === '')
    || (Array.isArray(value) && value.length === 0);
}

function numericField(value, fallback) {
  const orFallback = arguments.length >= 2 ? fallback : 0;
  if (isAbsent(value)) return orFallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : orFallback;
}

module.exports = { numericField };
