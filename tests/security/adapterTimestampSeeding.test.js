'use strict';

/**
 * Issue #1676 — `databaseAdapter.create` writes no `createdAt`/`updatedAt`, so
 * every date-filtered read SKIPS adapter-created rows entirely.
 *
 * Third field in the same family: #1604 was `__v`, #1661 was `_id`, this is the
 * timestamps. `ZeroDBModel.create` sets `createdAt`; `databaseAdapter.create`
 * set only `__v` (after #1604) plus the caller's own fields, so the two
 * creation paths disagreed.
 *
 * `undefined < date` and `undefined >= date` are both `false`, so such a row is
 * not merely ordered oddly — it is ABSENT from the result set.
 *
 * THE SHARPEST CONSEQUENCE
 *
 * services/emailTrackingService.js:712-714 sweeps old rows with
 * `{ createdAt: { $lt: cutoffDate } }`, and `:38-53` creates them through the
 * adapter with `queuedAt` and no `createdAt`. So the sweep matched ZERO rows,
 * always: `email_tracking` grew without bound and the retention behaviour the
 * function exists to provide did not happen. A retention policy that silently
 * retains everything is worse than none, because it is believed.
 *
 * WHY THESE TESTS FORCE THE REMOTE TRANSPORT
 *
 * #1661's lesson: `zerodbService`'s local fallback behaves differently from the
 * remote branch and is gated out of production (`initialize()` :382-384). A
 * measurement taken the obvious way reports the wrong answer. So this suite
 * drives the real adapter over the real service on `useLocalFallback = false`
 * and asserts on what reaches the wire.
 */
process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'test-token';
process.env.ZERODB_BASE_URL = process.env.ZERODB_BASE_URL || 'http://127.0.0.1:1';
process.env.ENABLE_ZERODB = 'true';

// Issue #1512 / #1355: tests/setup.js installs a GLOBAL jest.mock of
// zerodbService. The unmock must name the module by a RELATIVE specifier — a
// relative jest.unmock cannot match a module loaded via path.join(__dirname).
jest.unmock('../../services/zerodbService');
jest.unmock('../../services/databaseAdapter');

/** Real adapter, real service, production branch, captured HTTP client. */
const withProductionTransport = () => {
  const zerodb = require('../../services/zerodbService');
  const adapter = require('../../services/databaseAdapter');

  const rows = [];
  let seq = 0;

  zerodb.useLocalFallback = false;
  zerodb.projectId = 'test-project';

  const matches = (row, filter) => Object.entries(filter || {}).every(([k, v]) => {
    if (k === 'row_id') return row.row_id === v;
    const actual = row.row_data[k];
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      // Model the comparison semantics that matter here: a missing field must
      // NOT satisfy a range bound.
      if ('$lt' in v) return actual !== undefined && actual < v.$lt;
      if ('$lte' in v) return actual !== undefined && actual <= v.$lte;
      if ('$gt' in v) return actual !== undefined && actual > v.$gt;
      if ('$gte' in v) return actual !== undefined && actual >= v.$gte;
      return true;
    }
    return actual === v;
  });

  zerodb.client = {
    async post(url, body) {
      if (url.endsWith('/query')) {
        const matched = rows.filter((r) => matches(r, (body && body.filter) || {}));
        return { data: { data: matched.map((r) => ({ row_id: r.row_id, row_data: { ...r.row_data } })), total: matched.length } };
      }
      seq += 1;
      const table = url.split('/tables/')[1].split('/')[0];
      const row = { table, row_id: `uuid-${seq}`, row_data: { ...body.row_data } };
      rows.push(row);
      return { data: { row_id: row.row_id, row_data: { ...row.row_data } } };
    },
    async put(url, body) {
      const row = rows.find((r) => r.row_id === url.split('/rows/')[1]);
      if (row) row.row_data = { ...body.row_data };
      return { data: {} };
    },
    async get(url) {
      const row = rows.find((r) => r.row_id === url.split('/rows/')[1]);
      return { data: row ? { row_id: row.row_id, row_data: { ...row.row_data } } : {} };
    },
    async delete(url) {
      const i = rows.findIndex((r) => r.row_id === url.split('/rows/')[1]);
      if (i >= 0) rows.splice(i, 1);
      return { data: {} };
    }
  };

  adapter.initialized = true;
  adapter.useZeroDB = true;
  return { rows, adapter, zerodb };
};

