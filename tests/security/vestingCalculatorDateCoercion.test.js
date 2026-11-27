/**
 * Issue #2069 — vesting Date arithmetic must run on NUMBERS.
 *
 * THREE DEFECTS, one cause: `services/vestingCalculatorService.js` reads
 * `cliffPeriodMonths`, `vestingPeriodMonths` and `totalShares` straight off a
 * `VestingSchedule` row, and ZeroDB returns numeric fields as STRINGS (#1220,
 * measured against live production rows). Those strings then meet `+`.
 *
 *   1. `generateVestingTimeline` NEVER TERMINATES.
 *      `startMonth = cliffPeriodMonths + periodMonths` -> `"12" + 1` = `"121"`,
 *      so the loop variable is a string. `month <= vestingPeriodMonths` is then
 *      a STRING comparison, and `"121" <= "48"` is true lexicographically.
 *      `month += periodMonths` concatenates, so `month` only ever grows a
 *      digit — `"121"`, `"1211"`, `"12111"` — and stays below `"48"` forever.
 *      Measured: `timeout 30 node -e '...'` exits 124 with no output. It does
 *      not OOM; the pushed objects are small and the growing string is the only
 *      allocation, so there is no heap wall to stop it. Instrumented, it does
 *      not reach 200,000 iterations in 20 seconds, because the concatenation
 *      and comparison degrade quadratically in the string length.
 *
 *   2. The CLIFF DATE lands decades late.
 *      `cliffDate.setMonth(cliffDate.getMonth() + cliffPeriodMonths)`:
 *      `getMonth()` is a number, so `number + string` concatenates, and
 *      `setMonth` then ACCEPTS the numeric string rather than rejecting it.
 *        start 2026-01-01  getMonth()=0  0 + "12" = "012" -> month 12  -> 2117-10
 *        start 2026-06-15  getMonth()=5  5 + "12" = "512" -> month 512 -> 2068-09
 *      January is the mild case; every other start month throws the cliff
 *      decades out. No throw, no NaN — just a confident wrong date.
 *
 *   3. `unvestedShares` is a STRING on some branches and a number on others.
 *      `calculateVestedShares` returns the raw `totalShares` in its two
 *      early-return branches but a computed number after the cliff, and
 *      `controllers/vestingScheduleController.js` spreads the result straight
 *      into the JSON response. `services/terminationService.js:242` already
 *      works around this with `numericField(vestingResult.unvestedShares, 0)`
 *      — a consumer-side patch for exactly this, the #1973 shape.
 *
 * WHY NO DETECTOR SAW THIS. `numericAccumulationLedger` is green and lists no
 * entry for this file, correctly by its own grammar: the file has no `+=` and
 * no `reduce((sum, …) => sum + …)`. Its sites are `Date` mutator ARGUMENTS and
 * a `for`-loop header. `undeclaredFieldReadLedger` does not fire either — the
 * fields ARE declared (`models/VestingSchedule.js:52,57,58`, all
 * `type: 'number'`), they are simply not coerced on read. The schema saying
 * "number" is what makes this pass review.
 *
 * NEW SUB-FAMILY: `setMonth/setDate/setFullYear(getX() + storedField)`. The
 * setter accepting the numeric string is what makes it silent.
 *
 * WHY EVERY TEST BELOW IS A PAIRED POSITIVE CONTROL. The string case does not
 * throw and does not look wrong in isolation — a 2068 cliff is a valid Date and
 * an empty forecast is a valid array. The only assertion that catches it is
 * "numeric row and string row must agree", which pins the cause to the field
 * TYPE alone and cannot pass against the defect.
 *
 * READ THIS BEFORE EDITING THE TERMINATION TESTS. A jest `timeout` argument
 * CANNOT catch defect 1, and I verified that the hard way rather than assuming
 * it: the first version of this file called the service directly with
 * `}, 5000)`, and the run produced an EMPTY output file and had to be killed
 * at 300s. Jest's timeout is implemented with a timer, and a synchronous loop
 * never yields to the event loop, so the timer never fires. A regression would
 * therefore hang CI indefinitely rather than fail — the worst possible
 * outcome, and precisely what the naive test invites.
 *
 * So termination is asserted in a CHILD PROCESS under a wall-clock limit
 * (`execFileSync` + `timeout`), which the OS can actually enforce. The child
 * exiting non-zero is the failure signal. This is more machinery than a test
 * normally deserves; it is here because the alternative is an unkillable
 * suite, and because "the assertion cannot be enforced by the mechanism it is
 * written in" is exactly the false-clean shape #1815/#1825/#1826 record.
 *
 * NON-VACUITY: reverting the coercions in vestingCalculatorService turns these
 * red (termination by child-process timeout, the rest by value), verified
 * per-mutant.
 */

