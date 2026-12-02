/**
 * Vesting Calculator Service
 * Issue #78: Implement Automated Vesting Schedules
 *
 * Provides vesting calculations including:
 * - Vested share calculations based on cliff and frequency
 * - Acceleration clause calculations
 * - Timeline generation for visualization
 *
 * ---------------------------------------------------------------------------
 * Issue #2069: every numeric field here arrives as a STRING.
 *
 * ZeroDB returns numeric fields as strings for real rows (#1220, measured
 * against live production data), and `models/VestingSchedule.js` declares
 * `totalShares`, `cliffPeriodMonths` and `vestingPeriodMonths` as
 * `type: 'number'` without enforcing it (#1189 — the base model never applies
 * declared types). The schema saying "number" is exactly what let this survive
 * review for so long.
 *
 * THREE DEFECTS CAME FROM THAT, and they are worth distinguishing because the
 * first is not a wrong-answer bug at all:
 *
 *   1. `generateVestingTimeline` NEVER TERMINATED. Its loop variable started
 *      as `cliffPeriodMonths + periodMonths` -> `"12" + 1` = `"121"`, a
 *      string. `month <= vestingPeriodMonths` then compared two strings, and
 *      `"121" <= "48"` is TRUE lexicographically. `month += periodMonths`
 *      concatenated, so `month` only ever grew a digit and never escaped. Two
 *      live routes (`/vesting-schedules/:id/timeline` and `/visualization`)
 *      pinned a worker core forever. It did not even OOM — the growing string
 *      is the only real allocation — so there was no crash to restart from.
 *
 *   2. The CLIFF DATE landed decades late, via a sub-family worth naming:
 *      `setMonth(getMonth() + storedField)`. `getMonth()` is a number, so
 *      `number + string` concatenates, and `setMonth` then ACCEPTS the numeric
 *      string instead of rejecting it:
 *
 *        start 2026-01-01  getMonth()=0  0 + "12" = "012" -> month 12  -> 2117-10
 *        start 2026-06-15  getMonth()=5  5 + "12" = "512" -> month 512 -> 2068-09
 *
 *      No throw, no NaN, just a confident wrong date. January is the MILD
 *      case; every other start month is worse. This is the same sub-family as
 *      #2046 (`equityPlanReportService`), fixed there independently.
 *
 *   3. `unvestedShares` was a STRING on the two early-return branches and a
 *      number after the cliff, and the controller spreads the result straight
 *      into its JSON response. `services/terminationService.js:242` already
 *      carried `numericField(vestingResult.unvestedShares, 0)` as a
 *      consumer-side workaround — the #1973 shape, a downstream patch standing
 *      in for an upstream fix.
 *
 * WHY A NORMALISER RATHER THAN `numericField` AT EACH SITE. There are a dozen
 * read sites across six methods, five of which re-destructure the same three
 * fields, and four of which call each other. Coercing per site means the next
 * method added to this class is unprotected by default, which is precisely how
 * #1811's family reached a fifth recurrence. Normalising once at each public
 * entry point makes the invariant "inside this class the three fields are
 * numbers" hold by construction.
 *
 * THE DEFAULTS ARE LOAD-BEARING. `cliffPeriodMonths` keeps 12 and
 * `vestingPeriodMonths` keeps 48, matching the destructuring defaults they
 * replace. These are defaults for an ABSENT field, so the fallback must not be
 * 0: a 0-month vesting period would divide by zero while a 0-month cliff would
 * vest everything immediately.
 *
 * Issue #2117: the paragraph above was RIGHT, and the code below did not
 * achieve it. `numericField(x, N)` alone is not enough — its fallback fires
 * only when `Number(value)` is NON-finite, and `Number(null)`, `Number('')`
 * and `Number([])` are all 0, which IS finite. So only `undefined` ever
 * reached the stated default:
 *
 *     numericField(null, 48)      = 0
 *     numericField('',   48)      = 0
 *     numericField([],   48)      = 0
 *     numericField(undefined, 48) = 48
 *
 * And `models/VestingSchedule.js:57-58` declares `default: 12`/`default: 48`
 * which the ZeroDB base model never applies (#1189), so a row genuinely can
 * carry an explicit `null`.
 *
 * MEASURED — 100,000 shares, 48-month schedule, 12-month cliff, start
 * 2026-01-01, read at 2028-01-01, i.e. exactly 50% vested:
 *
 *   correct   vestedShares 50000, vestingPercentage 50, timeline 37 entries
 *   null/''   vestedShares null,  vestingPercentage null, timeline 0 entries
 *
 * `vestedShares: null` is `NaN` through `JSON.stringify`, so an employee
 * holding 50,000 vested shares was told they hold an unknown quantity — while
 * `cliffReached: true` and `monthsElapsed: 24` were CORRECT in the same
 * payload, which is what made it read as a rendering problem rather than a
 * calculation failure. `generateVestingTimeline` returned `[]` outright:
 * `sharesPerPeriod` became `Infinity` and the loop guard `1 <= 0` was false.
 *
 * THE FLOOR GOES ON ONE FIELD, NOT BOTH — and working out which took running
 * the existing suite rather than reasoning about it. My first version floored
 * both and broke three pre-existing tests, because the two fields differ in a
 * way the shared #1973 framing hides:
 *
 *   vestingPeriodMonths   a DIVISOR (`:354`, `:202`, `:211`). 0 is not a
 *                         configuration but an arithmetic impossibility — it
 *                         yields Infinity/NaN, not a schedule. There is no
 *                         "0-month vesting period" to respect, so it is floored.
 *
 *   cliffPeriodMonths     0 is LEGITIMATE and means "no cliff".
 *                         `generateVestingTimeline:442` tests
 *                         `cliffPeriodMonths > 0` precisely to skip the cliff
 *                         event, and this service's own suite encodes it three
 *                         times. NOT floored.
 *
 * For the cliff, absence and zero are genuinely indistinguishable once
 * `Number()` has collapsed them — and 0 is the SAFE reading of that ambiguity,
 * because it vests on the normal schedule from month one rather than
 * withholding shares behind a cliff the holder may never have agreed to.
 *
 * #1973 (option B) changed numericField so an absent value reaches the
 * fallback. For the PERIOD that is exactly the intent: an absent period is now
 * 48 in the helper, and the `|| 48` floor stays only for a STORED 0, which
 * would still divide by zero. For the CLIFF it would have changed the reading
 * above from "no cliff" to "12 months" on the read side alone, out of step
 * with `models/VestingSchedule.js`'s write side — so the cliff deliberately
 * keeps its pre-#1973 rule (see `withNumericPeriods`).
 *
 * Contrast #2113's `postTerminationExercisePeriodDays`, where 0 is likewise
 * legitimate but absence had to be distinguished from zero with an explicit
 * presence check, because there the two have opposite consequences. So the
 * #1973 trap has at least three different correct resolutions depending on
 * whether 0 is impossible, safe, or meaningfully distinct from absence — which
 * is the reusable lesson, and the reason not to copy any one of these fixes to
 * another site by reflex.
 *
 * `totalShares` deliberately keeps a plain `numericField(x, 0)`: 0 IS the right
 * answer for an absent share count, since a schedule with no shares vests
 * nothing. Applying a floor there by symmetry would be wrong.
 *
 * The idiom is not invented here — `services/equityPlanReportService.js:665`
 * already carries it, with its own explanation of why the trailing floor is
 * required. This file was written for the same issue family and omitted it.
 *
 * SCOPE HONESTY. Only defects 1-3 above are live. Several `totalShares` reads
 * are consumed solely by `-`, `/` and `*`, which coerce, so normalising them
 * is consistency rather than a fix — and `calculateAcceleration` was verified
 * CORRECT on string input before any change here (measured: identical output
 * for numeric and string rows), because it only ever uses `-` and `*`. Stated
 * plainly so a later reader does not mistake the whole diff for bug-fixing.
 */

