const zerodbService = require('../services/zerodbService');
const emailService = require('../services/emailService');
const { rowKey } = require('../utils/rowKey');

const JOB_SCHEDULE = '0 9 * * *';

/**
 * Issue #1733: how many `users` rows to read per request, and the bound on how
 * many requests one run may issue.
 *
 * `zerodbService.queryTable` defaults to `limit: 100`, and this job used to
 * call it with a filter and no limit at all — so it only ever examined the
 * FIRST 100 active users and never paged. See the note on the read below.
 *
 * The page bound exists so a pathological table cannot make one scheduled run
 * spin forever; when it IS hit the run says so loudly rather than returning a
 * quiet partial result, which is the distinction #1222 had to add for the same
 * reason on a different read.
 */
const USER_PAGE_SIZE = 100;
const MAX_USER_PAGES = 200;

/**
 * Read every active user, a page at a time.
 *
 * THE BUG THIS FIXES. The read was:
 *
 *     await zerodbService.queryTable('users', { filter: { status: 'active' } });
 *
 * with no `limit` and no `skip`, so it took `queryTable`'s default of 100 and
 * stopped there. Past 100 active users, an abandoned-onboarding account was
 * never reminded AT ALL — the opposite failure from the re-send-forever bug
 * below, and the two would mask each other in any test that only counts
 * emails, which is why they are tested separately.
 *
 * It degrades as the table grows, and silently: the filter is `status:
 * 'active'`, not the onboarding fields (those are checked client-side in the
 * loop), so the 100 rows read are the first 100 ACTIVE users. On a growing
 * table those are overwhelmingly people who already finished onboarding and
 * are skipped by the `continue` — so the job's effective reach tends toward
 * zero while still reporting success.
 */
async function readActiveUsers() {
  const users = [];

  for (let page = 0; page < MAX_USER_PAGES; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const result = await zerodbService.queryTable('users', {
      filter: { status: 'active' },
      skip: page * USER_PAGE_SIZE,
      limit: USER_PAGE_SIZE
    });

    const rows = result?.data || result?.rows || result || [];
    if (!Array.isArray(rows) || rows.length === 0) break;

    // Preserve `row_id` as `row_id` rather than aliasing it onto `_id`.
    //
    // READABILITY ONLY — stated plainly because the opposite is tempting to
    // claim. `rowKey` tries `row_id`, then `_id`, then `id`, so the old
    // `_id: r.row_id` alias still resolves correctly through it; reverting this
    // line alone turns NO test red, which is how I know. The value is that a
    // reader of the write can no longer mistake which key is the real ZeroDB
    // column, and that is what the original bug turned on — the alias was
    // invented here and then trusted as though it were the stored field.
    users.push(...rows.map((r) => (r.row_data ? { ...r.row_data, row_id: r.row_id } : r)));

    // A short page means the table is exhausted; stop rather than issuing a
    // request that can only come back empty.
    if (rows.length < USER_PAGE_SIZE) break;

    if (page === MAX_USER_PAGES - 1) {
      console.error(
        `[onboardingReminderJob] #1733 page bound reached after ` +
        `${MAX_USER_PAGES * USER_PAGE_SIZE} active users; this run is INCOMPLETE, ` +
        'not a confirmed end of table.'
      );
    }
  }

  return users;
}

/**
 * Record that a reminder was sent, keyed on the id the row actually carries.
 *
 * THE BUG THIS FIXES. The write was:
 *
 *     await zerodbService.updateRows('users', {
 *       filter: { _id: user._id },
 *       update: { onboardingReminderSent: '7d' }
 *     });
 *
 * `updateRows` takes its row-targeted fast path only when `filter.row_id` is
 * present (services/zerodbService.js:1586, post-#1623). A bare `_id` key falls
 * through to `queryTable`, which POSTs the filter as a `row_data` query — and
 * ZeroDB rows carry `row_id` as a TOP-LEVEL column, never `_id` inside
 * `row_data`. So the query matched zero rows, zero PUTs were issued, and
 * `updateRows` returned a success-shaped `{ modified_count: 0, matched_count: 0 }`.
 *
 * `onboardingReminderSent` is this job's ONLY idempotency key — the loop's
 * `continue` guards read it — so the flag never landing means the same reminder
 * goes out again on every daily run, indefinitely, to every user who ever
 * crossed a threshold without finishing onboarding. Measured before the fix:
 * three consecutive runs over one eligible user sent THREE emails and issued
 * ZERO PUTs, with the flag still `undefined`.
 *
 * Same silent-no-op shape as #1698/#1721 (the 83(b) reminder that re-sent
 * forever) and #1709's dormant write.
 *
 * Returns false when the write did not land, so the caller does not count — or
 * send — a reminder it could not record.
 *
 * NO LOCAL no-usable-id GUARD HERE, DELIBERATELY, and the reasoning is recorded
 * because I wrote one first and then removed it.
 *
 * `rowKey` returns `undefined` when a row carries no usable id, and
 * `{ row_id: undefined }` serialises away to a filter with no constraint —
 * #818 is this repo's data-loss precedent for exactly that matching every row
 * in a table. So a guard looks obviously right. But `updateRows` ALREADY
 * refuses that filter outright and by name (zerodbService.js:1550:
 * "has no non-null/undefined constraints — would match every row"), and it
 * THROWS, which this function's caller already turns into `errors++` and a
 * `continue`.
 *
 * Measured both ways on an id-less row rather than argued:
 *
 *     with a local guard:     { checked: 1, reminded24h: 0, errors: 1 }  sent 0  puts 0
 *     without (the throw):    { checked: 1, reminded24h: 0, errors: 1 }  sent 0  puts 0
 *
 * Byte-identical except the log line. The guard was dead code that LOOKED
 * load-bearing — and my own revert-each-piece check caught it, because
 * removing it turned no test red. Adding a test to cover it would have been
 * testing the log message, i.e. manufacturing coverage for code that protects
 * nothing. The protection is real; it just lives one layer down, which is the
 * right place for it since every caller of `updateRows` benefits.
 */