const path = require('path');
const { execFileSync } = require('child_process');

const VestingCalculatorService = require('../../services/vestingCalculatorService');

const SERVICE_PATH = path.resolve(__dirname, '../../services/vestingCalculatorService.js');

/**
 * Run one call to the service in a fresh child process under a hard wall-clock
 * limit, and return whatever it printed. Throws if the child does not exit on
 * its own, which is the only reliable way to assert "this terminates".
 *
 * `timeout` is used rather than execFileSync's own `timeout` option because
 * that option delivers a signal the child can be slow to honour while it is
 * inside a tight synchronous loop; the OS-level kill is unconditional.
 */
function runInChild(expression, limitSeconds = 10) {
  const script = `
    const S = require(${JSON.stringify(SERVICE_PATH)});
    const result = (${expression});
    process.stdout.write(JSON.stringify(result));
  `;
  return execFileSync('timeout', [String(limitSeconds), process.execPath, '-e', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

const STRING_ROW = JSON.stringify({
  scheduleId: 'VS-2069',
  stakeholderId: 'SH-1',
  totalShares: '48000',
  vestingStartDate: '2026-06-15',
  cliffPeriodMonths: '12',
  vestingPeriodMonths: '48',
  vestingFrequency: 'monthly',
});

/**
 * One 48,000-share schedule, 12-month cliff, 48-month term, starting
 * 2026-06-15. `fmt` lets the same schedule be expressed as numbers (what a
 * test fixture supplies) or as the strings a real ZeroDB row carries.
 *
 * The start date is deliberately NOT in January. `getMonth()` is 0 in January,
 * and `0 + "12"` is `"012"`, which `setMonth` reads as 12 — a merely wrong
 * date. June gives `getMonth()` 5, so `5 + "12"` is `"512"`, i.e. month 512.
 * A January-only fixture would understate the defect by ~50 years.
 */
const schedule = (fmt = Number) => ({
  scheduleId: 'VS-2069',
  stakeholderId: 'SH-1',
  totalShares: fmt(48000),
  vestingStartDate: '2026-06-15',
  cliffPeriodMonths: fmt(12),
  vestingPeriodMonths: fmt(48),
  vestingFrequency: 'monthly',
});

const asString = (n) => String(n);

describe('Issue #2069: vestingCalculatorService Date arithmetic on ZeroDB strings', () => {
  describe('defect 1 — generateVestingTimeline must terminate', () => {
    /**
     * Asserted out-of-process. See the file header: a jest timeout cannot
     * catch this, because the loop never yields.
     */
    it('terminates on a string-field row', () => {
      const out = runInChild(`S.generateVestingTimeline(${STRING_ROW}).length`);
      expect(Number(out)).toBeGreaterThan(0);
    }, 20000);

    it('getVisualizationData terminates too — it calls the same loop', () => {
      const out = runInChild(`typeof S.getVisualizationData(${STRING_ROW})`);
      expect(JSON.parse(out)).toBe('object');
    }, 20000);

    it('terminates for every declared vesting frequency', () => {
      for (const vestingFrequency of ['monthly', 'quarterly', 'annually']) {
        const row = JSON.stringify({ ...JSON.parse(STRING_ROW), vestingFrequency });
        const out = runInChild(`S.generateVestingTimeline(${row}).length`);
        expect(Number(out)).toBeGreaterThan(0);
      }
    }, 60000);

    /**
     * Everything below runs IN-PROCESS and is therefore only safe once
     * termination is established above. Jest runs tests within a describe in
     * declaration order, so the child-process guards execute first.
     */
    it('produces the same timeline for a numeric row and a string row', () => {
      const fromNumbers = VestingCalculatorService.generateVestingTimeline(schedule(Number));
      const fromStrings = VestingCalculatorService.generateVestingTimeline(schedule(asString));

      expect(fromStrings.length).toBe(fromNumbers.length);
      expect(fromStrings.map((e) => e.eventDate.toISOString()))
        .toEqual(fromNumbers.map((e) => e.eventDate.toISOString()));
    });

    /**
     * A 12-month cliff on a 48-month monthly schedule yields the cliff event
     * plus one event per month from month 13 to month 48 — 37 events. Pinned
     * as an exact figure rather than `length > 0`, because an unterminated
     * loop that someone "fixes" by bounding it at the wrong place would still
     * satisfy a non-empty assertion.
     */
    it('yields the cliff event plus one per remaining month (37 total)', () => {
      const timeline = VestingCalculatorService.generateVestingTimeline(schedule(asString));
      expect(timeline).toHaveLength(37);
      expect(timeline[0].eventType).toBe('cliff');
      expect(timeline[1].eventType).toBe('periodic');
    });
  });

  describe('defect 2 — the cliff date must not land decades late', () => {
    /**
     * A 12-month cliff on a 2026-06-15 start vests 2027-06-15. The defect
     * reports 2068-09-15.
     */
    it('getNextVestingEvent reports the cliff one year out, not 42', () => {
      const event = VestingCalculatorService.getNextVestingEvent(
        schedule(asString), new Date('2026-09-01'),
      );

      expect(event.eventType).toBe('cliff');
      expect(event.eventDate.toISOString()).toBe('2027-06-15T00:00:00.000Z');
    });

    it('agrees with the numeric row', () => {
      const asOf = new Date('2026-09-01');
      const fromNumbers = VestingCalculatorService.getNextVestingEvent(schedule(Number), asOf);
      const fromStrings = VestingCalculatorService.getNextVestingEvent(schedule(asString), asOf);

      expect(fromStrings.eventDate.toISOString()).toBe(fromNumbers.eventDate.toISOString());
      expect(fromStrings.sharesToVest).toBe(fromNumbers.sharesToVest);
    });

    /**
     * The January case is the one a human would spot-check, and it is the one
     * that looks least wrong — `0 + "12"` is `"012"`, which setMonth reads as
     * 12, so the date is off by a century rather than by 42 years but via a
     * DIFFERENT arithmetic path. Pinned separately so a fix that only handles
     * the non-zero-month case cannot pass.
     */
    it('is correct for a January start, where getMonth() is 0', () => {
      const jan = { ...schedule(asString), vestingStartDate: '2026-01-01' };
      const event = VestingCalculatorService.getNextVestingEvent(jan, new Date('2026-03-01'));

      expect(event.eventDate.toISOString()).toBe('2027-01-01T00:00:00.000Z');
    });

    /**
     * Every start month, because the magnitude of the error depends on
     * getMonth() and a fix verified only in June would leave eleven others
     * unproven.
     */
    it('is correct for every start month', () => {
      for (let m = 1; m <= 12; m += 1) {
        const mm = String(m).padStart(2, '0');
        const rows = { ...schedule(asString), vestingStartDate: `2026-${mm}-15` };
        const event = VestingCalculatorService.getNextVestingEvent(rows, new Date(`2026-${mm}-20`));

        expect(event.eventType).toBe('cliff');
        expect(event.eventDate.getUTCFullYear()).toBe(2027);
        expect(event.eventDate.getUTCMonth()).toBe(m - 1);
      }
    });
  });

  /**
   * Added in response to a SURVIVING MUTANT, and worth recording how it was
   * found rather than quietly adding the test.
   *
   * Mutation-testing each coerced field separately, `cliffPeriodMonths` killed
   * 6 tests and `totalShares` killed 3 — but reverting `vestingPeriodMonths`
   * alone left all 13 GREEN. That coercion was therefore unverified, and my
   * first instinct (that it was merely defensive) was WRONG: once
   * `cliffPeriodMonths` is numeric the loop bound becomes a number-vs-string
   * comparison, which coerces, so the two defects I had tested genuinely did
   * mask it.
   *
   * Running it down found a third independent `setMonth` site —
   * `vestingEndDate.setMonth(getMonth() + vestingPeriodMonths)` at :356 and
   * :498 — and `getVisualizationData` reported
   * `vestingEndDate: "2071-09-15"` for a 48-month term starting 2026-06-15.
   * 41 years late, on the endpoint that draws the employee's vesting chart.
   *
   * So the mutant was not noise about a redundant coercion; it was pointing at
   * an untested defect. Pinned here so the field cannot be un-coerced silently.
   */
  describe('defect 2b — vestingEndDate must not land decades late either', () => {
    /**
     * `summary.vestingEndDate` is already an ISO STRING, not a Date — the
     * service formats it before returning. Asserted as a string rather than
     * calling `.toISOString()` on it, which is what my first draft did and
     * what failed on the FIXED tree, for the right reason.
     */
    it('getVisualizationData reports the term end at 48 months, not 41 years out', () => {
      const visual = VestingCalculatorService.getVisualizationData(schedule(asString));

      expect(visual.summary.vestingEndDate).toBe('2030-06-15T00:00:00.000Z');
    });

    it('agrees with the numeric row', () => {
      const fromNumbers = VestingCalculatorService.getVisualizationData(schedule(Number));
      const fromStrings = VestingCalculatorService.getVisualizationData(schedule(asString));

      expect(fromStrings.summary.vestingEndDate)
        .toBe(fromNumbers.summary.vestingEndDate);
      expect(fromStrings.summary.vestingPeriodMonths)
        .toBe(fromNumbers.summary.vestingPeriodMonths);
    });

    /**
     * The summary echoes the period fields back to the caller, so they must be
     * numbers there too — the same type-inconsistency as defect 3, in the
     * visualization payload.
     */
    it('echoes the period fields back as numbers', () => {
      const { summary } = VestingCalculatorService.getVisualizationData(schedule(asString));

      expect(typeof summary.vestingPeriodMonths).toBe('number');
      expect(typeof summary.cliffPeriodMonths).toBe('number');
      expect(typeof summary.totalShares).toBe('number');
    });
  });

  describe('defect 3 — unvestedShares must be a number on every branch', () => {
    it('is a number before the cliff', () => {
      const result = VestingCalculatorService.calculateVestedShares(
        schedule(asString), new Date('2026-09-01'),
      );

      expect(result.cliffReached).toBe(false);
      expect(typeof result.unvestedShares).toBe('number');
      expect(result.unvestedShares).toBe(48000);
    });

    it('is a number before the vesting start date', () => {
      const result = VestingCalculatorService.calculateVestedShares(
        schedule(asString), new Date('2026-01-01'),
      );

      expect(typeof result.unvestedShares).toBe('number');
      expect(result.unvestedShares).toBe(48000);
    });

    it('is a number after the cliff', () => {
      const result = VestingCalculatorService.calculateVestedShares(
        schedule(asString), new Date('2028-06-15'),
      );

      expect(result.cliffReached).toBe(true);
      expect(typeof result.unvestedShares).toBe('number');
    });

    /**
     * vestedShares + unvestedShares must equal totalShares. On the defect this
     * holds numerically after the cliff but the pre-cliff branch returns a
     * string, so a consumer summing the two concatenates — which is exactly
     * what jobs/vestingCronJob.js:120 persists.
     */
    it('vested + unvested sums to totalShares, not concatenates', () => {
      for (const asOf of ['2026-09-01', '2027-06-15', '2028-06-15', '2030-06-15']) {
        const r = VestingCalculatorService.calculateVestedShares(
          schedule(asString), new Date(asOf),
        );
        expect(r.vestedShares + r.unvestedShares).toBe(48000);
      }
    });
  });
});
