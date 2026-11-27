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
 * WHICH ABSENT VALUES REACH THE FALLBACK — measured, because this docblock
 * previously said all of them did, and that is the single most consequential
 * line in this file to get wrong:
 *
 *     numericField(undefined, 99)  ->  99     Number(undefined) is NaN
 *     numericField(NaN,       99)  ->  99     NaN is not finite
 *     numericField(Infinity,  99)  ->  99     Infinity is not finite
 *     numericField(null,      99)  ->   0     Number(null) is 0, WHICH IS FINITE
 *     numericField('',        99)  ->   0     Number('')   is 0, WHICH IS FINITE
 *     numericField([],        99)  ->   0     Number([])   is 0, WHICH IS FINITE
 *
 * So `null`, `''` and `[]` do NOT reach the fallback. They return 0, because
 * `Number()` maps them to a finite 0 and the finite check therefore accepts
 * them as genuine values. Only `undefined`, `NaN` and `Infinity` are refused.
 *
 * THIS IS THE #1973 TRAP, and this comment was feeding it. An earlier version
 * of these lines listed `null` and `''` alongside `undefined` as collapsing to
 * the fallback — which reads as a promise that `numericField(x, 48)` returns 48
 * for an absent field. It does not. Callers wrote
 *
 *     numericField(schedule.vestingPeriodMonths, 48)
 *
 * believing that expressed "absent means 48", and got 0 for a stored `null` —
 * a 0-month vesting period, which divides by zero. #1973 catalogues five such
 * instances and four different workarounds; #2117 is one where this file's
 * reasoning was quoted correctly in the calling file and the code still had the
 * bug, 30 lines below the quote.
 *
 * TO GET "ABSENT MEANS N", you need an explicit test, because no argument to
 * this function can express it:
 *
 *     numericField(x, N)        wrong — returns 0 for null/''/[]
 *     numericField(x, N) || N   right WHEN 0 is not a legitimate value
 *     an explicit presence check, when 0 IS legitimate and must be kept
 *
 * Which of the last two is correct depends on whether a stored 0 means
 * something. #2117 needed both in one function — a floor on
 * `vestingPeriodMonths` (a divisor, so 0 is impossible) and none on
 * `cliffPeriodMonths` (0 legitimately means "no cliff") — and #2113 needed the
 * presence check, because there 0 and absence have opposite meanings and no
 * fallback idiom can distinguish them.
 *
 * THE SEMANTICS ARE NOT CHANGED HERE, deliberately. Whether this function
 * SHOULD treat `null`/`''`/`[]` as absent is #1973's open decision, and
 * changing it would alter behaviour at ~every call site in the repo. This
 * comment now describes what the code does; #1973 decides what it ought to do.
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
 * @param {number} [fallback=0] - what to return when `Number(value)` is NOT
 *   FINITE, i.e. for `undefined`, `NaN` and `Infinity` only. `null`, `''` and
 *   `[]` return 0 rather than this fallback, because `Number()` maps them to a
 *   finite 0 — see "WHICH ABSENT VALUES REACH THE FALLBACK" above. This is NOT
 *   an "absent means N" parameter, and treating it as one is #1973's trap.
 *   Pass `undefined` explicitly to have a non-finite field stay `undefined`
 *   rather than becoming 0.
 * @returns {number|*} a finite number, or the fallback
 */
function numericField(value, fallback) {
  const n = Number(value);
  if (Number.isFinite(n)) return n;
  return arguments.length >= 2 ? fallback : 0;
}

module.exports = { numericField };