async function recordReminderSent(user, stage) {
  const id = rowKey(user);

  const result = await zerodbService.updateRows('users', {
    filter: { row_id: id },
    update: { onboardingReminderSent: stage }
  });

  // Only treated as a miss when the store actually reports one. A test double
  // that returns nothing meaningful must not be read as failure — inferring
  // "no match" from an absent count would turn every such caller into a
  // spurious error, which is #1142's false-404 trap in reverse.
  const modified = result?.modified_count ?? result?.matched_count;
  if (modified === 0) {
    console.error(
      `[onboardingReminderJob] #1733 reminder flag did NOT persist for ` +
      `${user.email} (row_id=${id}); suppressing the send so it is not ` +
      'repeated unrecorded.'
    );
    return false;
  }

  return true;
}

async function processAbandonedOnboarding() {
  const results = { checked: 0, reminded24h: 0, reminded7d: 0, errors: 0 };

  try {
    const users = await readActiveUsers();

    const now = Date.now();
    const DAY = 86400000;

    for (const user of users) {
      if (user.companyId || user.onboardingCompleted) continue;
      if (user.onboardingReminderSent === '7d') continue;

      results.checked++;
      const createdAt = new Date(user.createdAt).getTime();
      if (isNaN(createdAt)) continue;

      const daysAgo = Math.floor((now - createdAt) / DAY);

      try {
        // Issue #1733: the flag is written BEFORE the email, not after.
        //
        // Ordering is a genuine trade and this is not transactional — ZeroDB
        // has no transactions, and #1659/#1687 established it has no CAS and
        // no conditional PUT either, so there is no ordering that makes the
        // pair atomic. The choice is which way it fails:
        //
        //   flag last  -> a failed write leaves a SENT email unrecorded, and
        //                 the reminder repeats on every subsequent run. That
        //                 is the live bug, unbounded, and visible to the
        //                 customer as duplicate mail about their own account.
        //   flag first -> a failed SEND leaves the flag set and the user is
        //                 never reminded for that stage. Bounded: one missed
        //                 reminder, and the 7d stage still fires later for the
        //                 24h case.
        //
        // One missed nudge is recoverable; unbounded duplicate mail is not, and
        // is the thing #1698/#1721 was filed for. So the flag goes first, and
        // the send is SUPPRESSED when the flag could not be recorded — which is
        // what `recordReminderSent` returning false means here.
        if (daysAgo >= 7 && user.onboardingReminderSent !== '7d') {
          if (!(await recordReminderSent(user, '7d'))) {
            results.errors++;
            continue;
          }
          await emailService.sendOnboardingReminder({
            to: user.email,
            firstName: user.firstName,
            daysAgo: 7
          });
          results.reminded7d++;
        } else if (daysAgo >= 1 && !user.onboardingReminderSent) {
          if (!(await recordReminderSent(user, '24h'))) {
            results.errors++;
            continue;
          }
          await emailService.sendOnboardingReminder({
            to: user.email,
            firstName: user.firstName,
            daysAgo: 1
          });
          results.reminded24h++;
        }
      } catch (err) {
        console.error(`Onboarding reminder failed for ${user.email}:`, err.message);
        results.errors++;
      }
    }
  } catch (err) {
    console.error('Onboarding reminder job failed:', err.message);
    results.errors++;
  }

  return results;
}

module.exports = { processAbandonedOnboarding, JOB_SCHEDULE };