describe('#1676 adapter.create seeds createdAt and updatedAt', () => {
  it('the row_data SENT to ZeroDB carries both timestamps', async () => {
    // Asserted on the wire payload, not the return value: #1661 showed the
    // local fallback can invent fields the remote branch never stores.
    const { rows, adapter } = withProductionTransport();

    await adapter.create('EmailTracking', { emailId: 'E1', companyId: 'C1' });

    expect(rows).toHaveLength(1);
    expect(typeof rows[0].row_data.createdAt).toBe('string');
    expect(typeof rows[0].row_data.updatedAt).toBe('string');
    expect(Number.isFinite(Date.parse(rows[0].row_data.createdAt))).toBe(true);
    // #1604 seeded this; asserted together so a future edit cannot drop one
    // while keeping the other.
    expect(rows[0].row_data.__v).toBe(0);
  });

  it('a caller-supplied timestamp still wins, so an import can replay history', async () => {
    // Same precedence #1604 chose for __v and for the same reason: silently
    // overwriting a known timestamp would corrupt a migration.
    const { rows, adapter } = withProductionTransport();

    await adapter.create('Invoice', { invoiceId: 'INV-1', createdAt: '2020-01-01T00:00:00.000Z' });

    expect(rows[0].row_data.createdAt).toBe('2020-01-01T00:00:00.000Z');
  });

  it('an adapter-created row is now VISIBLE to a date-bounded read', async () => {
    // The actual defect. Pre-fix this matched 0 of 1, because
    // `undefined < date` is false — the row was absent, not mis-ordered.
    const { adapter } = withProductionTransport();
    await adapter.create('EmailTracking', { emailId: 'E1', companyId: 'C1' });

    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    const found = await adapter.find('EmailTracking', { createdAt: { $lt: tomorrow } });

    expect(found).toHaveLength(1);
  });

  it('anti-vacuity: a row genuinely lacking createdAt is still excluded', async () => {
    // Proves the test above passes because the field is now SET, not because
    // the harness matches everything. Without this the suite could be green
    // against a filter that ignores its bounds — the #1355 shape.
    const { rows, adapter } = withProductionTransport();
    await adapter.create('EmailTracking', { emailId: 'E1' });
    delete rows[0].row_data.createdAt;          // simulate a legacy row

    const tomorrow = new Date(Date.now() + 86400000).toISOString();

    await expect(adapter.find('EmailTracking', { createdAt: { $lt: tomorrow } })).resolves.toHaveLength(0);
  });
});

describe('#1676 the email-tracking retention sweep can actually delete', () => {
  it('sweeps a row older than the retention window', async () => {
    // services/emailTrackingService.js:712-714 filtered on `createdAt` while
    // :38-53 wrote only `queuedAt`. Either field works; they must be the SAME
    // field. Asserting the row is gone, not the return value — the pre-fix
    // behaviour was a clean "deleted 0", which reads as "nothing was old".
    const { rows, adapter } = withProductionTransport();

    await adapter.create('EmailTracking', {
      trackingId: 'T-OLD',
      queuedAt: '2020-01-01T00:00:00.000Z',
      createdAt: '2020-01-01T00:00:00.000Z'
    });
    await adapter.create('EmailTracking', { trackingId: 'T-NEW' });

    expect(rows).toHaveLength(2);

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 90);
    await adapter.delete('EmailTracking', { createdAt: { $lt: cutoff.toISOString() } });

    expect(rows.map((r) => r.row_data.trackingId)).toEqual(['T-NEW']);
  });

  it('the service writes the field its own sweep reads', async () => {
    // The mismatch itself, pinned at the source rather than inferred: whatever
    // field createEmailRecord stores must be the one cleanupOldRecords filters
    // on, or the sweep silently matches nothing forever.
    const fs = require('fs');
    const src = fs.readFileSync(require.resolve('../../services/emailTrackingService'), 'utf8');

    const sweepField = (src.match(/cleanupOldRecords[\s\S]{0,400}?(\w+):\s*\{\s*\$lt/) || [])[1];
    expect(sweepField).toBeTruthy();
    // The writer must set that same field.
    const writerBlock = (src.match(/async createEmailRecord[\s\S]*?databaseAdapter\.create/) || [''])[0];
    const writerSetsIt = new RegExp(`\\b${sweepField}\\b`).test(writerBlock);

    expect(writerSetsIt).toBe(true);
  });
});

describe('#1676 the sort comparator is total', () => {
  it('orders rows with a missing sort key consistently, not as equal', () => {
    // zerodbService.js's local comparator returned 0 ("equal") when a key was
    // undefined on one side, which is not a valid comparator contract: on a
    // mixed table the order then depends on input order, so a row can appear
    // on two pages or neither. Lower severity than the retention bug and
    // local-only, but it reads as a flaky frontend.
    const zerodb = require('../../services/zerodbService');
    zerodb.useLocalFallback = true;
    zerodb._localStore = {
      t: [
        { row_id: 'a', row_data: { n: 'has-ts', createdAt: '2026-01-02T00:00:00.000Z' } },
        { row_id: 'b', row_data: { n: 'no-ts' } },
        { row_id: 'c', row_data: { n: 'older', createdAt: '2026-01-01T00:00:00.000Z' } }
      ]
    };

    const forward = zerodb._localQuery('t', { sort: { createdAt: -1 } });
    const names = (forward.data || forward).map((r) => r.row_data.n);

    // The two dated rows must be in descending order relative to each other,
    // and the undefined one must land in a defined position (last), not
    // wherever input order left it.
    expect(names.indexOf('has-ts')).toBeLessThan(names.indexOf('older'));
    expect(names[names.length - 1]).toBe('no-ts');
  });

  it('gives the same order for the same input presented differently', () => {
    // The property that actually matters: a total comparator is order-stable.
    const zerodb = require('../../services/zerodbService');
    zerodb.useLocalFallback = true;

    const rows = [
      { row_id: 'b', row_data: { n: 'no-ts' } },
      { row_id: 'c', row_data: { n: 'older', createdAt: '2026-01-01T00:00:00.000Z' } },
      { row_id: 'a', row_data: { n: 'has-ts', createdAt: '2026-01-02T00:00:00.000Z' } }
    ];

    zerodb._localStore = { t: [...rows] };
    const first = (zerodb._localQuery('t', { sort: { createdAt: -1 } }).data || []).map((r) => r.row_data.n);
    zerodb._localStore = { t: [...rows].reverse() };
    const second = (zerodb._localQuery('t', { sort: { createdAt: -1 } }).data || []).map((r) => r.row_data.n);

    expect(first).toEqual(second);
  });
});
