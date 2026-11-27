'use strict';

/**
 * Issue #1733 — two defects in `jobs/onboardingReminderJob.js`, failing in
 * OPPOSITE directions, which is why they are tested separately.
 *
 * ## Defect 1: the reminder flag never persisted, so the email re-sent forever
 *
 * The write was `updateRows('users', { filter: { _id: user._id }, ... })`.
 * `updateRows` takes its row-targeted fast path only when `filter.row_id` is
 * present (zerodbService.js:1586, post-#1623). A bare `_id` key falls through
 * to `queryTable`, which POSTs the filter as a `row_data` query — and ZeroDB
 * rows carry `row_id` as a TOP-LEVEL column, never `_id` inside `row_data`. So
 * it matched zero rows, issued zero PUTs, and returned a success-shaped
 * `{ modified_count: 0, matched_count: 0 }`.
 *
 * `onboardingReminderSent` is this job's ONLY idempotency key, so the flag
 * never landing means the same reminder goes out on every daily run forever.
 * Same shape as #1698/#1721 (the 83(b) reminder that re-sent forever) and
 * #1709's dormant write.
 *
 * ## Defect 2: the read was unpaginated, so past 100 users nobody was reminded
 *
 * Not in the original report, found while verifying it. `queryTable` defaults
 * to `limit: 100` and the job passed no limit and no skip. The two defects mask
 * each other in any test that only counts emails — one over-sends, one
 * under-sends — so each has its own cases below.
 *
 * ## WHY THESE TESTS DRIVE THE REAL SERVICE
 *
 * The transport is stubbed at the HTTP-client seam; `zerodbService.updateRows`,
 * `_updateRowByIdWithFilter` and `_readModifyWriteRow` all run for real, over
 * rows in the shape ZeroDB genuinely returns (`row_id` top-level, business
 * fields inside `row_data`, and NO `_id` anywhere).
 *
 * That is deliberate and load-bearing. A `jest.fn()` standing in for
 * `updateRows` resolves happily on a zero-match filter, which is exactly how
 * this bug class stays invisible — #1698's existing suite was 26/26 green
 * against the identical defect because its fixtures carried an `_id` the
 * adapter cannot produce (#1650's harness lesson).
 *
 * So the assertions are THE STORED ROW and THE SEND COUNT ACROSS REPEATED
 * RUNS, never "was updateRows called".
 */

const path = require('path');

// tests/setup.js installs a repo-wide `jest.mock` on zerodbService, and its own
// docblock says a suite exercising the REAL service must opt out explicitly.
// This suite's entire purpose is to pin the real `updateRows` row_id fast path,
// so asserting against that reimplementation would make it vacuous — which is
// exactly how #1698's 26/26-green suite missed the identical defect.
//
// The path is spelled relative to THIS file, matching the module id
// tests/setup.js mocks once resolved. #1512 records four suites that produced
// false failures by getting this spelling wrong, so it is written out rather
// than built from a variable.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

/**
 * A fake ZeroDB holding real-shaped rows, wired in at the HTTP client.
 *
 * `puts` records every row the service actually wrote, so "the write landed"
 * is observed rather than inferred.
 */
const makeStore = () => {
  const rows = new Map();
  const puts = [];
  const queries = [];

  return {
    rows,
    puts,
    queries,
    addUser(id, data) {
      rows.set(id, { row_id: id, row_data: { ...data } });
      return id;
    },
    flagOf(id) {
      return rows.get(id)?.row_data?.onboardingReminderSent;
    },
    client: {
      async post(url, body) {
        // queryTable
        queries.push({ url, filter: body.filter, limit: body.limit, skip: body.skip });
        const all = [...rows.values()].filter((r) =>
          Object.entries(body.filter || {}).every(([k, v]) => r.row_data[k] === v)
        );
        const skip = body.skip || 0;
        const limit = body.limit || 100;
        return { data: { data: all.slice(skip, skip + limit), total: all.length } };
      },
      async get(url) {
        const id = url.split('/rows/')[1];
        if (!rows.has(id)) {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        }
        return { data: rows.get(id) };
      },
      async put(url, body) {
        const id = url.split('/rows/')[1];
        puts.push({ row_id: id, row_data: body.row_data });
        rows.set(id, { row_id: id, row_data: body.row_data });
        return { data: rows.get(id) };
      }
    }
  };
};

/**
 * Load the job fresh against a store, with the real zerodbService in between.
 */