const { numericField } = require('../utils/numericField');

/**
 * Issue #2069: the three numeric fields of a VestingSchedule, as numbers.
 *
 * Returns a shallow copy rather than mutating, because callers pass rows they
 * do not own — `vestingScheduleController.createVestingSchedule` hands in the
 * object it is about to persist, and coercing in place would silently rewrite
 * what gets written to the database. That may well be desirable, but it is a
 * separate decision from fixing the arithmetic, and making it here by accident
 * is how a read-side fix turns into an unreviewed write-side migration.
 */
function withNumericPeriods(schedule) {
  return {
    ...schedule,
    // 0 is the correct answer for an absent share count — no floor. See the
    // header's note on why this line is deliberately not symmetric with the
    // two below.
    totalShares: numericField(schedule.totalShares, 0),
    // Issue #2117: `cliffPeriodMonths` gets NO floor, because 0 is a
    // legitimate value here meaning "no cliff" — `generateVestingTimeline:442`
    // tests `cliffPeriodMonths > 0` precisely to skip the cliff event, and
    // three pre-existing tests in this service's own suite encode it ("should
    // handle no cliff period", ":109"; "daily vesting next event", ":305"; "no
    // cliff period in timeline"). A floor here broke all three — caught by
    // running the existing suite, not by review.
    //
    // Issue #1973: DELIBERATELY NOT `numericField(x, 12)`. Option B makes
    // that return 12 for a null/''/[] cliff, where this line used to return 0
    // ("no cliff") — and the WRITE side, `models/VestingSchedule.js` create,
    // still reads null/''/[] as 0 and stores `cliffDate = vestingStart` for
    // such rows. Changing only this read side would compute a 12-month cliff
    // for schedules whose stored cliffDate says there is none, i.e. withhold
    // shares from employees already shown as vesting. So this mirrors the
    // write side's own rule (`Number()` + finite check, 12 only when
    // non-finite) and the two sides agree by construction. Whether an absent
    // cliff SHOULD mean 12 is a product decision for both sides together,
    // flagged on #1973's PR rather than taken here.
    // Inline rather than a named helper: a named Number()+isFinite helper is
    // the second definition #1784's guard forbids, and this is not a general
    // coercion rule — it is one field matching one writer.
    cliffPeriodMonths: Number.isFinite(Number(schedule.cliffPeriodMonths))
      ? Number(schedule.cliffPeriodMonths)
      : 12,
    // `vestingPeriodMonths` DOES get the floor: it is a divisor
    // (`:354`, `:202`, `:211`), so 0 is not a configuration but an arithmetic
    // impossibility — it yields Infinity/NaN rather than any schedule. There is
    // no "0-month vesting period" to respect.
    vestingPeriodMonths: numericField(schedule.vestingPeriodMonths, 48) || 48
  };
}

