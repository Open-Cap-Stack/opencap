'use strict';

/**
 * Issue #1748 follow-up — `Investor` resolves by the business id it hands out.
 *
 * `models/Investor.js` mints `inv_<uuid>` and the investor API returns that
 * `investorId` to clients. But `Investor` was not in
 * `databaseAdapter._businessIdField`, so `findById('Investor', 'inv_…')` tried
 * `_id`, then `row_id`, then gave up, and every `/investors/:id` handler
 * (`resolveInvestorRow`, controllers/investorController.js) answered 404 on the
 * only id the API advertises. It was ledgered in
 * tests/security/businessIdResolutionGuard.test.js as "GENUINE, NEEDS SEPARATE
 * TRIAGE" and held back until #1894 put a row-type check in front of it.
 *
 * WHY IT IS SAFE NOW. `Investor` shares the `stakeholders` table with
 * `Stakeholder` (#1626). A business-id resolution by `investorId` can only
 * return a row whose `investorId` equals the id, and `isInvestorRow` keys on
 * exactly that field's presence, so it cannot surface a stakeholder row. And
 * #1894's `resolveInvestorRow` still type-checks and tenancy-checks every
 * resolved row before any read or write. Both are pinned below.
 *
 * Drives the REAL adapter and controller against a row store, the harness
 * tests/security/unmappedBusinessIdWrites.test.js uses for the other map
 * entries.
 */

const path = require('path');

// tests/setup.js mocks zerodbService repo-wide; this suite needs the real one.
jest.unmock('../../services/zerodbService');

const REPO = path.join(__dirname, '../..');

const MY_CO = 'COMP-MINE';
const OTHER_CO = 'COMP-OTHER';
const FOUNDER = { userId: 'u-f', role: 'founder', companyId: MY_CO };

const makeStore = () => {
  const rows = new Map();
  const writes = [];
  return {
    rows,
    writes,
    add(rowId, data) {
      rows.set(rowId, { row_id: rowId, row_data: { ...data } });
    },
    data(rowId) {
      return rows.get(rowId)?.row_data;
    },
    install(zerodb) {
      zerodb.useLocalFallback = false;
      zerodb.projectId = 'guard-proj';
      zerodb._ensureInitialized = async () => {};
      zerodb.initialize = async () => {};

      zerodb.queryTable = async (_t, o = {}) => {
        const f = o.filter || {};
        const matched = [...rows.values()].filter((r) =>
          Object.entries(f).every(([k, v]) =>
            (k === 'row_id' ? r.row_id === v : r.row_data[k] === v)));
        const skip = o.skip || 0;
        return { data: matched.slice(skip, skip + (o.limit || 100)), total: matched.length };
      };
      zerodb.queryRows = zerodb.queryTable;

      // Mirrors the real fast path: ONLY a row_id filter can write.
      zerodb.updateRows = async (_t, o) => {
        const f = o.filter || {};
        writes.push({ op: 'update', filter: f });
        if (f.row_id && rows.has(f.row_id)) {
          Object.assign(rows.get(f.row_id).row_data, o.update);
          return { modified_count: 1, matched_count: 1 };
        }
        return { modified_count: 0, matched_count: 0 };
      };
      zerodb.deleteRows = async (_t, o) => {
        const f = o.filter || {};
        writes.push({ op: 'delete', filter: f });
        return rows.delete(f.row_id) ? { deleted_count: 1 } : { deleted_count: 0 };
      };
    }
  };
};

const seeded = () => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const store = makeStore();
  store.install(zerodb);

  store.add('zrow_inv', {
    investorId: 'inv_1111-aaaa', _type: 'investor', companyId: MY_CO,
    investmentAmount: 250000, equityPercentage: 2.5, investorType: 'angel'
  });
  store.add('zrow_other', {
    investorId: 'inv_2222-bbbb', _type: 'investor', companyId: OTHER_CO,
    investorType: 'angel'
  });
  // A Stakeholder row in the SAME physical table (#1626). No investorId.
  store.add('zrow_stk', {
    stakeholderId: 'STK-001', companyId: MY_CO, name: 'Jane Founder', sharesOwned: 4000000
  });

  // eslint-disable-next-line global-require
  const adapter = require(path.join(REPO, 'services/databaseAdapter'));
  adapter.initialized = true;
  // eslint-disable-next-line global-require
  const controller = require(path.join(REPO, 'controllers/investorController'));
  return { adapter, controller, store };
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

