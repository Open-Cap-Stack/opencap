'use strict';

/**
 * Issue #1721 — the 83(b) reminder loop fired its thresholds one run at a time,
 * so the same reminder re-sent on every run.
 *
 * ## Scope: this is the SECOND of two defects, and the one still live
 *
 * #1698 (merged as c46e72ad) fixed the other half — a write whose filter key
 * was hard-coded `_id` while its value came from `row_id`, so the write matched
 * nothing and `remindersSent` never grew at all. That work is not duplicated
 * here; `tests/unit/services/eightythreeBReminderRowId.test.js` covers it.
 *
 * This suite covers what remained AFTER that fix, verified by running it
 * against main with #1698 already merged: 6 of these cases were still red.
 *
 * ## The defect
 *
 * `REMINDER_SCHEDULE` is ordered DESCENDING ([25, 14, 7, 3, 1]) and the loop
 * took the FIRST unsent match — so "first" was the furthest-out threshold, the
 * opposite of the "most relevant threshold per grant per run" the code's own
 * comment claimed. A grant at 5 days remaining satisfies 25, 14 AND 7 at once:
 *
 *     run 1: fires 25   run 2: fires 14   run 3: fires 7
 *
 * And those emails are IDENTICAL: `send83bDeadlineReminder` renders the real
 * `daysRemaining` (emailService.js:295-299), not the threshold, so all three
 * say "5 days remaining". Three copies of one message, not an escalation.
 *
 * #1698's own suite identified this quirk and deliberately scoped it out,
 * pinning the bound at 5 rather than claiming it fixed — the right call then,
 * and the reason this is a follow-up rather than a correction.
 *
 * ## Why this suite uses a REAL store rather than a jest.fn()
 *
 * This is the part that decides whether the test is worth anything.
 *
 * A `databaseAdapter.update` stubbed as a bare `jest.fn()` accepts any filter
 * and resolves. Under that stub the broken `{_id: <row_id>}` write and the
 * fixed `{row_id: …}` write are INDISTINGUISHABLE — both "succeed" — and a
 * suite built on it is green against the bug. That is the exact harness failure
 * #1650 documents for `transferApprovalService` (32/32 green against the
 * defect) and #1721 inherits the same shape.
 *
 * So `fakeStore` below applies filters for real, keyed the way ZeroDB is:
 * `row_id` is a top-level column, `_id` exists only if it is inside row_data.
 * A write with a non-matching filter therefore genuinely persists nothing, and
 * the dedup guard genuinely reads back `[]` on the next run.
 *
 * ## Why the assertions are about PERSISTENCE and RE-SENDS
 *
 * The function returns `sentCount`, which counts emails SENT. It reported
 * success throughout the defect — it was, if anything, the strongest-looking
 * evidence that the feature worked. So a `sentCount` or status assertion passes
 * against the bug and proves nothing.
 *
 * The only assertions that can tell the two states apart are:
 *   (a) `remindersSent` is actually stored on the row, and
 *   (b) a SECOND run does not send the same threshold again.
 *
 * (b) is the one that matches the user-visible harm, so it is asserted
 * directly rather than inferred from (a).
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');
jest.mock('../../services/emailService', () => ({
  send83bDeadlineReminder: jest.fn().mockResolvedValue({ sent: true }),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const emailService = require('../../services/emailService');
const { checkAndSendReminders, REMINDER_SCHEDULE } = require('../../services/eightythreeBService');

/**
 * A store that applies filters the way ZeroDB does.
 *
 * `row_id` is a real top-level column. `_id` is NOT — it exists only when some
 * writer put it inside row_data, which `databaseAdapter.create` never does and
 * `ZeroDBModel.create` always does. Matching on a key a row does not have
 * yields no rows, which is precisely the behaviour under test.
 */