class VestingCalculatorService {
  /**
   * Calculate the number of vested shares as of a given date
   * @param {Object} schedule - Vesting schedule object
   * @param {Date} calculationDate - Date to calculate vesting as of
   * @returns {Object} Vesting calculation result
   */
  static calculateVestedShares(rawSchedule, calculationDate = new Date()) {
    // Issue #2069: see withNumericPeriods. Without this, `unvestedShares` was
    // returned as the RAW `totalShares` on the two early-return branches below
    // — a string — while the post-cliff branch returned a number.
    const schedule = withNumericPeriods(rawSchedule);
    const {
      totalShares,
      vestingStartDate,
      cliffPeriodMonths,
      vestingPeriodMonths,
      vestingFrequency = 'monthly'
    } = schedule;

    const startDate = new Date(vestingStartDate);
    const calcDate = new Date(calculationDate);

    // If calculation date is before vesting start, no vesting
    if (calcDate < startDate) {
      return {
        vestedShares: 0,
        unvestedShares: totalShares,
        vestingPercentage: 0,
        monthsElapsed: 0,
        cliffReached: false
      };
    }

    // Calculate months elapsed
    const monthsElapsed = this._calculateMonthsElapsed(startDate, calcDate);

    // Check if cliff has been reached
    const cliffReached = monthsElapsed >= cliffPeriodMonths;

    if (!cliffReached) {
      return {
        vestedShares: 0,
        unvestedShares: totalShares,
        vestingPercentage: 0,
        monthsElapsed,
        cliffReached: false
      };
    }

    // Calculate vesting based on frequency
    let vestedMonths;
    switch (vestingFrequency) {
      case 'daily':
        // For daily vesting, calculate exact days
        const daysElapsed = this._calculateDaysElapsed(startDate, calcDate);
        const totalDays = vestingPeriodMonths * 30; // Approximate
        vestedMonths = Math.min(daysElapsed / 30, vestingPeriodMonths);
        break;

      case 'monthly':
        vestedMonths = Math.min(monthsElapsed, vestingPeriodMonths);
        break;

      case 'quarterly':
        const quartersElapsed = Math.floor(monthsElapsed / 3);
        vestedMonths = Math.min(quartersElapsed * 3, vestingPeriodMonths);
        break;

      case 'annually':
        const yearsElapsed = Math.floor(monthsElapsed / 12);
        vestedMonths = Math.min(yearsElapsed * 12, vestingPeriodMonths);
        break;

      default:
        vestedMonths = Math.min(monthsElapsed, vestingPeriodMonths);
    }

    // Calculate vested percentage and shares
    const vestingPercentage = (vestedMonths / vestingPeriodMonths) * 100;
    const vestedShares = Math.floor((vestingPercentage / 100) * totalShares);
    const unvestedShares = totalShares - vestedShares;

    return {
      vestedShares,
      unvestedShares,
      vestingPercentage,
      monthsElapsed,
      cliffReached: true,
      vestedMonths
    };
  }

