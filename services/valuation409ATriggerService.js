/**
 * 409A Valuation Trigger Service
 * Issue #654: Automatic 409A trigger detection
 *
 * Detects conditions that require a new 409A valuation:
 * - 12+ months since last 409A
 * - New funding round
 * - New share class created
 *
 * Integrates with alertService to send alerts when triggers fire.
 */

const STALENESS_THRESHOLD_MONTHS = 12;
const MS_PER_DAY = 1000 * 60 * 60 * 24;

/**
 * Issue #2037: `monthsOld` for a company with NO 409A on record.
 *
 * `checkStaleness` returns `Infinity` for that case, which is the honest
 * in-process value — the age is genuinely unbounded — and it is LOAD-BEARING:
 * `getUrgency` is a ladder of `>` comparisons and `Infinity > 24` is what makes
 * the no-409A company report `critical`.
 *
 * But `JSON.stringify` has no representation for `Infinity` and emits `null`:
 *
 *   JSON.stringify({ monthsOld: Infinity })  ->  '{"monthsOld":null}'
 *
 * So `GET /api/v1/valuations/409a/staleness-check` sent `monthsOld: null` for
 * the single highest-urgency case the endpoint exists to flag, while a company
 * 46.9 months stale sent `46.9`. A consumer that sorts, charts or formats that
 * field puts "never had a 409A" wherever `null` lands — in a descending sort,
 * last, i.e. the company most in breach appears least urgent. `isStale` and
 * `triggerReason` do carry the truth in the same payload, so this is not a
 * silent wrong answer; but a `null` in a numeric column reads as "no data"
 * rather than "maximal", which is the worse of the two misreadings.
 *
 * WHY NOT `null` AT THE SOURCE, which is the obvious one-line fix: `getUrgency`
 * would then see `null > 24`, `null > 12` and `null > 9` — all false — and with
 * no trigger events present the highest-urgency company would be reported
 * `'low'`. That converts a presentation defect into a wrong decision, the
 * #1873 shape where a confident non-answer is believed because it occupies a
 * numeric field.
 *
 * WHY NOT A LARGE FINITE SENTINEL at the source: any such constant has to beat
 * the `> 24` rung forever, and a number like `1e9` then flows into display and
 * comparison as if it were a measurement. `riskAssessmentService`'s `999` is
 * exactly that trap — #1992's ledger work is currently untangling it being
 * mistaken for data.
 *
 * So `Infinity` stays internal and is converted at the ONE serialisation
 * boundary, `analyzeStaleness`, which is what the live route returns. The wire
 * value is `null` — the same thing the client already received — but it is now
 * accompanied by an explicit `monthsOldIsUnbounded` flag, so a consumer can
 * distinguish "no 409A ever" from "field missing" without parsing
 * `triggerReason` prose.
 *
 * NOTE a pre-existing divergence, recorded rather than changed:
 * `services/capTableHealthService.js:233` already returns `monthsOld: null` for
 * this same case, deliberately. The two services therefore answer the same
 * question with the same wire value but different intent. Not reconciled here —
 * that file is a different endpoint with its own `score: 0` semantics and has
 * #2015 open against it.
 */
const MONTHS_OLD_UNBOUNDED = Infinity;

/**
 * Check if a given 409A valuation date is stale (>12 months old).
 *
 * @param {string|null} lastValuationDateIso
 * @returns {{ isStale: boolean, monthsOld: number, daysRemaining: number, triggerReason: string }}
 */
function checkStaleness(lastValuationDateIso) {
  if (!lastValuationDateIso) {
    return {
      isStale: true,
      // Issue #2037: stays `Infinity` here on purpose — see
      // MONTHS_OLD_UNBOUNDED above. `getUrgency` compares this with `>`, and
      // this is the value that makes a company with no 409A `critical`.
      // Converted to a JSON-safe shape by `analyzeStaleness`.
      monthsOld: MONTHS_OLD_UNBOUNDED,
      daysRemaining: 0,
      triggerReason: 'No 409A valuation on record'
    };
  }

  const lastDate = new Date(lastValuationDateIso);
  const now = new Date();
  const diffMs = now - lastDate;
  const diffDays = diffMs / MS_PER_DAY;
  const diffMonths = diffDays / 30.44;

  const thresholdDays = STALENESS_THRESHOLD_MONTHS * 30.44;
  const daysRemaining = Math.max(0, Math.round(thresholdDays - diffDays));

  const isStale = diffMonths >= STALENESS_THRESHOLD_MONTHS;

  return {
    isStale,
    monthsOld: parseFloat(diffMonths.toFixed(1)),
    daysRemaining,
    triggerReason: isStale
      ? `409A valuation is ${diffMonths.toFixed(1)} months old — exceeds 12 months threshold`
      : null
  };
}

/**
 * Trigger event types that require a new 409A
 */
const TRIGGER_EVENT_TYPES = new Set(['funding_round', 'new_share_class', 'last_409a']);

