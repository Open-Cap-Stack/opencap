'use strict';

/**
 * Issue #1698 — the 83(b) reminder job must RECORD the reminder it just sent.
 *
 * THE BUG
 *
 * `checkAndSendReminders` sends the deadline email, then writes the updated
 * `remindersSent` array with a filter whose KEY is hard-coded `_id`, while the
 * VALUE came from a resolver that falls through to `row_id`:
 *
 *   const grantId = grant._id || grant.row_id || grant.id;   // -> row_id
 *   await databaseAdapter.update('EquityGrant', { _id: grantId }, {...});
 *
 * On an adapter-created row there is no `_id` column, so the filter selects
 * nothing. The email went out; the record of it did not. `remindersSent` is the
 * job's ONLY idempotency key, and the suppression check
 * (`!remindersSent.includes(threshold)`) reads a field that is never written —
 * so the same 83(b) deadline reminder re-sends to the same employee on every
 * run, forever, while the function reports a success count.
 *
 * WHY THE EXISTING SUITE PASSES AGAINST IT
 *
 * `tests/unit/services/eightythreeBService.test.js` did both halves of the trap
 * documented on #1650/#1666:
 *
 *   1. fixtures were `{ _id: 'grant-1' }` — a row shape `databaseAdapter.create`
 *      CANNOT produce in production (zerodbService's local fallback invents an
 *      `_id`; the remote branch stores row_data verbatim, and the fallback is
 *      gated out of production), and
 *   2. the assertion hard-coded the broken call:
 *        expect(update).toHaveBeenCalledWith('EquityGrant', { _id: 'grant-1' }, …)
 *      i.e. it pinned the defect as the expected behaviour.
 *
 * WHY THIS FILE USES A MATCHING ADAPTER RATHER THAN A BARE jest.fn()
 *
 * A bare `jest.fn()` resolves happily on a filter that matches ZERO rows, so a
 * structural `toHaveBeenCalledWith` assertion is green whether the write landed
 * or not. The re-send is the actual bug, so the mock below keeps a real row
 * store and applies the filter to it — a zero-match write reports
 * `modified_count: 0` and mutates nothing, exactly as ZeroDB would. That makes
 * the SECOND run observable, which is what a reader cares about.
 *
 * It also means these tests fail for the right reason: not "the call shape
 * changed" but "the employee got the same tax-deadline email twice".
 *
 * NOT CAUGHT BY #1661's RATCHET, deliberately noted: that guard
 * (tests/security/adapterIdKeyGuard.test.js) matches only
 * findByIdAndUpdate/findByIdAndDelete/findById called with a LITERAL
 * `<expr>._id` argument. Here the id travels through a variable AND the writer
 * is bare `update()` — two of the three blind spots that guard documents about
 * itself, hit at once. `update()` has none of `findByIdAndUpdate`'s three-stage
 * `_id` -> `row_id` -> business-id fallback; it passes the query through
 * verbatim.
 */

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../../services/emailService', () => ({
  send83bDeadlineReminder: jest.fn().mockResolvedValue(undefined),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const emailService = require('../../../services/emailService');
const eightythreeBService = require('../../../services/eightythreeBService');

/**
 * A row as `databaseAdapter.create`/`findOne` actually hands it back in
 * PRODUCTION: `{ ...row_data, row_id }`, with NO `_id`. Expressed as a helper
 * so a future author cannot quietly reintroduce an `_id` fixture and re-pin the
 * bug (the #1666 remedy).
 */
const adapterRow = (fields) => ({ ...fields, row_id: fields.row_id || 'row-generated' });

/** A row as a MODEL creates it (ZeroDBModel.create DOES set an `_id`). */
const modelRow = (fields) => ({ ...fields, _id: fields._id || 'model-generated' });

/**
 * Minimal stand-in for ZeroDB's update semantics: apply the filter to a real
 * row store, mutate only what it selects, and report the count. This is the
 * whole point of the file — see the header.
 */
const installMatchingAdapter = (grants, stakeholders) => {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'EquityGrant') return grants;
    if (model === 'Stakeholder') return stakeholders;
    return [];
  });

  databaseAdapter.update.mockImplementation(async (model, filter, changes) => {
    if (model !== 'EquityGrant') return { modified_count: 0 };

    const keys = Object.keys(filter);
    const matched = grants.filter((row) => keys.every((k) => {
      // A key the row does not carry can never match. This is the production
      // behaviour the old bare jest.fn() hid: `{_id: 'row-1'}` against a row
      // with only `row_id` selects nothing.
      return Object.prototype.hasOwnProperty.call(row, k) && row[k] === filter[k];
    }));

    matched.forEach((row) => Object.assign(row, changes));
    return { modified_count: matched.length };
  });

  return grants;
};