  /**
   * Calculate acceleration based on events
   * @param {Object} schedule - Vesting schedule object
   * @param {Date} calculationDate - Date to calculate as of
   * @param {Object} accelerationEvent - Acceleration event details
   * @returns {Object} Acceleration calculation result
   */
  static calculateAcceleration(rawSchedule, calculationDate, accelerationEvent) {
    // Issue #2069: normalised for consistency, NOT because this method was
    // broken. Verified by measurement before changing anything: on a
    // string-field row it already returned output identical to the numeric
    // row, because every use of `totalShares` here is `-` or `*`, both of
    // which coerce. Recorded so a reader does not infer a defect from a diff.
    const schedule = withNumericPeriods(rawSchedule);
    const { accelerationTerms, totalShares } = schedule;
    const { type, changeOfControlDate, terminationDate, terminationType } = accelerationEvent;

    // Calculate current vested shares
    const currentVesting = this.calculateVestedShares(schedule, calculationDate);
    const unvestedShares = totalShares - currentVesting.vestedShares;

    // Check single trigger
    if (accelerationTerms?.singleTrigger?.enabled) {
      const singleTriggerEvents = ['change_of_control', 'ipo', 'merger', 'acquisition'];
      if (singleTriggerEvents.includes(type)) {
        const accelerationPercentage = accelerationTerms.singleTrigger.accelerationPercentage || 100;
        const acceleratedShares = Math.floor((accelerationPercentage / 100) * unvestedShares);

        return {
          acceleratedShares: currentVesting.vestedShares + acceleratedShares,
          accelerationType: 'single_trigger',
          newVestedShares: currentVesting.vestedShares + acceleratedShares,
          previousVestedShares: currentVesting.vestedShares,
          accelerationPercentage
        };
      }
    }

    // Check double trigger
    if (accelerationTerms?.doubleTrigger?.enabled && type === 'double_trigger') {
      // Must have both change of control AND qualifying termination
      if (changeOfControlDate && terminationDate && terminationType) {
        const windowMonths = accelerationTerms.doubleTrigger.windowPeriodMonths || 12;
        const qualifyingTerminations = accelerationTerms.doubleTrigger.terminationTypes || [
          'involuntary_without_cause',
          'constructive_termination',
          'good_reason'
        ];

        // Check if termination is within window of change of control
        const cocDate = new Date(changeOfControlDate);
        const termDate = new Date(terminationDate);
        const monthsDiff = this._calculateMonthsElapsed(cocDate, termDate);

        if (qualifyingTerminations.includes(terminationType) && monthsDiff <= windowMonths) {
          const accelerationPercentage = accelerationTerms.doubleTrigger.accelerationPercentage || 100;
          const acceleratedShares = Math.floor((accelerationPercentage / 100) * unvestedShares);

          return {
            acceleratedShares: currentVesting.vestedShares + acceleratedShares,
            accelerationType: 'double_trigger',
            newVestedShares: currentVesting.vestedShares + acceleratedShares,
            previousVestedShares: currentVesting.vestedShares,
            accelerationPercentage
          };
        }
      }
    }

    // No acceleration applicable
    return {
      acceleratedShares: 0,
      accelerationType: null,
      newVestedShares: currentVesting.vestedShares,
      previousVestedShares: currentVesting.vestedShares,
      accelerationPercentage: 0
    };
  }