/**
 * Detect trigger events that require a new 409A valuation.
 *
 * @param {Array<{ type: string, date: string, details: object }>} events
 * @returns {Array<{ type: string, date: string, requiresNewValuation: boolean, description: string }>}
 */
function detectTriggers(events) {
  if (!Array.isArray(events) || events.length === 0) return [];

  const triggers = [];

  for (const event of events) {
    if (event.type === 'funding_round') {
      triggers.push({
        type: 'funding_round',
        date: event.date,
        requiresNewValuation: true,
        description: `New funding round detected: ${event.details?.round || 'unknown'}`
      });
    } else if (event.type === 'new_share_class') {
      triggers.push({
        type: 'new_share_class',
        date: event.date,
        requiresNewValuation: true,
        description: `New share class created: ${event.details?.className || 'unknown'}`
      });
    } else if (event.type === 'last_409a') {
      const staleness = checkStaleness(event.date);
      if (staleness.isStale) {
        triggers.push({
          type: 'staleness',
          date: event.date,
          requiresNewValuation: true,
          description: staleness.triggerReason
        });
      }
    }
  }

  return triggers;
}

/**
 * Map months old / trigger count to urgency level
 */
function getUrgency(monthsOld, triggerCount) {
  if (monthsOld > 24 || triggerCount > 1) return 'critical';
  if (monthsOld > 12 || triggerCount === 1) return 'high';
  if (monthsOld > 9) return 'medium';
  return 'low';
}

/**
 * Full staleness analysis for a company.
 *
 * @param {{ companyId: string, lastValuationDate: string|null, recentEvents: Array }} companyData
 * @returns {Promise<Object>}
 */
async function analyzeStaleness(companyData) {
  const { companyId, lastValuationDate, recentEvents = [] } = companyData;

  const stalenessCheck = checkStaleness(lastValuationDate);

  // Also check for staleness through events
  const eventsWithLast409a = stalenessCheck.isStale && lastValuationDate
    ? [...recentEvents, { type: 'last_409a', date: lastValuationDate, details: {} }]
    : recentEvents;

  const triggers = detectTriggers(eventsWithLast409a);

  const isStale = stalenessCheck.isStale || triggers.length > 0;
  const urgency = isStale
    ? getUrgency(stalenessCheck.monthsOld, triggers.length)
    : 'low';

  let recommendedAction = 'none';
  if (triggers.length > 0 || stalenessCheck.isStale) {
    recommendedAction = 'initiate_409a_valuation';
  }

  return {
    companyId,
    isStale,
    // Issue #2037: the serialisation boundary. `urgency` above is computed from
    // the raw `Infinity` FIRST — the order matters, and reversing these two
    // lines is the regression this guards against.
    staleness: toSerialisableStaleness(stalenessCheck),
    triggers,
    urgency,
    recommendedAction,
    checkedAt: new Date().toISOString()
  };
}

/**
 * Make a staleness result safe to send over JSON without losing what the
 * unbounded case means.
 *
 * Issue #2037: `JSON.stringify` renders `Infinity` as `null`, so the no-409A
 * case arrived at the client as `monthsOld: null` — indistinguishable from a
 * missing field, for the highest-urgency state this endpoint reports. The wire
 * value stays `null` (changing it to a number would be inventing an age), but
 * `monthsOldIsUnbounded` now says *why*, so a consumer can render "no 409A on
 * record" or sort it first without parsing `triggerReason` prose.
 *
 * `Number.isFinite` rather than `=== Infinity`: `NaN` would also serialise to
 * `null`, and a NaN age is a bug rather than an unbounded one — this reports it
 * as unbounded (the safe direction for an urgency signal) instead of letting it
 * through as a silent `null`. There is no path producing NaN today; the guard
 * costs nothing and the alternative fails quietly.
 *
 * @param {{ isStale: boolean, monthsOld: number, daysRemaining: number,
 *           triggerReason: string|null }} staleness
 * @returns {Object} the same shape, plus `monthsOldIsUnbounded`
 */
function toSerialisableStaleness(staleness) {
  if (!staleness || typeof staleness !== 'object') return staleness;

  const unbounded = typeof staleness.monthsOld !== 'number'
    || !Number.isFinite(staleness.monthsOld);

  return {
    ...staleness,
    monthsOld: unbounded ? null : staleness.monthsOld,
    monthsOldIsUnbounded: unbounded
  };
}

module.exports = {
  checkStaleness,
  detectTriggers,
  analyzeStaleness,
  // Issue #2037: exported so a future caller that bypasses `analyzeStaleness`
  // can reuse the one conversion rather than re-deriving it. `checkStaleness`
  // deliberately still returns the raw `Infinity` — its ~1 internal consumer
  // (`getUrgency`, via `analyzeStaleness`) needs it, and a second definition of
  // "what does unbounded serialise to" is how #1938's sender/preflight pair
  // drifted.
  toSerialisableStaleness
};