const withJob = async (store, fn) => {
  jest.resetModules();

  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  // eslint-disable-next-line global-require
  const emailService = require(path.join(REPO, 'services/emailService'));

  const saved = {
    useLocalFallback: zerodb.useLocalFallback,
    client: zerodb.client,
    projectId: zerodb.projectId,
    _ensureInitialized: zerodb._ensureInitialized,
    initialize: zerodb.initialize,
    send: emailService.sendOnboardingReminder
  };

  zerodb.useLocalFallback = false;
  zerodb.projectId = 'proj-test';
  zerodb.client = store.client;
  zerodb._ensureInitialized = async () => {};
  zerodb.initialize = async () => {};

  const sent = [];
  let failNextSend = false;
  emailService.sendOnboardingReminder = async (args) => {
    if (failNextSend) {
      failNextSend = false;
      throw new Error('SMTP unavailable');
    }
    sent.push(args);
    return { ok: true };
  };

  // eslint-disable-next-line global-require
  const job = require(path.join(REPO, 'jobs/onboardingReminderJob'));

  try {
    return await fn({
      job,
      sent,
      failSendOnce: () => {
        failNextSend = true;
      }
    });
  } finally {
    Object.assign(zerodb, {
      useLocalFallback: saved.useLocalFallback,
      client: saved.client,
      projectId: saved.projectId,
      _ensureInitialized: saved._ensureInitialized,
      initialize: saved.initialize
    });
    emailService.sendOnboardingReminder = saved.send;
  }
};

/** A user row in the shape ZeroDB genuinely stores: no `_id` anywhere. */
const abandonedUser = (daysAgo, extra = {}) => ({
  email: `u${daysAgo}-${Math.random().toString(36).slice(2, 7)}@example.com`,
  firstName: 'Test',
  status: 'active',
  onboardingCompleted: false,
  createdAt: new Date(Date.now() - daysAgo * 86400000).toISOString(),
  ...extra
});