  /**
   * Get the next vesting event from a given date
   * @param {Object} schedule - Vesting schedule object
   * @param {Date} fromDate - Date to calculate next event from
   * @returns {Object|null} Next vesting event or null if fully vested
   */
  static getNextVestingEvent(rawSchedule, fromDate = new Date()) {
    // Issue #2069: DEFECT 2 lives below, at the `cliffDate.setMonth(...)` call.
    // A string `cliffPeriodMonths` put the cliff 42 years out (2068 for a
    // June start, 2117 for January), and this method's result is both returned
    // by GET /vesting-schedules/:id/calculate and PERSISTED as
    // `nextVestingDate` by createVestingSchedule.
    const schedule = withNumericPeriods(rawSchedule);
    const {
      totalShares,
      vestingStartDate,
      cliffPeriodMonths,
      vestingPeriodMonths,
      vestingFrequency = 'monthly'
    } = schedule;

    const startDate = new Date(vestingStartDate);
    const calcFromDate = new Date(fromDate);

    // Calculate current vesting
    const currentVesting = this.calculateVestedShares(schedule, calcFromDate);

    // If fully vested, no next event
    if (currentVesting.vestedShares >= totalShares) {
      return null;
    }

    // If before cliff, next event is cliff
    if (!currentVesting.cliffReached) {
      const cliffDate = new Date(startDate);
      cliffDate.setMonth(cliffDate.getMonth() + cliffPeriodMonths);

      const cliffShares = Math.floor((cliffPeriodMonths / vestingPeriodMonths) * totalShares);

      return {
        eventDate: cliffDate,
        eventType: 'cliff',
        sharesToVest: cliffShares,
        cumulativeVested: cliffShares
      };
    }

    // Calculate next periodic vesting event
    let nextEventDate;
    let periodsCompleted;
    const monthsElapsed = currentVesting.monthsElapsed;

    switch (vestingFrequency) {
      case 'monthly':
        periodsCompleted = Math.floor(monthsElapsed);
        nextEventDate = new Date(startDate);
        nextEventDate.setMonth(nextEventDate.getMonth() + periodsCompleted + 1);
        break;

      case 'quarterly':
        periodsCompleted = Math.floor(monthsElapsed / 3);
        nextEventDate = new Date(startDate);
        nextEventDate.setMonth(nextEventDate.getMonth() + (periodsCompleted + 1) * 3);
        break;

      case 'annually':
        periodsCompleted = Math.floor(monthsElapsed / 12);
        nextEventDate = new Date(startDate);
        nextEventDate.setMonth(nextEventDate.getMonth() + (periodsCompleted + 1) * 12);
        break;

      case 'daily':
        nextEventDate = new Date(calcFromDate);
        nextEventDate.setDate(nextEventDate.getDate() + 1);
        break;

      default:
        periodsCompleted = Math.floor(monthsElapsed);
        nextEventDate = new Date(startDate);
        nextEventDate.setMonth(nextEventDate.getMonth() + periodsCompleted + 1);
    }

    // Calculate shares for next event
    const nextVesting = this.calculateVestedShares(schedule, nextEventDate);
    const sharesToVest = nextVesting.vestedShares - currentVesting.vestedShares;

    // If next event is past vesting end, return null
    const vestingEndDate = new Date(startDate);
    vestingEndDate.setMonth(vestingEndDate.getMonth() + vestingPeriodMonths);
    if (nextEventDate > vestingEndDate) {
      return null;
    }

    return {
      eventDate: nextEventDate,
      eventType: 'periodic',
      sharesToVest,
      cumulativeVested: nextVesting.vestedShares
    };
  }

  /**
   * Generate complete vesting timeline
   * @param {Object} schedule - Vesting schedule object
   * @returns {Array} Array of vesting events
   */
  static generateVestingTimeline(rawSchedule) {
    // Issue #2069: DEFECT 1 lives below, in the `for` loop header. With string
    // fields the loop variable was a string, `month <= vestingPeriodMonths`
    // was a LEXICOGRAPHIC comparison ("121" <= "48" is true), and `month +=`
    // concatenated — so the loop never terminated and never OOMed. Both
    // /timeline and /visualization hung a worker core indefinitely.
    const schedule = withNumericPeriods(rawSchedule);
    const {
      totalShares,
      vestingStartDate,
      cliffPeriodMonths,
      vestingPeriodMonths,
      vestingFrequency = 'monthly'
    } = schedule;

    const startDate = new Date(vestingStartDate);
    const timeline = [];

    // Add cliff event
    if (cliffPeriodMonths > 0) {
      const cliffDate = new Date(startDate);
      cliffDate.setMonth(cliffDate.getMonth() + cliffPeriodMonths);
      const cliffShares = Math.floor((cliffPeriodMonths / vestingPeriodMonths) * totalShares);

      timeline.push({
        eventDate: cliffDate,
        eventType: 'cliff',
        sharesToVest: cliffShares,
        cumulativeVested: cliffShares,
        vestingPercentage: (cliffShares / totalShares) * 100
      });
    }

    // Calculate period details based on frequency
    let periodMonths;
    switch (vestingFrequency) {
      case 'quarterly':
        periodMonths = 3;
        break;
      case 'annually':
        periodMonths = 12;
        break;
      case 'daily':
        periodMonths = 1 / 30; // Approximate daily as fraction of month
        break;
      case 'monthly':
      default:
        periodMonths = 1;
    }

    // Generate periodic events after cliff
    const startMonth = cliffPeriodMonths > 0 ? cliffPeriodMonths + periodMonths : periodMonths;
    const sharesPerPeriod = Math.floor((periodMonths / vestingPeriodMonths) * totalShares);

    for (let month = startMonth; month <= vestingPeriodMonths; month += periodMonths) {
      const eventDate = new Date(startDate);
      eventDate.setMonth(eventDate.getMonth() + month);

      const vestingAtDate = this.calculateVestedShares(schedule, eventDate);

      timeline.push({
        eventDate,
        eventType: 'periodic',
        sharesToVest: sharesPerPeriod,
        cumulativeVested: vestingAtDate.vestedShares,
        vestingPercentage: vestingAtDate.vestingPercentage
      });
    }

    // Ensure final event shows 100% vested
    if (timeline.length > 0 && timeline[timeline.length - 1].cumulativeVested < totalShares) {
      timeline[timeline.length - 1].cumulativeVested = totalShares;
      timeline[timeline.length - 1].vestingPercentage = 100;
    }

    return timeline;
  }

