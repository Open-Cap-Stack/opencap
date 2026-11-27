/**
 * Issue #1748 — #1642's resolver reorder in `services/webhookService.js` rested
 * on a premise that was false, and turned a LOUD failure into a SILENT one.
 *
 * #1642 put the business id first, citing:
 *
 *     "Business id first — it is the value the API hands out and the one
 *      `databaseAdapter._resolveById` can look up"
 *
 * `_resolveById` can only look up a business id for a model in
 * `databaseAdapter._businessIdField`, and neither `Webhook` nor
 * `WebhookDelivery` was in that map. So a `WH-…` missed `_id`, missed `row_id`,
 * found no map entry, and resolved to `null` — which since #1452 is
 * `findByIdAndUpdate`'s "matched nothing" answer.
 *
 * BEFORE #1642 these sites passed `undefined` and the #818 guard THREW, which
 * is visible in a log. AFTER it they passed a well-formed id and silently wrote
 * nothing. That is the #1666/#1007 trap: a fix that looks right and is worse.
 *
 * TWO DISJOINT SETS OF CALL SITES, TWO DIFFERENT FIXES.
 *
 *   Category A — six sites pass `webhookKey(row)` / `deliveryKey(row)` on an
 *   adapter-read row. Fixed by the resolver REORDER (row_id first).
 *
 *   Category B — five handlers (`updateWebhook`, `rotateSecret`,
 *   `pauseWebhook`, `resumeWebhook`, `deleteWebhook`) take the id straight from
 *   `req.params.id`, i.e. a client-supplied `WH-…` with no row to read a
 *   `row_id` off. Fixed ONLY by the MAP ENTRIES.
 *
 * Neither change alone is sufficient, and the tests below say which is which so
 * a future reader cannot conclude one covered everything.
 *
 * WHY THE ADAPTER IS REAL HERE. The defect only exists in the row shape the
 * real adapter returns and in the real `_resolveById` cascade. A suite that
 * mocks `databaseAdapter` cannot reproduce it — the trap recorded on #1650,
 * #1657, #1666 and #1708. Only `zerodbService`'s transport is faked.
 */

process.env.ENABLE_ZERODB = 'true';
process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';
process.env.AINATIVE_API_TOKEN = process.env.AINATIVE_API_TOKEN || 'guard-test-token';
process.env.ZERODB_API_KEY = process.env.ZERODB_API_KEY || 'guard-test-token';

jest.mock('../../services/zerodbService', () => ({
  initialize: jest.fn(async () => true),
  isInitialized: jest.fn(() => true),
  queryTable: jest.fn(),
  queryRows: jest.fn(),
  updateRows: jest.fn(),
  deleteRows: jest.fn(),
  insertRow: jest.fn(),
  createTable: jest.fn(async () => ({})),
}));

const zerodbService = require('../../services/zerodbService');
const databaseAdapter = require('../../services/databaseAdapter');
const webhookService = require('../../services/webhookService');

// ---------------------------------------------------------------------------
// An in-memory ZeroDB answering in the real wire shape. `match` uses `includes`
// on string fields because ZeroDB substring-matches — the behaviour
// `_resolveById`'s exact-match post-filter exists for. An equality-matching
// fake would make the collision case below vacuous.
// ---------------------------------------------------------------------------
const TABLES = {};
let counter = 0;

const match = (row, filter) => Object.entries(filter || {}).every(([k, v]) => {
  if (v === undefined || v === null) return true;
  if (k === 'row_id') return row.row_id === v;
  if (k === '_id') return row.row_data._id === v;
  return String(row.row_data[k] ?? '').includes(String(v));
});

const installFake = () => {
  for (const k of Object.keys(TABLES)) delete TABLES[k];
  counter = 0;

  zerodbService.insertRow.mockImplementation(async (table, doc) => {
    const row_id = `row-${++counter}`;
    (TABLES[table] = TABLES[table] || []).push({ row_id, row_data: { ...doc } });
    return { data: [{ row_id, row_data: { ...doc } }] };
  });
  const read = async (table, filter) => ({
    data: (TABLES[table] || []).filter((r) => match(r, filter)),
  });
  zerodbService.queryRows.mockImplementation((t, f) => read(t, f));
  zerodbService.queryTable.mockImplementation((t, o) => read(t, o?.filter || {}));
  // NOTE the signature: `_updateInZeroDB` calls this as (table, { filter, update }),
  // not positionally. The positional form makes every write a silent no-op while
  // each call still "succeeds" — this family's own failure mode, reproduced
  // inside the harness meant to detect it (recorded on #1696 and #1708).
  zerodbService.updateRows.mockImplementation(async (table, { filter, update }) => {
    let modified_count = 0;
    (TABLES[table] || []).forEach((r) => {
      if (match(r, filter)) { Object.assign(r.row_data, update); modified_count += 1; }
    });
    return { modified_count };
  });
  zerodbService.deleteRows.mockImplementation(async (table, { filter }) => {
    const before = (TABLES[table] || []).length;
    TABLES[table] = (TABLES[table] || []).filter((r) => !match(r, filter));
    return { deleted_count: before - TABLES[table].length };
  });

  databaseAdapter._ensureInitialized = async () => {};
  databaseAdapter._findInZeroDB = async (table, filter) =>
    (TABLES[table] || []).filter((r) => match(r, filter))
      .map((r) => ({ ...r.row_data, row_id: r.row_id }));
};