const fakeStore = (rowsByModel) => {
  const matches = (row, filter) => Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && '$ne' in v) return row[k] !== v.$ne;
    return row[k] === v;
  });

  databaseAdapter.find.mockImplementation(async (model, filter = {}) => (
    (rowsByModel[model] || []).filter((r) => matches(r, filter))
  ));

  const updates = [];
  databaseAdapter.update.mockImplementation(async (model, filter, patch) => {
    const hit = (rowsByModel[model] || []).filter((r) => matches(r, filter));
    updates.push({ model, filter, patch, matched: hit.length });
    // Mutate in place, exactly as a real successful update would — this is what
    // makes a second run observe the first run's effect.
    hit.forEach((r) => Object.assign(r, patch));
    return { modified_count: hit.length, matched_count: hit.length };
  });

  return { updates };
};

/** A grant as `databaseAdapter.create` writes and reads it back: row_id, NO _id. */
const adapterGrant = (over = {}) => {
  const daysAgo = 30 - (over.daysRemaining ?? 5);
  const grantDate = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
  const row = {
    row_id: 'row-grant-1',
    grantId: 'GRANT-AAA',
    companyId: 'COMP-T',
    stakeholderId: 'stk-1',
    grantType: 'RSA',
    numberOfShares: 1000,
    grantDate,
    remindersSent: [],
    ...over,
  };
  delete row.daysRemaining;
  return row;
};

const stakeholderRow = () => ({
  row_id: 'row-stk-1',
  _id: 'stk-1',
  name: 'Jane Founder',
  email: 'jane@example.com',
});

beforeEach(() => {
  jest.clearAllMocks();
  emailService.send83bDeadlineReminder.mockResolvedValue({ sent: true });
});

describe('#1721 anti-vacuity: the fixture and the store are the real shapes', () => {
  it('an adapter-written grant has a row_id and NO _id', () => {
    const g = adapterGrant();

    expect(g.row_id).toBe('row-grant-1');
    expect(g).not.toHaveProperty('_id');
  });

  it('the store does not match a filter on a key the row lacks', () => {
    // The mechanism the whole bug rests on, asserted directly so that a later
    // "simplification" of fakeStore into a permissive mock makes this fail
    // rather than silently hollowing out every test below.
    const grant = adapterGrant();
    const { updates } = fakeStore({ EquityGrant: [grant] });

    return databaseAdapter
      .update('EquityGrant', { _id: grant.row_id }, { remindersSent: [25] })
      .then(() => {
        expect(updates[0].matched).toBe(0);
        expect(grant.remindersSent).toEqual([]);
      });
  });

  it('REMINDER_SCHEDULE is non-empty, so the loop under test can fire at all', () => {
    expect(REMINDER_SCHEDULE.length).toBeGreaterThan(0);
  });
});