  /**
   * Get visualization-friendly data for charts
   * @param {Object} schedule - Vesting schedule object
   * @returns {Object} Visualization data
   */
  static getVisualizationData(rawSchedule) {
    // Issue #2069: this method hung too, because generateVestingTimeline is
    // its first statement. Normalising here as well rather than relying on
    // that call doing it: the destructuring below reads the same three fields
    // directly, so a future reordering must not reintroduce raw reads.
    const schedule = withNumericPeriods(rawSchedule);
    const timeline = this.generateVestingTimeline(schedule);
    const { totalShares, vestingStartDate, cliffPeriodMonths, vestingPeriodMonths } = schedule;

    const labels = [];
    const vestedData = [];
    const unvestedData = [];
    const milestones = [];

    // Add start point
    const startDate = new Date(vestingStartDate);
    labels.push(this._formatDateLabel(startDate));
    vestedData.push(0);
    unvestedData.push(totalShares);

    // Add milestone for cliff
    if (cliffPeriodMonths > 0) {
      const cliffDate = new Date(startDate);
      cliffDate.setMonth(cliffDate.getMonth() + cliffPeriodMonths);
      milestones.push({
        type: 'cliff',
        date: cliffDate.toISOString(),
        label: 'Cliff',
        shares: Math.floor((cliffPeriodMonths / vestingPeriodMonths) * totalShares)
      });
    }

    // Add timeline events
    for (const event of timeline) {
      labels.push(this._formatDateLabel(event.eventDate));
      vestedData.push(event.cumulativeVested);
      unvestedData.push(totalShares - event.cumulativeVested);
    }

    // Add milestone for full vest
    const vestingEndDate = new Date(startDate);
    vestingEndDate.setMonth(vestingEndDate.getMonth() + vestingPeriodMonths);
    milestones.push({
      type: 'full_vest',
      date: vestingEndDate.toISOString(),
      label: 'Fully Vested',
      shares: totalShares
    });

    return {
      labels,
      vestedData,
      unvestedData,
      milestones,
      summary: {
        totalShares,
        vestingStartDate: startDate.toISOString(),
        vestingEndDate: vestingEndDate.toISOString(),
        cliffPeriodMonths,
        vestingPeriodMonths
      }
    };
  }

  /**
   * Get the next N upcoming vesting events from a given date
   * @param {Object} schedule - Vesting schedule object
   * @param {Date} fromDate - Date to calculate events from
   * @param {number} count - Number of events to return (default: 10)
   * @returns {Array} Array of upcoming vesting events
   */
  static getUpcomingVestingEvents(rawSchedule, fromDate = new Date(), count = 10) {
    // Issue #2069: normalised once here rather than letting each loop
    // iteration re-coerce inside getNextVestingEvent. The `count` bound meant
    // this method could not hang the way generateVestingTimeline did, but it
    // returned events dated decades out, since every one came from the
    // defective cliff calculation.
    const schedule = withNumericPeriods(rawSchedule);
    const events = [];
    let currentDate = new Date(fromDate);

    // Get the first event
    let nextEvent = this.getNextVestingEvent(schedule, currentDate);

    while (nextEvent && events.length < count) {
      events.push(nextEvent);
      // Move to the day after the event to find the next one
      currentDate = new Date(nextEvent.eventDate);
      currentDate.setDate(currentDate.getDate() + 1);
      nextEvent = this.getNextVestingEvent(schedule, currentDate);
    }

    return events;
  }