/** A grant whose 83(b) deadline is `daysOut` days away. */
const grantDueIn = (daysOut, extra = {}) => {
  const grantDate = new Date();
  grantDate.setDate(grantDate.getDate() - (30 - daysOut));
  return {
    stakeholderId: 'sh-1',
    grantDate: grantDate.toISOString(),
    numberOfShares: 1000,
    companyName: 'TestCo',
    remindersSent: [],
    ...extra,
  };
};

describe('#1698 83(b) reminder job records the reminder it sent', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    emailService.send83bDeadlineReminder.mockResolvedValue(undefined);
  });

  describe('on an adapter-created row (production shape: row_id, no _id)', () => {
    it('writes remindersSent to a filter that actually selects the grant', async () => {
      const grants = installMatchingAdapter(
        [adapterRow(grantDueIn(13, { row_id: 'row-grant-1' }))],
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      const sent = await eightythreeBService.checkAndSendReminders();

      expect(sent).toBe(1);
      expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);

      // The property that matters, and the one the old suite could not see:
      // the write LANDED. Asserting the stored row, not the call shape.
      //
      // #1721 changed [25] to [25, 14]: at 13 days remaining the grant has
      // passed BOTH thresholds, and recording only the largest left 14 unsent
      // for the next run to fire on. See the termination case below, whose
      // comment identified this quirk and deliberately scoped it out.
      expect(grants[0].remindersSent).toEqual([25, 14]);
    });

    it('records the threshold it sent, so that threshold never fires twice', async () => {
      const grants = installMatchingAdapter(
        [adapterRow(grantDueIn(13, { row_id: 'row-grant-1' }))],
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      await eightythreeBService.checkAndSendReminders();

      // #1721: every threshold the deadline has already fallen inside is
      // recorded by the single send, not just the largest. At 13 days that is
      // 25 and 14; 7, 3 and 1 stay unsent so they can still fire later.
      expect(grants[0].remindersSent).toEqual([25, 14]);

      await eightythreeBService.checkAndSendReminders();

      // 25 is now suppressed. Pre-fix it was not recorded at all, so every run
      // re-sent threshold 25 to the same stakeholder indefinitely.
      expect(grants[0].remindersSent).not.toEqual([25, 25]);
      expect(grants[0].remindersSent.filter((t) => t === 25)).toHaveLength(1);
    });

    it('terminates: reminders stop after the schedule is exhausted, instead of re-sending forever', async () => {
      // This is the sharpest statement of what #1698 fixes. Pre-fix,
      // `remindersSent` never grew, so the job re-sent on EVERY run with no
      // upper bound. Post-fix the array accumulates and the send count is
      // capped by the schedule's own length.
      //
      // #1721 closed the quirk this comment identified and scoped out. The
      // original note read, correctly:
      //
      //     the cap is 5 (one per REMINDER_SCHEDULE entry), NOT 1. A grant
      //     sitting at 1 day remaining qualifies for all five thresholds and
      //     walks one per run before going quiet. That burst is a separate,
      //     pre-existing scheduling quirk [...] Pinning the bound here, and
      //     not pretending the quirk is fixed, is the honest assertion.
      //
      // That was the right call at the time and the right diagnosis. The burst
      // is now gone: all five thresholds a 1-day grant has passed are recorded
      // by the first send, so the cap is 1. Worth noting WHY the burst was not
      // merely cosmetic — the five emails were byte-identical, since
      // send83bDeadlineReminder renders the real daysRemaining rather than the
      // threshold (emailService.js:295-299). Five copies of one message, not
      // an escalation.
      const grants = installMatchingAdapter(
        [adapterRow(grantDueIn(1, { row_id: 'row-grant-1' }))],
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      for (let run = 0; run < 25; run++) {
        await eightythreeBService.checkAndSendReminders();
      }

      expect(emailService.send83bDeadlineReminder.mock.calls.length)
        .toBe(1); // #1721: one send, then silent — was 5, one per entry
      expect(grants[0].remindersSent).toEqual([25, 14, 7, 3, 1]);

      // And the last 20 runs sent nothing at all.
      const finalCount = await eightythreeBService.checkAndSendReminders();
      expect(finalCount).toBe(0);
    });

    it('never addresses the row by a key the row does not carry', async () => {
      installMatchingAdapter(
        [adapterRow(grantDueIn(13, { row_id: 'row-grant-1' }))],
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      await eightythreeBService.checkAndSendReminders();

      const filters = databaseAdapter.update.mock.calls
        .filter(([model]) => model === 'EquityGrant')
        .map(([, filter]) => filter);

      expect(filters).toHaveLength(1);
      // The specific defect: `{ _id: <a row_id value> }`.
      expect(filters[0]).not.toHaveProperty('_id');
      expect(filters[0]).toEqual({ row_id: 'row-grant-1' });
    });
  });

  describe('on a model-created row (legacy shape: _id)', () => {
    it('still addresses it by _id — the fix must not swap one hard-coded key for another', async () => {
      const grants = installMatchingAdapter(
        [modelRow(grantDueIn(13, { _id: 'model-grant-1' }))],
        [modelRow({ _id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      const sent = await eightythreeBService.checkAndSendReminders();

      expect(sent).toBe(1);
      // #1721: [25, 14] — 13 days remaining has passed both thresholds. The
      // KEY assertion below is what this case is actually about and is
      // unchanged.
      expect(grants[0].remindersSent).toEqual([25, 14]);

      const [, filter] = databaseAdapter.update.mock.calls
        .find(([model]) => model === 'EquityGrant');
      expect(filter).toEqual({ _id: 'model-grant-1' });
    });

    it('prefers _id when a row somehow carries both', async () => {
      const grants = installMatchingAdapter(
        [{ ...grantDueIn(13), _id: 'both-id', row_id: 'both-row' }],
        [{ _id: 'sh-1', row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' }]
      );

      await eightythreeBService.checkAndSendReminders();

      const [, filter] = databaseAdapter.update.mock.calls
        .find(([model]) => model === 'EquityGrant');
      // Whichever key is chosen it must MATCH; asserting the row changed proves
      // that independently of which one the implementation picked.
      expect(Object.keys(filter)).toHaveLength(1);
      expect(grants[0].remindersSent).toEqual([25, 14]); // #1721, as above
    });
  });

  describe('a grant with no addressable id', () => {
    it('never issues an unkeyed write, which would match every grant in the table', async () => {
      installMatchingAdapter(
        [{ ...grantDueIn(13) }], // no _id, no row_id, no id
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      await eightythreeBService.checkAndSendReminders();

      const grantWrites = databaseAdapter.update.mock.calls
        .filter(([model]) => model === 'EquityGrant');

      // #818 was a real data-loss incident caused by exactly this: an undefined
      // id reaching a ZeroDB filter, serialising away, and matching every row.
      expect(grantWrites).toHaveLength(0);
    });

    it('sends at most one email for that grant, rather than one per threshold', async () => {
      // The no-id path must `break` out of the threshold loop, not `continue`
      // into the next one. With 1 day remaining, EVERY threshold in
      // [25,14,7,3,1] qualifies, so a `continue` would send five emails.
      installMatchingAdapter(
        [{ ...grantDueIn(1) }],
        [adapterRow({ row_id: 'sh-1', email: 'alice@example.com', firstName: 'Alice' })]
      );

      await eightythreeBService.checkAndSendReminders();

      expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
    });
  });

  describe('anti-vacuity (#1635): the harness can actually observe a failure', () => {
    it('a filter keyed on a field the row lacks selects nothing and mutates nothing', async () => {
      // Proves the matching adapter is doing real work. If this assertion ever
      // passes with `modified_count: 1`, every test above is vacuous.
      const grants = installMatchingAdapter(
        [adapterRow({ row_id: 'row-x', remindersSent: [] })],
        []
      );

      const result = await databaseAdapter.update(
        'EquityGrant',
        { _id: 'row-x' },
        { remindersSent: [25] }
      );

      expect(result.modified_count).toBe(0);
      expect(grants[0].remindersSent).toEqual([]);
    });

    it('a correctly-keyed filter does mutate, so a pass is not a no-op', async () => {
      const grants = installMatchingAdapter(
        [adapterRow({ row_id: 'row-x', remindersSent: [] })],
        []
      );

      const result = await databaseAdapter.update(
        'EquityGrant',
        { row_id: 'row-x' },
        { remindersSent: [25] }
      );

      expect(result.modified_count).toBe(1);
      expect(grants[0].remindersSent).toEqual([25]);
    });
  });
});