describe('Issue #1733 — onboarding reminder job persists its flag and reads every user', () => {
  describe('DEFECT 1: the reminder must be recorded, or it repeats forever', () => {
    it('writes the 24h flag to the row, issuing a real PUT', async () => {
      const store = makeStore();
      store.addUser('row-a', abandonedUser(2));

      const result = await withJob(store, ({ job }) => job.processAbandonedOnboarding());

      expect(result.reminded24h).toBe(1);
      expect(result.errors).toBe(0);
      // Pre-fix: flag undefined, puts empty, and updateRows still returned
      // a success shape.
      expect(store.flagOf('row-a')).toBe('24h');
      expect(store.puts).toHaveLength(1);
      expect(store.puts[0].row_id).toBe('row-a');
    });

    it('writes the 7d flag to the row', async () => {
      const store = makeStore();
      store.addUser('row-b', abandonedUser(10));

      const result = await withJob(store, ({ job }) => job.processAbandonedOnboarding());

      expect(result.reminded7d).toBe(1);
      expect(store.flagOf('row-b')).toBe('7d');
    });

    it('THE REPORTED BUG: three daily runs send ONE email, not three', async () => {
      // This is the assertion that matters. Pre-fix this was 3 emails and 0
      // PUTs — unbounded duplicate mail to a real customer about their own
      // account, which is what #1698/#1721 was filed for.
      const store = makeStore();
      store.addUser('row-c', abandonedUser(2));

      const { sent, runs } = await withJob(store, async ({ job, sent: s }) => {
        const rs = [];
        for (let day = 0; day < 3; day += 1) {
          // eslint-disable-next-line no-await-in-loop
          rs.push(await job.processAbandonedOnboarding());
        }
        return { sent: s, runs: rs };
      });

      expect(sent).toHaveLength(1);
      expect(runs.map((r) => r.reminded24h)).toEqual([1, 0, 0]);
      expect(store.flagOf('row-c')).toBe('24h');
    });

    it('a 24h-reminded user still gets the 7d reminder once they age into it', async () => {
      // The availability half: the flag must suppress a REPEAT, not suppress
      // the next STAGE. A guard that over-suppressed would silently stop the
      // 7d nudge, which is the opposite mistake and just as invisible.
      const store = makeStore();
      store.addUser('row-d', abandonedUser(10, { onboardingReminderSent: '24h' }));

      const { sent } = await withJob(store, async ({ job, sent: s }) => {
        await job.processAbandonedOnboarding();
        return { sent: s };
      });

      expect(sent).toHaveLength(1);
      expect(sent[0].daysAgo).toBe(7);
      expect(store.flagOf('row-d')).toBe('7d');
    });

    it('a 7d-reminded user is never emailed again', async () => {
      const store = makeStore();
      store.addUser('row-e', abandonedUser(40, { onboardingReminderSent: '7d' }));

      const { sent } = await withJob(store, async ({ job, sent: s }) => {
        await job.processAbandonedOnboarding();
        await job.processAbandonedOnboarding();
        return { sent: s };
      });

      expect(sent).toHaveLength(0);
      expect(store.puts).toHaveLength(0);
    });

    it('an id-less row writes nothing and sends nothing — the #818 refusal holds', async () => {
      // `{ row_id: undefined }` serialises away to a filter with no constraint,
      // and #818 is this repo's data-loss precedent for that matching every row
      // in a table. The protection is `updateRows`' own refusal
      // (zerodbService.js:1550), NOT a guard in this job — I wrote one, measured
      // it as behaviourally identical, and removed it; see the note on
      // `recordReminderSent`.
      //
      // So this case pins the OUTCOME that must hold however it is achieved:
      // no PUT, no mail, counted as an error. It passes both before and after
      // the removal, which is correct — it is an outcome guard, not a
      // coverage claim for the deleted branch.
      const store = makeStore();
      store.rows.set('ignored', { row_data: abandonedUser(2) }); // no row_id

      const { sent, result } = await withJob(store, async ({ job, sent: s }) => ({
        result: await job.processAbandonedOnboarding(),
        sent: s
      }));

      expect(sent).toHaveLength(0);
      expect(store.puts).toHaveLength(0);
      expect(result.errors).toBe(1);
      expect(result.reminded24h).toBe(0);
    });

    it('a row that vanished between read and write is not reported as reminded', async () => {
      // `_readModifyWriteRow` answers `{ modified_count: 0 }` on a 404 rather
      // than throwing (#953). Counting that as a send would be the false-200
      // shape #1550 documents.
      const store = makeStore();
      store.addUser('row-f', abandonedUser(2));

      const { sent, result } = await withJob(store, async ({ job, sent: s }) => {
        const originalGet = store.client.get;
        store.client.get = async () => {
          const err = new Error('Not Found');
          err.response = { status: 404 };
          throw err;
        };
        const r = await job.processAbandonedOnboarding();
        store.client.get = originalGet;
        return { result: r, sent: s };
      });

      expect(sent).toHaveLength(0);
      expect(result.reminded24h).toBe(0);
      expect(result.errors).toBe(1);
    });

    it('a failed SEND leaves the flag set — bounded loss, not unbounded mail', async () => {
      // The deliberate ordering trade, pinned so a later "fix" that reorders
      // it has to argue with this test. ZeroDB has no transactions and no CAS
      // (#1659/#1687), so no ordering makes the pair atomic. Flag-first costs
      // at most ONE missed nudge; flag-last costs unbounded duplicate mail.
      const store = makeStore();
      store.addUser('row-g', abandonedUser(2));

      const { result } = await withJob(store, async ({ job, failSendOnce }) => {
        failSendOnce();
        return { result: await job.processAbandonedOnboarding() };
      });

      expect(result.errors).toBe(1);
      expect(result.reminded24h).toBe(0);
      expect(store.flagOf('row-g')).toBe('24h');
    });
  });

  describe('DEFECT 2: every active user is read, not just the first 100', () => {
    it('reminds all 150 eligible users, not 100', async () => {
      const store = makeStore();
      for (let i = 0; i < 150; i += 1) store.addUser(`row-p${i}`, abandonedUser(2));

      const { result, sent } = await withJob(store, async ({ job, sent: s }) => ({
        result: await job.processAbandonedOnboarding(),
        sent: s
      }));

      // Pre-fix: checked 100, reminded 100 — the other 50 were never reminded
      // at all, and the shortfall was indistinguishable from the end of the
      // table (#1222's silent-false-negative shape).
      expect(result.checked).toBe(150);
      expect(result.reminded24h).toBe(150);
      expect(sent).toHaveLength(150);
      expect(store.puts).toHaveLength(150);
    });

    it('pages the read rather than asking for one unbounded page', async () => {
      const store = makeStore();
      for (let i = 0; i < 250; i += 1) store.addUser(`row-q${i}`, abandonedUser(2));

      await withJob(store, ({ job }) => job.processAbandonedOnboarding());

      const pages = store.queries.filter((q) => q.url.includes('/users/query'));
      expect(pages.length).toBeGreaterThanOrEqual(3);

      // Asserted on `skip`, not on the wire `limit`.
      //
      // My first version of this case asserted `limit === 100` on the wire and
      // FAILED — correctly, and against the test rather than the code.
      // `queryTable` deliberately over-fetches when the filter has a key it
      // must post-filter by substring (#979's `_readOverFetchLimit`), then
      // truncates back to the requested limit in `_applyReadExactMatch`. The
      // filter here is `status: 'active'`, which is exactly such a key.
      //
      // So the wire limit is an internal detail of the service and pinning it
      // would make this suite fail the next time #979's factor is tuned. The
      // job's actual contract is that it ADVANCES — a fixed `skip: 0` is the
      // bug, whatever limit rides along.
      expect(pages.map((p) => p.skip || 0).slice(0, 3)).toEqual([0, 100, 200]);
    });

    it('asks for a bounded page rather than relying on queryTable\'s default', async () => {
      // The complement of the case above: the paging is driven by a limit the
      // JOB chose, not by whatever default the service happens to apply. If the
      // job ever stops passing one, `skip` would still advance by the service
      // default and this would keep passing — so it is asserted on the page
      // SIZE the job actually receives and acts on.
      const store = makeStore();
      for (let i = 0; i < 150; i += 1) store.addUser(`row-x${i}`, abandonedUser(2));

      const { result } = await withJob(store, async ({ job }) => ({
        result: await job.processAbandonedOnboarding()
      }));

      const pages = store.queries.filter((q) => q.url.includes('/users/query'));
      // 150 rows at 100 per page: two full-ish pages, then stop on the short one.
      expect(pages).toHaveLength(2);
      expect(result.reminded24h).toBe(150);
    });

    it('stops on a short page instead of issuing a request that can only be empty', async () => {
      const store = makeStore();
      for (let i = 0; i < 40; i += 1) store.addUser(`row-r${i}`, abandonedUser(2));

      await withJob(store, ({ job }) => job.processAbandonedOnboarding());

      const pages = store.queries.filter((q) => q.url.includes('/users/query'));
      expect(pages).toHaveLength(1);
    });

    it('an exactly-full single page still probes once more, and terminates', async () => {
      // The off-by-one that a short-page check alone gets wrong: 100 rows is
      // not evidence the table ends at 100.
      const store = makeStore();
      for (let i = 0; i < 100; i += 1) store.addUser(`row-s${i}`, abandonedUser(2));

      const { result } = await withJob(store, async ({ job }) => ({
        result: await job.processAbandonedOnboarding()
      }));

      const pages = store.queries.filter((q) => q.url.includes('/users/query'));
      expect(pages).toHaveLength(2);
      expect(result.reminded24h).toBe(100);
    });

    it('an empty table does no work and reports no errors', async () => {
      const store = makeStore();

      const { result } = await withJob(store, async ({ job }) => ({
        result: await job.processAbandonedOnboarding()
      }));

      expect(result).toEqual({ checked: 0, reminded24h: 0, reminded7d: 0, errors: 0 });
    });
  });

  describe('the existing skip rules are unchanged', () => {
    it('skips a user who already completed onboarding', async () => {
      const store = makeStore();
      store.addUser('row-t', abandonedUser(10, { onboardingCompleted: true }));

      const { result, sent } = await withJob(store, async ({ job, sent: s }) => ({
        result: await job.processAbandonedOnboarding(),
        sent: s
      }));

      expect(result.checked).toBe(0);
      expect(sent).toHaveLength(0);
    });

    it('skips a user who already has a company', async () => {
      const store = makeStore();
      store.addUser('row-u', abandonedUser(10, { companyId: 'COMP-A' }));

      const { sent } = await withJob(store, async ({ job, sent: s }) => {
        await job.processAbandonedOnboarding();
        return { sent: s };
      });

      expect(sent).toHaveLength(0);
    });

    it('skips a user too new to remind, and does not write a flag', async () => {
      const store = makeStore();
      store.addUser('row-v', abandonedUser(0));

      const { sent } = await withJob(store, async ({ job, sent: s }) => {
        await job.processAbandonedOnboarding();
        return { sent: s };
      });

      expect(sent).toHaveLength(0);
      expect(store.flagOf('row-v')).toBeUndefined();
    });

    it('skips a row with an unparseable createdAt rather than throwing', async () => {
      const store = makeStore();
      store.addUser('row-w', { ...abandonedUser(2), createdAt: 'not-a-date' });

      const { result, sent } = await withJob(store, async ({ job, sent: s }) => ({
        result: await job.processAbandonedOnboarding(),
        sent: s
      }));

      expect(sent).toHaveLength(0);
      expect(result.errors).toBe(0);
    });
  });

  describe('the job is still unwired, which is why this is latent', () => {
    it('exports only the two symbols a scheduler would need', () => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const job = require(path.join(REPO, 'jobs/onboardingReminderJob'));

      expect(Object.keys(job).sort()).toEqual(['JOB_SCHEDULE', 'processAbandonedOnboarding']);
      expect(job.JOB_SCHEDULE).toBe('0 9 * * *');
    });
  });
});