  /**
   * Process a vesting event and calculate updated share counts
   * @param {Object} schedule - Vesting schedule object
   * @param {Date} eventDate - Date of the vesting event
   * @returns {Object} Processed event result
   */
  static processVestingEvent(schedule, eventDate = new Date()) {
    // Issue #2069 deliberately leaves this method to #2054, which fixes it in
    // this same file and found more here than I had — see below. My own change
    // is upstream of it anyway: `calculateVestedShares` now normalises, so
    // `vestingResult` arrives with numeric fields either way.
    //
    // Issue #2054: `schedule.vestedShares || 0` does NOT normalise a stored
    // ZeroDB string. ZeroDB returns declared-numeric fields as strings (#1220,
    // measured live), and the string `"0"` is TRUTHY — so `|| 0` passes it
    // through unchanged and the strict `=== 0` test below is then false for a
    // schedule that has genuinely vested nothing. The result is a CLIFF event
    // misclassified as `periodic`: the single most significant event in a
    // vesting schedule, silently relabelled.
    //
    // `|| 0` looks like it covers this and does cover `undefined`/`null`; what
    // it cannot do is change the TYPE of a value that is present. That is the
    // gap, and it is near-invisible in review because the guard sits right
    // beside the comparison it fails to protect. The `Number()` has to happen
    // before the `||`, not instead of it.
    //
    // Bounded with `|| 0` rather than refused, unlike the write-side
    // counterpart in `models/VestingSchedule.js`: this is a read-side
    // PROJECTION of what an event would be, not a ledger write, so degrading
    // is better than throwing. The model refuses for the reason recorded there.
    const previousVestedShares = Number(schedule.vestedShares) || 0;
    const vestingResult = this.calculateVestedShares(schedule, eventDate);

    const newVestedShares = vestingResult.vestedShares;
    const sharesVestedInEvent = newVestedShares - previousVestedShares;

    // Determine event type
    let eventType = 'periodic';
    if (!vestingResult.cliffReached) {
      eventType = 'none'; // Before cliff
    } else if (previousVestedShares === 0 && newVestedShares > 0) {
      eventType = 'cliff';
    }

    // #2054: `totalShares` coerced for CLARITY, not to fix a bug — stated
    // plainly because the tempting claim here is false and I checked it.
    //
    // The lexicographic hazard needs BOTH operands to be strings: `>=` with
    // one numeric operand coerces the other numerically. `newVestedShares`
    // comes from `calculateVestedShares`, which always returns a computed
    // number, so `newVestedShares >= schedule.totalShares` was evaluating
    // numerically all along. Measured: with a stored total of '1000000' and
    // 270833 vested, the old expression gives false, which is correct; with an
    // unreadable total it gives false too, because `NaN >= 'garbage'` is
    // false.
    //
    // So unlike the model's `isFullyVested` — where both sides come straight
    // off the row and the comparison genuinely inverted — this site was sound.
    // It is coerced anyway so the two reads of `totalShares` cannot disagree
    // about type, and so a future edit that compares it against another
    // row-sourced field does not silently acquire the bug. The `>= 0` guard
    // below is likewise belt-and-braces rather than a fix.
    const totalShares = Number(schedule.totalShares) || 0;

    return {
      scheduleId: schedule.scheduleId,
      eventDate,
      eventType,
      previousVestedShares,
      newVestedShares,
      sharesVestedInEvent,
      unvestedShares: totalShares - newVestedShares,
      vestingPercentage: vestingResult.vestingPercentage,
      // The `totalShares > 0` term is REQUIRED BY the coercion above, not by
      // the original code — which is the #1973 shape in miniature and worth
      // naming. Before, an unreadable total left `newVestedShares >= 'garbage'`
      // as false, so a corrupt schedule read as incomplete. After `|| 0` it
      // would become `anything >= 0`, i.e. TRUE, reporting every corrupt
      // schedule as fully vested. The guard exists so that tidying the type
      // does not introduce the fail-open the tidy-up would otherwise create.
      isComplete: totalShares > 0 && newVestedShares >= totalShares
    };
  }