const call = async (controller, handler, id, body = {}, user = FOUNDER) => {
  const res = mkRes();
  await controller[handler]({ params: { id }, user, body, query: {} }, res);
  return res;
};

const VALID_UPDATE = {
  investorId: 'inv_1111-aaaa',
  investmentAmount: 300000,
  equityPercentage: 3,
  investorType: 'angel',
  relatedFundraisingRound: 'Series A'
};

describe('#1748 Investor resolves by the inv_ id the API hands out', () => {
  it('maps Investor to its own investorId', () => {
    const { adapter } = seeded();
    expect(adapter._businessIdField('Investor')).toBe('investorId');
  });

  it('findById resolves an inv_ id to the investor row', async () => {
    const { adapter } = seeded();
    const row = await adapter.findById('Investor', 'inv_1111-aaaa');
    expect(row && row.row_id).toBe('zrow_inv');
  });

  it('GET /investors/:id answers 200 for the inv_ id', async () => {
    const { controller } = seeded();
    const res = await call(controller, 'getInvestorById', 'inv_1111-aaaa');
    expect(res.statusCode).toBe(200);
    expect(res.body.investor.investorId).toBe('inv_1111-aaaa');
  });

  it('PUT /investors/:id by inv_ id writes the resolved row, by its row_id', async () => {
    const { controller, store } = seeded();
    const res = await call(controller, 'updateInvestor', 'inv_1111-aaaa', VALID_UPDATE);

    expect(res.statusCode).toBe(200);
    expect(store.data('zrow_inv').investmentAmount).toBe(300000);
    // The write addresses the row the guard approved, by that row's key, and
    // never by the raw path param (#1894's "resolved by one id, written by
    // another" rule, previously applied only to the delete).
    // (The adapter itself probes `_id` before `row_id` with the SAME key;
    // that is its documented order, not a second spelling.)
    const updates = store.writes.filter((w) => w.op === 'update');
    expect(JSON.stringify(updates)).not.toContain('inv_1111-aaaa');
    expect(updates.every((w) => Object.values(w.filter)[0] === 'zrow_inv')).toBe(true);
  });

  it('DELETE /investors/:id by inv_ id deletes the resolved row by its row_id', async () => {
    // The divergence case tests/security/investorRowTypeGuard.test.js said
    // could not be written while Investor had one resolvable spelling.
    const { controller, store } = seeded();
    const res = await call(controller, 'deleteInvestor', 'inv_1111-aaaa');

    expect(res.statusCode).toBe(200);
    expect(store.rows.has('zrow_inv')).toBe(false);
    const deletes = store.writes.filter((w) => w.op === 'delete');
    expect(JSON.stringify(deletes)).not.toContain('inv_1111-aaaa');
    expect(deletes.every((w) => Object.values(w.filter)[0] === 'zrow_inv')).toBe(true);
  });
});

describe('#1748 the #1894 and #1071 guards still hold on the new resolution path', () => {
  it('another tenant\'s inv_ id resolves but is still refused, with no write', async () => {
    const { controller, store } = seeded();

    expect((await call(controller, 'getInvestorById', 'inv_2222-bbbb')).statusCode).toBe(404);
    expect((await call(controller, 'updateInvestor', 'inv_2222-bbbb', VALID_UPDATE)).statusCode).toBe(404);
    expect((await call(controller, 'deleteInvestor', 'inv_2222-bbbb')).statusCode).toBe(404);
    expect(store.writes).toEqual([]);
    expect(store.rows.has('zrow_other')).toBe(true);
  });

  it('a stakeholder\'s business id cannot reach an investor handler', async () => {
    const { controller, store } = seeded();
    const res = await call(controller, 'deleteInvestor', 'STK-001');

    expect(res.statusCode).toBe(404);
    expect(store.rows.has('zrow_stk')).toBe(true);
  });

  it('a stakeholder row_id is still refused by the type check (#1894)', async () => {
    const { controller, store } = seeded();
    const res = await call(controller, 'deleteInvestor', 'zrow_stk');

    expect(res.statusCode).toBe(404);
    expect(store.writes).toEqual([]);
  });

  it('the row_id spelling still works', async () => {
    const { controller } = seeded();
    const res = await call(controller, 'getInvestorById', 'zrow_inv');
    expect(res.statusCode).toBe(200);
  });
});