describe('#1721 the reminder send is recorded', () => {
  it('persists remindersSent on the grant row', async () => {
    const grant = adapterGrant({ daysRemaining: 5 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    const sent = await checkAndSendReminders();

    expect(sent).toBe(1);
    expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
    // The assertion the old behaviour could not satisfy: the send is RECORDED.
    //
    // Asserting the property rather than a count: with ~5 days remaining the
    // grant has passed 25, 14 and 7, and all of those are now recorded in
    // one write (the second half of the fix). Pinning `.length === 1` would
    // pin the OLD one-at-a-time behaviour, which is the bug.
    expect(grant.remindersSent).toEqual(expect.arrayContaining([25, 14, 7]));
  });

  it('addresses the row by row_id, not by an _id it does not have', async () => {
    const grant = adapterGrant({ daysRemaining: 5 });
    const { updates } = fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    await checkAndSendReminders();

    const write = updates.find((u) => u.model === 'EquityGrant');
    expect(write).toBeDefined();
    expect(write.filter).toEqual({ row_id: 'row-grant-1' });
    // and it actually hit a row, rather than silently matching nothing
    expect(write.matched).toBe(1);
  });
});

describe('#1721 a second run does not re-send the same reminder', () => {
  it('sends once across two consecutive runs', async () => {
    const grant = adapterGrant({ daysRemaining: 5 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    const first = await checkAndSendReminders();
    const second = await checkAndSendReminders();

    expect(first).toBe(1);
    // The user-visible harm: before the fix this was 1 again, and stayed 1 on
    // every subsequent run until the deadline passed.
    expect(second).toBe(0);
    expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
  });

  it('does not re-send across many runs', async () => {
    const grant = adapterGrant({ daysRemaining: 5 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    for (let i = 0; i < 5; i += 1) await checkAndSendReminders();

    expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);
  });

  it('records every threshold the grant has already passed, not just one', async () => {
    // The SECOND defect, pinned on its own. REMINDER_SCHEDULE is descending,
    // so the old "first unsent match" took the furthest-out threshold and left
    // the nearer ones unsent — giving the next run something to fire on. A
    // grant at ~5 days has passed 25, 14 and 7, and all must be recorded by
    // the single send, or the re-send returns.
    const grant = adapterGrant({ daysRemaining: 5 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    await checkAndSendReminders();

    for (const passed of [25, 14, 7]) expect(grant.remindersSent).toContain(passed);
    // 3 and 1 are NOT yet passed at 5 days remaining (5 > 3), so they must stay
    // available to fire on a later run. Asserting their ABSENCE is what stops
    // an over-correction that simply records the whole schedule and silences
    // every future reminder.
    expect(grant.remindersSent).not.toContain(3);
    expect(grant.remindersSent).not.toContain(1);
  });

  it('the one email sent is not a duplicate of three others', async () => {
    // Why the old behaviour was spam rather than escalation: the email renders
    // the real daysRemaining, not the threshold, so all four runs produced
    // byte-identical content. Asserted on the ARGUMENTS, since that is what
    // the recipient actually sees.
    const grant = adapterGrant({ daysRemaining: 5 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    await checkAndSendReminders();
    await checkAndSendReminders();
    await checkAndSendReminders();

    const calls = emailService.send83bDeadlineReminder.mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][3]).toBe(5); // daysRemaining, the figure the email prints
  });
});

describe('#1721 the fix does not suppress legitimate sends', () => {
  it('still sends a NEARER threshold on a later run', async () => {
    // The over-correction to guard against: a fix that simply never re-sends
    // would also break the escalation the schedule exists for. 25 then 3 are
    // different thresholds and both should fire.
    const grant = adapterGrant({ daysRemaining: 20 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    await checkAndSendReminders();
    expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(1);

    // Time passes: the deadline is now closer, crossing a lower threshold.
    grant.grantDate = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000).toISOString();

    await checkAndSendReminders();
    expect(emailService.send83bDeadlineReminder).toHaveBeenCalledTimes(2);
  });

  it('still works for a MODEL-created grant, which does carry an _id', async () => {
    // EquityGrant is written through both paths, so the fix must handle a row
    // with an _id and no row_id as well as the adapter shape.
    const modelGrant = adapterGrant({ daysRemaining: 5 });
    delete modelGrant.row_id;
    modelGrant._id = 'model-generated-id';
    const { updates } = fakeStore({ EquityGrant: [modelGrant], Stakeholder: [stakeholderRow()] });

    await checkAndSendReminders();

    const write = updates.find((u) => u.model === 'EquityGrant');
    expect(write.filter).toEqual({ _id: 'model-generated-id' });
    expect(write.matched).toBe(1);
    expect(modelGrant.remindersSent).toEqual(expect.arrayContaining([25, 14, 7]));
  });

  it('sends nothing when no grant is inside a reminder window', async () => {
    const grant = adapterGrant({ daysRemaining: 29 });
    fakeStore({ EquityGrant: [grant], Stakeholder: [stakeholderRow()] });

    expect(await checkAndSendReminders()).toBe(0);
    expect(emailService.send83bDeadlineReminder).not.toHaveBeenCalled();
  });
});