  /**
   * Handle acceleration triggers for a vesting schedule
   * @param {Object} schedule - Vesting schedule object
   * @param {Object} triggerData - Acceleration trigger data
   * @returns {Object} Acceleration result
   */
  static handleAcceleration(rawSchedule, triggerData) {
    // Issue #2069: consistency, not a fix. Every use of `totalShares` in this
    // method is `-` or `* `, which coerce, so the arithmetic was already
    // correct on string rows. Normalised so the class holds one invariant
    // throughout rather than requiring a reader to re-derive safety per method.
    const schedule = withNumericPeriods(rawSchedule);
    const { triggerType, event, effectiveDate, changeOfControlDate, terminationDate, terminationType } = triggerData;
    const { accelerationTerms, totalShares } = schedule;
    const vestedShares = numericField(schedule.vestedShares, 0);

    // Check if acceleration terms exist
    if (!accelerationTerms) {
      return {
        accelerated: false,
        reason: 'No acceleration terms defined',
        scheduleId: schedule.scheduleId
      };
    }

    const currentVesting = this.calculateVestedShares(schedule, effectiveDate);
    const currentVestedShares = currentVesting.vestedShares;
    const unvestedShares = totalShares - currentVestedShares;

    // Handle single trigger acceleration
    if (triggerType === 'single_trigger') {
      if (!accelerationTerms.singleTrigger?.enabled) {
        return {
          accelerated: false,
          reason: 'Single trigger acceleration not enabled',
          scheduleId: schedule.scheduleId
        };
      }

      const allowedEvents = accelerationTerms.singleTrigger.events || ['change_of_control', 'ipo', 'merger', 'acquisition'];
      if (!allowedEvents.includes(event)) {
        return {
          accelerated: false,
          reason: `Event '${event}' not eligible for single trigger acceleration`,
          scheduleId: schedule.scheduleId
        };
      }

      const accelerationPercentage = accelerationTerms.singleTrigger.accelerationPercentage || 100;
      const acceleratedShares = Math.floor((accelerationPercentage / 100) * unvestedShares);
      const newTotalVested = currentVestedShares + acceleratedShares;

      return {
        accelerated: true,
        accelerationType: 'single_trigger',
        event,
        effectiveDate,
        previousVestedShares: currentVestedShares,
        acceleratedShares,
        newTotalVested,
        remainingUnvested: totalShares - newTotalVested,
        accelerationPercentage,
        scheduleId: schedule.scheduleId
      };
    }

    // Handle double trigger acceleration
    if (triggerType === 'double_trigger') {
      if (!accelerationTerms.doubleTrigger?.enabled) {
        return {
          accelerated: false,
          reason: 'Double trigger acceleration not enabled',
          scheduleId: schedule.scheduleId
        };
      }

      // Verify both conditions are met
      if (!changeOfControlDate || !terminationDate || !terminationType) {
        return {
          accelerated: false,
          reason: 'Double trigger requires change of control date, termination date, and termination type',
          scheduleId: schedule.scheduleId
        };
      }

      // Check if termination type qualifies
      const qualifyingTerminations = accelerationTerms.doubleTrigger.terminationTypes || [
        'involuntary_without_cause',
        'constructive_termination',
        'good_reason'
      ];
      if (!qualifyingTerminations.includes(terminationType)) {
        return {
          accelerated: false,
          reason: `Termination type '${terminationType}' does not qualify for double trigger acceleration`,
          scheduleId: schedule.scheduleId
        };
      }

      // Check if termination is within the window period
      const windowMonths = accelerationTerms.doubleTrigger.windowPeriodMonths || 12;
      const cocDate = new Date(changeOfControlDate);
      const termDate = new Date(terminationDate);
      const monthsDiff = this._calculateMonthsElapsed(cocDate, termDate);

      if (monthsDiff > windowMonths) {
        return {
          accelerated: false,
          reason: `Termination occurred ${monthsDiff} months after change of control, outside ${windowMonths} month window`,
          scheduleId: schedule.scheduleId
        };
      }

      const accelerationPercentage = accelerationTerms.doubleTrigger.accelerationPercentage || 100;
      const acceleratedShares = Math.floor((accelerationPercentage / 100) * unvestedShares);
      const newTotalVested = currentVestedShares + acceleratedShares;

      return {
        accelerated: true,
        accelerationType: 'double_trigger',
        event,
        changeOfControlDate,
        terminationDate,
        terminationType,
        effectiveDate,
        previousVestedShares: currentVestedShares,
        acceleratedShares,
        newTotalVested,
        remainingUnvested: totalShares - newTotalVested,
        accelerationPercentage,
        scheduleId: schedule.scheduleId
      };
    }

    return {
      accelerated: false,
      reason: `Unknown trigger type: ${triggerType}`,
      scheduleId: schedule.scheduleId
    };
  }

  // Private helper methods

  /**
   * Calculate months elapsed between two dates
   * @private
   */
  static _calculateMonthsElapsed(startDate, endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);

    let months = (end.getFullYear() - start.getFullYear()) * 12;
    months += end.getMonth() - start.getMonth();

    // Adjust for partial months
    if (end.getDate() >= start.getDate()) {
      // Include partial month
    } else {
      months -= 1;
    }

    return Math.max(0, months);
  }

  /**
   * Calculate days elapsed between two dates
   * @private
   */
  static _calculateDaysElapsed(startDate, endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);
    const diffTime = Math.abs(end - start);
    return Math.floor(diffTime / (1000 * 60 * 60 * 24));
  }

  /**
   * Format date for visualization label
   * @private
   */
  static _formatDateLabel(date) {
    const d = new Date(date);
    const month = d.toLocaleString('default', { month: 'short' });
    const year = d.getFullYear();
    return `${month} ${year}`;
  }
}

module.exports = VestingCalculatorService;