const WEBHOOKS = () => TABLES[databaseAdapter._modelToTableName('Webhook')] || [];
const DELIVERIES = () => TABLES[databaseAdapter._modelToTableName('WebhookDelivery')] || [];

describe('#1748 webhook rows are addressed by an id that actually resolves', () => {
  beforeEach(installFake);

  const makeWebhook = (overrides = {}) => databaseAdapter.create('Webhook', {
    webhookId: 'WH-ABCD1234',
    companyId: 'COMP-OWN',
    url: 'https://example.test/hook',
    events: ['safe.created'],
    status: 'active',
    failureCount: 0,
    isActive: true,
    ...overrides,
  });

  // -------------------------------------------------------------------------
  // The premise #1642 relied on. Pinning it means the resolver's correctness
  // argument lives in an assertion rather than only in a comment — which is
  // precisely how this regression survived review.
  // -------------------------------------------------------------------------
  describe('the premise the broken ordering rested on', () => {
    it('Webhook IS now in _businessIdField, so a WH- id resolves', async () => {
      await makeWebhook();
      expect(databaseAdapter._businessIdField('Webhook')).toBe('webhookId');
      await expect(databaseAdapter._resolveById('Webhook', 'WH-ABCD1234'))
        .resolves.not.toBeNull();
    });

    it('WebhookDelivery resolves by its OWN id, never its parent webhook id', async () => {
      // A delivery carries both. Mapping it to `webhookId` would address a
      // delivery by its parent and update the wrong record — worse than not
      // resolving. This is why there are two resolvers and two map entries.
      expect(databaseAdapter._businessIdField('WebhookDelivery')).toBe('deliveryId');
      await databaseAdapter.create('WebhookDelivery', {
        deliveryId: 'DEL-11112222',
        webhookId: 'WH-ABCD1234',
        status: 'failed',
        attempts: 1,
      });
      const byParent = await databaseAdapter._resolveById('WebhookDelivery', 'WH-ABCD1234');
      expect(byParent).toBeNull();
    });

    it('a row from databaseAdapter.create has row_id and no _id', async () => {
      const row = await makeWebhook();
      expect(row.row_id).toBeDefined();
      expect(row._id).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // CATEGORY A — the resolver reorder. These fail if webhookKey/deliveryKey go
  // back to business-id-first, EVEN WITH the map entries present, because
  // row_id-first is what makes the resolver independent of the map.
  // -------------------------------------------------------------------------
  describe('Category A: webhookKey/deliveryKey prefer row_id (the reorder)', () => {
    it('webhookKey returns the row_id, not the WH- business id', async () => {
      const row = await makeWebhook();
      expect(webhookService.webhookKey(row)).toBe(row.row_id);
      expect(webhookService.webhookKey(row)).not.toBe('WH-ABCD1234');
    });

    it('deliveryKey returns the row_id, not the DEL- business id', async () => {
      const row = await databaseAdapter.create('WebhookDelivery', {
        deliveryId: 'DEL-11112222', webhookId: 'WH-ABCD1234', status: 'pending', attempts: 0,
      });
      expect(webhookService.deliveryKey(row)).toBe(row.row_id);
      expect(webhookService.deliveryKey(row)).not.toBe('DEL-11112222');
    });

    it('a write through webhookKey actually lands on the stored row', async () => {
      const row = await makeWebhook();
      const result = await databaseAdapter.findByIdAndUpdate(
        'Webhook', webhookService.webhookKey(row), { failureCount: 7 }
      );
      expect(result).not.toBeNull();        // pre-fix: null, the silent no-op
      expect(WEBHOOKS()[0].row_data.failureCount).toBe(7);
    });

    it('a write through deliveryKey actually lands on the stored row', async () => {
      const row = await databaseAdapter.create('WebhookDelivery', {
        deliveryId: 'DEL-11112222', webhookId: 'WH-ABCD1234', status: 'failed', attempts: 1,
      });
      const result = await databaseAdapter.findByIdAndUpdate(
        'WebhookDelivery', webhookService.deliveryKey(row), { status: 'success' }
      );
      expect(result).not.toBeNull();
      expect(DELIVERIES()[0].row_data.status).toBe('success');
    });

    it('still resolves a hand-built object that has ONLY the business id', async () => {
      // The business id is kept as a fallback, not dropped. A caller that
      // constructs an object from a client-supplied id must still work.
      await makeWebhook();
      expect(webhookService.webhookKey({ webhookId: 'WH-ABCD1234' })).toBe('WH-ABCD1234');
      const result = await databaseAdapter.findByIdAndUpdate(
        'Webhook', webhookService.webhookKey({ webhookId: 'WH-ABCD1234' }), { failureCount: 3 }
      );
      expect(result).not.toBeNull();
      expect(WEBHOOKS()[0].row_data.failureCount).toBe(3);
    });

    it('returns null for an object carrying no id at all', () => {
      expect(webhookService.webhookKey({})).toBeNull();
      expect(webhookService.webhookKey(undefined)).toBeNull();
      expect(webhookService.deliveryKey({})).toBeNull();
    });
  });

  // -------------------------------------------------------------------------
  // CATEGORY B — the map entries. These fail if the map entries are removed,
  // EVEN WITH the reorder present, because there is no row to read a row_id
  // from: the id arrives as req.params.id.
  // -------------------------------------------------------------------------
  describe('Category B: handlers taking a client-supplied WH- id (the map entries)', () => {
    it('pauseWebhook persists the status when given the WH- id the API hands out', async () => {
      await makeWebhook();
      const result = await webhookService.pauseWebhook('WH-ABCD1234', 'COMP-OWN');

      expect(result).not.toBeNull();     // pre-fix: null, status never changed
      expect(WEBHOOKS()[0].row_data.status).toBe('paused');
    });

    it('resumeWebhook persists the status and clears failureCount', async () => {
      await makeWebhook({ status: 'paused', failureCount: 4 });
      const result = await webhookService.resumeWebhook('WH-ABCD1234', 'COMP-OWN');

      expect(result).not.toBeNull();
      expect(WEBHOOKS()[0].row_data.status).toBe('active');
      expect(WEBHOOKS()[0].row_data.failureCount).toBe(0);
    });

    it('deleteWebhook actually removes the row', async () => {
      await makeWebhook();
      await webhookService.deleteWebhook('WH-ABCD1234', 'COMP-OWN');
      expect(WEBHOOKS()).toHaveLength(0);
    });

    it('still works when given the internal row_id instead', async () => {
      const row = await makeWebhook();
      const result = await webhookService.pauseWebhook(row.row_id, 'COMP-OWN');
      expect(result).not.toBeNull();
      expect(WEBHOOKS()[0].row_data.status).toBe('paused');
    });
  });

  // -------------------------------------------------------------------------
  // The tenancy and safety properties earlier issues established must survive.
  // An id-resolution fix that widened the tenant boundary would be a far worse
  // bug than the one being fixed.
  // -------------------------------------------------------------------------
  describe('tenancy and safety properties are preserved', () => {
    it('refuses to pause another company\'s webhook (#1063)', async () => {
      await makeWebhook();
      const result = await webhookService.pauseWebhook('WH-ABCD1234', 'COMP-OTHER');

      expect(result).toBeNull();
      expect(WEBHOOKS()[0].row_data.status).toBe('active');
    });

    it('refuses to delete another company\'s webhook', async () => {
      await makeWebhook();
      await webhookService.deleteWebhook('WH-ABCD1234', 'COMP-OTHER');
      expect(WEBHOOKS()).toHaveLength(1);
    });

    it('a sibling tenant id does not resolve via substring match (#979)', async () => {
      // ZeroDB substring-matches, and `COMP-OWN` is a prefix of `COMP-OWNER`.
      await makeWebhook({ webhookId: 'WH-ABCD1234', companyId: 'COMP-OWNER' });
      const result = await webhookService.pauseWebhook('WH-ABCD1234', 'COMP-OWN');
      expect(result).toBeNull();
      expect(WEBHOOKS()[0].row_data.status).toBe('active');
    });

    it('a PREFIX of a real WH- id does not resolve to its longer sibling', async () => {
      await makeWebhook();
      const found = await databaseAdapter._resolveById('Webhook', 'WH-ABCD123');
      expect(found).toBeNull();
    });

    it('a falsy id is still refused outright (#818)', async () => {
      await expect(databaseAdapter.findByIdAndUpdate('Webhook', undefined, { status: 'paused' }))
        .rejects.toThrow(/no id/i);
    });
  });

  // -------------------------------------------------------------------------
  // Anti-vacuity (#1635).
  // -------------------------------------------------------------------------
  describe('anti-vacuity', () => {
    it('the fake stores rows and the writes are observable', async () => {
      const row = await makeWebhook();
      expect(WEBHOOKS()).toHaveLength(1);
      expect(row.row_id).toMatch(/^row-/);
      await databaseAdapter.findByIdAndUpdate('Webhook', row.row_id, { failureCount: 99 });
      expect(WEBHOOKS()[0].row_data.failureCount).toBe(99);
    });

    it('the business id is genuinely different from the row_id', async () => {
      const row = await makeWebhook();
      expect(row.webhookId).not.toBe(row.row_id);
    });
  });
});
