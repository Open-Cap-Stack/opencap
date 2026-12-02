'use strict';

/**
 * Follow-up to #2159: Investor and SecurityAudit row-type predicates identify
 * the row type POSITIVELY instead of by key presence alone.
 *
 * #2133 registered `isInvestorRow` / `isSecurityAuditRow` as write guards, but
 * both only checked that `investorId` / `eventId` was PRESENT. The sibling rows
 * in the same physical table can carry those keys:
 *
 *   stakeholders  controllers/stakeholderController.js createStakeholder passes
 *                 `{ ...req.body }` to Stakeholder.create, which spreads it, so
 *                 a stakeholder row can carry `investorId`.
 *   audit_logs    controllers/activityController.js createActivity writes
 *                 `{ ...stripTenancyFields(req.body), companyId }`, so an
 *                 activity row can carry `eventId`.
 *
 * Either row then passed the other model's guard on every write seam.
 *
 * THE PREDICATES
 *
 *   SecurityAudit  eventId && _type === 'security_audit'
 *                  Every persisted audit row is written by SecurityAudit.create,
 *                  which stamps `_type` AFTER `...data` (so a caller cannot
 *                  override it). Rows were only persisted at all from #1243
 *                  (middleware/securityAuditLogger -> model.create), and the
 *                  stamp predates that (68644e3b). No unstamped audit rows.
 *
 *   Investor       investorId && (_type === 'investor'
 *                                 || (_type absent && !stakeholderId))
 *                  Unstamped investor rows DO exist and are still being
 *                  written: investorController.createInvestor and the bulk
 *                  import call `databaseAdapter.create('Investor', {...})`,
 *                  which bypasses Investor.create and writes no `_type`. Those
 *                  rows never carry `stakeholderId`, while every row
 *                  Stakeholder.create writes does. So an unstamped row is an
 *                  investor only if it lacks the stakeholder-only marker.
 *
 * Positive identification is only meaningful if the sibling writers cannot
 * forge the stamp, so `_type` is also stripped from client input on
 * Stakeholder.create, stakeholderController.updateStakeholder, and
 * activityController create/update.
 */

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Stubs the TRANSPORT, not the model, so what is under test is the base class's
 * own write-path resolution. Same harness as
 * tests/security/shareClassWriteGuard.test.js and
 * tests/security/writePathRowTypeGuard.test.js.
 *
 * The stub returns the same rows for ANY query, which is the honest model of
 * ZeroDB here: it cannot filter inside `row_data`, so a `{ companyId }` or
 * `{ _type }` term does not narrow anything.
 */
const withStubbedTransport = async (rows, fn) => {
  jest.resetModules();
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const base = require(path.join(REPO, 'models/base/ZeroDBModel'));

  const writes = [];
  const original = {};

  for (const method of ['queryTable', 'queryRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async () => ({ rows: typeof rows === 'function' ? rows() : rows });
    }
  }
  for (const method of ['deleteRowById', 'deleteRows', 'updateRows', 'updateRowById', 'insertRows']) {
    if (typeof zerodb[method] === 'function') {
      original[method] = zerodb[method];
      zerodb[method] = async (table, ...args) => {
        writes.push({ method, table, args });
        return { ok: true, updated: 1, deleted: 1 };
      };
    }
  }

  original._withRetry = zerodb._withRetry;
  zerodb._withRetry = async (f) => f();
  original.client = zerodb.client;
  original.projectId = zerodb.projectId;
  zerodb.projectId = zerodb.projectId || 'proj-test';
  zerodb.client = {
    put: async (url, body) => {
      writes.push({ method: 'client.put', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    },
    patch: async (url, body) => {
      writes.push({ method: 'client.patch', table: 'rows', args: [String(url).split('/rows/')[1], body] });
      return { data: { ok: true } };
    }
  };

  const realEnsure = base.ZeroDBModel.prototype._ensureInitialized;
  base.ZeroDBModel.prototype._ensureInitialized = async function stubEnsure() {
    this._initialized = true;
  };

  try {
    const result = await fn({ base, zerodb, writes });
    return { writes, result };
  } finally {
    base.ZeroDBModel.prototype._ensureInitialized = realEnsure;
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
  }
};

const COMPANY = 'COMP-1675';

/** Every row id any write method touched, whatever transport it used. */
const touched = (writes) => writes.map((w) => JSON.stringify(w.args)).join('\n');

const load = (name) => require(path.join(REPO, 'models', name));


/**
 * The shared shape of every model's cases. `own` is a genuine, UNSTAMPED
 * (legacy-shaped) row of the model under test; `foreign` are rows other models
 * write into the same table, including one carrying this model's key field.
 * `key` is a filter on that key field that the foreign impostor also matches.
 */
const describeGuardedModel = ({ title, model, own, foreign, impostor, key, idOf = (r) => r._id }) => {
  const ownRowId = own().row_id;

  describe(title, () => {
    describe('refusals', () => {
      it(`deleteOne(${JSON.stringify(key)}) does not delete a sibling row carrying the same key`, async () => {
        const { writes, result } = await withStubbedTransport([impostor()], async () => (
          load(model).deleteOne(key)
        ));
        expect(writes).toHaveLength(0);
        expect(result.deletedCount || result.deleted_count || 0).toBe(0);
      });

      it('updateOne does not write a sibling row carrying the same key', async () => {
        const { writes } = await withStubbedTransport([impostor()], async () => (
          load(model).updateOne(key, { $set: { notes: 'x' } })
        ));
        expect(writes).toHaveLength(0);
      });

      it('deleteMany over a shared filter deletes ONLY this model\'s rows', async () => {
        const { writes } = await withStubbedTransport(
          [...foreign(), impostor(), own()],
          async () => load(model).deleteMany({ companyId: COMPANY })
        );
        const t = touched(writes);
        expect(t).toContain(ownRowId);
        for (const r of [...foreign(), impostor()]) expect(t).not.toContain(r.row_id);
      });

      it('updateMany over a shared filter writes ONLY this model\'s rows', async () => {
        const { writes } = await withStubbedTransport(
          [...foreign(), impostor(), own()],
          async () => load(model).updateMany({ companyId: COMPANY }, { $set: { notes: 'x' } })
        );
        const t = touched(writes);
        expect(t).toContain(ownRowId);
        for (const r of [...foreign(), impostor()]) expect(t).not.toContain(r.row_id);
      });

      it('findByIdAndDelete does not delete a sibling row by its id', async () => {
        const target = foreign()[0];
        const { writes } = await withStubbedTransport([target], async () => (
          load(model).findByIdAndDelete(idOf(target))
        ));
        expect(writes).toHaveLength(0);
      });

      it('findByIdAndDelete does not delete a sibling row by its row_id', async () => {
        const target = foreign()[0];
        const { writes } = await withStubbedTransport([target], async () => (
          load(model).findByIdAndDelete(target.row_id)
        ));
        expect(writes).toHaveLength(0);
      });

      it('findOneAndDelete does not delete a sibling row carrying the same key', async () => {
        const { writes } = await withStubbedTransport([impostor()], async () => (
          load(model).findOneAndDelete(key)
        ));
        expect(writes).toHaveLength(0);
      });

      it('findOneAndUpdate does not write a sibling row carrying the same key', async () => {
        const { writes } = await withStubbedTransport([impostor()], async () => (
          load(model).findOneAndUpdate(key, { $set: { notes: 'x' } })
        ));
        expect(writes).toHaveLength(0);
      });

      it('findByIdAndUpdate does not write a sibling row by its id', async () => {
        const target = foreign()[0];
        const { writes } = await withStubbedTransport([target], async () => (
          load(model).findByIdAndUpdate(idOf(target), { $set: { notes: 'x' } })
        ));
        expect(writes).toHaveLength(0);
      });

      it('save does not overwrite a sibling row sharing its _id', async () => {
        const target = foreign()[0];
        const { writes } = await withStubbedTransport([target], async () => (
          load(model).save({ _id: target._id, notes: 'x' })
        ));
        expect(touched(writes)).not.toContain(target.row_id);
      });
    });

    describe('availability — the model\'s own legacy rows stay writable', () => {
      it('deleteOne skips the sibling and deletes the genuine row behind it', async () => {
        const { writes } = await withStubbedTransport([impostor(), own()], async () => (
          load(model).deleteOne(key)
        ));
        expect(touched(writes)).toContain(ownRowId);
        expect(touched(writes)).not.toContain(impostor().row_id);
      });

      it('updateOne skips the sibling and writes the genuine row behind it', async () => {
        const { writes } = await withStubbedTransport([impostor(), own()], async () => (
          load(model).updateOne(key, { $set: { notes: 'x' } })
        ));
        expect(touched(writes)).toContain(ownRowId);
        expect(touched(writes)).not.toContain(impostor().row_id);
      });

      it('findByIdAndDelete still deletes a genuine row', async () => {
        const { writes } = await withStubbedTransport([own()], async () => (
          load(model).findByIdAndDelete(ownRowId)
        ));
        expect(touched(writes)).toContain(ownRowId);
      });

      it('findOneAndUpdate still writes a genuine row', async () => {
        const { writes } = await withStubbedTransport([own()], async () => (
          load(model).findOneAndUpdate(key, { $set: { notes: 'x' } })
        ));
        expect(touched(writes)).toContain(ownRowId);
      });
    });

    describe('reads use the same predicate, so the two sides cannot drift', () => {
      it('findOne skips the sibling carrying the same key', async () => {
        const { result } = await withStubbedTransport([impostor(), own()], async () => (
          load(model).findOne(key)
        ));
        expect(result && result.row_id).toBe(ownRowId);
      });

      it('find returns only this model\'s rows', async () => {
        const { result } = await withStubbedTransport(
          [...foreign(), impostor(), own()],
          async () => load(model).find({ companyId: COMPANY })
        );
        expect(result.map((r) => r.row_id)).toEqual([ownRowId]);
      });
    });
  });
};

// ---------------------------------------------------------------- stakeholders

/** A row as Stakeholder.create writes it: stakeholderId stamped, no `_type`. */
const stakeholderRow = (extra = {}) => ({
  _id: 'id-sh', stakeholderId: 'stakeholder_aaa', companyId: COMPANY, name: 'Ada',
  email: 'ada@x.io', role: 'founder', status: 'active', totalGrantedShares: '0',
  equityGrantIds: [], tags: [], row_id: 'row-stakeholder', ...extra
});

/**
 * The impostor: a stakeholder created through POST /stakeholders with an
 * `investorId` in the body. Same shape as above plus the colliding key.
 */
const stakeholderCarryingInvestorId = () => stakeholderRow({
  _id: 'id-sh-inv', stakeholderId: 'stakeholder_bbb', investorId: 'inv_1', row_id: 'row-stakeholder-inv'
});

describeGuardedModel({
  title: 'Investor, stamped row (Investor.create) vs a stakeholder carrying investorId',
  model: 'Investor',
  key: { investorId: 'inv_1' },
  own: () => ({
    _id: 'id-inv', investorId: 'inv_1', companyId: COMPANY, name: 'Fund I',
    investorType: 'venture_capital', entityType: 'individual', totalInvested: '0',
    _type: 'investor', row_id: 'row-investor'
  }),
  foreign: () => [stakeholderRow()],
  impostor: stakeholderCarryingInvestorId
});

describeGuardedModel({
  title: 'Investor, UNSTAMPED row (investorController.createInvestor) vs a stakeholder carrying investorId',
  model: 'Investor',
  key: { investorId: 'inv_1' },
  // Exactly the keys createInvestor passes to databaseAdapter.create('Investor').
  own: () => ({
    _id: 'id-inv-legacy', investorId: 'inv_1', investmentAmount: '50000', equityPercentage: '5',
    investorType: 'venture_capital', relatedFundraisingRound: 'round_1', companyId: COMPANY,
    row_id: 'row-investor-legacy'
  }),
  foreign: () => [stakeholderRow()],
  impostor: stakeholderCarryingInvestorId
});

// ------------------------------------------------------------------ audit_logs

/** An activity row as activityController.createActivity writes it. */
const activityRow = (extra = {}) => ({
  _id: 'id-act', activityId: 'activity_aaa', companyId: COMPANY, activityType: 'DocumentUpload',
  description: 'Uploaded deck', userInvolved: 'u1', timestamp: '2026-01-01T00:00:00.000Z',
  row_id: 'row-activity', ...extra
});

describeGuardedModel({
  title: 'SecurityAudit vs an activity carrying eventId (and activityId)',
  model: 'SecurityAudit',
  key: { eventId: 'EVT-1' },
  own: () => ({
    _id: 'id-evt', eventId: 'EVT-1', eventType: 'login_failure', level: 'warning',
    companyId: COMPANY, timestamp: '2026-01-01T00:00:00.000Z', environment: 'production',
    reviewed: false, tags: [], riskScore: '40', _type: 'security_audit', row_id: 'row-audit'
  }),
  foreign: () => [activityRow()],
  impostor: () => activityRow({ _id: 'id-act-evt', eventId: 'EVT-1', row_id: 'row-activity-evt' })
});

describeGuardedModel({
  title: 'SecurityAudit vs an activity carrying eventId and NO activityId',
  model: 'SecurityAudit',
  key: { eventId: 'EVT-1' },
  own: () => ({
    _id: 'id-evt', eventId: 'EVT-1', eventType: 'login_failure', level: 'warning',
    companyId: COMPANY, timestamp: '2026-01-01T00:00:00.000Z', _type: 'security_audit',
    row_id: 'row-audit'
  }),
  foreign: () => [activityRow()],
  // databaseAdapter.create does not generate an activityId, so a body that
  // omits one yields a row with neither activityId nor `_type`.
  impostor: () => {
    const r = activityRow({ _id: 'id-act-noid', eventId: 'EVT-1', row_id: 'row-activity-noid' });
    delete r.activityId;
    return r;
  }
});

// ------------------------------------------------------- the predicates direct

describe('predicate edge cases', () => {
  const { isInvestorRow } = jest.requireActual('../../models/Investor');
  const { isSecurityAuditRow } = jest.requireActual('../../models/SecurityAudit');

  it('an investor linked to a stakeholder (Investor.create with stakeholderId) is an investor', () => {
    expect(isInvestorRow({ investorId: 'inv_1', stakeholderId: 'stakeholder_aaa', _type: 'investor' })).toBe(true);
  });
  it('an unstamped row with a stakeholder marker is not an investor', () => {
    expect(isInvestorRow({ investorId: 'inv_1', stakeholderId: 'stakeholder_aaa' })).toBe(false);
  });
  it('a row stamped as some other type is not an investor', () => {
    expect(isInvestorRow({ investorId: 'inv_1', _type: 'spv_investor' })).toBe(false);
  });
  it('an unstamped audit-shaped row is not a security audit', () => {
    expect(isSecurityAuditRow({ eventId: 'EVT-1', eventType: 'login_failure' })).toBe(false);
  });
  it('a stamped audit row about an activity is still a security audit', () => {
    expect(isSecurityAuditRow({ eventId: 'EVT-1', activityId: 'activity_aaa', _type: 'security_audit' })).toBe(true);
  });
});

// ------------------------------------------------ the stamp cannot be forged

describe('client input cannot forge the discriminator', () => {
  it('Stakeholder.create drops a caller-supplied _type', async () => {
    const inserted = [];
    await withStubbedTransport([], async ({ zerodb, base }) => {
      const realInsert = zerodb.insertRow;
      zerodb.insertRow = async (table, row) => { inserted.push(row); return { rows: [{ ...row, row_id: 'r1' }] }; };
      try {
        await load('Stakeholder').create({
          name: 'Mallory', email: 'm@x.io', role: 'investor', companyId: COMPANY,
          investorId: 'inv_1', _type: 'investor'
        });
      } finally { zerodb.insertRow = realInsert; }
    });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).not.toHaveProperty('_type');
    expect(inserted[0].stakeholderId).toBeTruthy();
    expect(jest.requireActual('../../models/Investor').isInvestorRow(inserted[0])).toBe(false);
  });

  const mockRes = () => {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    res.send = jest.fn(() => res);
    return res;
  };

  describe('controllers', () => {
    beforeEach(() => jest.resetModules());

    it('stakeholderController.updateStakeholderById does not pass _type through', async () => {
      jest.doMock('../../models/Stakeholder', () => {
        const row = stakeholderRow();
        return {
          findOne: jest.fn(async () => row),
          findById: jest.fn(async () => row),
          findByStakeholderId: jest.fn(async () => row),
          findOneAndUpdate: jest.fn(async (q, u) => ({ ...row, ...(u.$set || u) })),
          findByIdAndUpdate: jest.fn(async (q, u) => ({ ...row, ...(u.$set || u) })),
          isStakeholderRow: () => true,
          STAKEHOLDER_ROLES: ['founder', 'investor'],
          STAKEHOLDER_TYPES: [],
        };
      });
      const Stakeholder = require('../../models/Stakeholder');
      const ctrl = require('../../controllers/stakeholderController');
      const req = {
        params: { id: 'stakeholder_aaa' },
        body: { name: 'Ada L', _type: 'investor', investorId: 'inv_1' },
        user: { userId: 'u1', role: 'admin', companyId: COMPANY },
        companyId: COMPANY,
      };
      await ctrl.updateStakeholderById(req, mockRes());
      const calls = [...Stakeholder.findOneAndUpdate.mock.calls, ...Stakeholder.findByIdAndUpdate.mock.calls];
      expect(calls.length).toBeGreaterThan(0);
      for (const [, update] of calls) {
        expect(update.$set || update).not.toHaveProperty('_type');
      }
    });

    const activityAdapter = () => {
      jest.doMock('../../services/databaseAdapter', () => ({
        create: jest.fn(async (m, d) => ({ ...d, row_id: 'r1' })),
        findById: jest.fn(async () => activityRow()),
        findOne: jest.fn(async () => activityRow()),
        findByIdAndUpdate: jest.fn(async (m, id, u) => ({ ...activityRow(), ...(u.$set || u) })),
      }));
      return require('../../services/databaseAdapter');
    };

    it('activityController.createActivity does not pass _type through', async () => {
      const adapter = activityAdapter();
      const ctrl = require('../../controllers/activityController');
      await ctrl.createActivity({
        body: { activityType: 'DocumentUpload', description: 'x', eventId: 'EVT-1', _type: 'security_audit' },
        user: { userId: 'u1', role: 'admin', companyId: COMPANY },
      }, mockRes());
      expect(adapter.create).toHaveBeenCalledTimes(1);
      expect(adapter.create.mock.calls[0][1]).not.toHaveProperty('_type');
    });

    it('activityController.updateActivity does not pass _type through', async () => {
      const adapter = activityAdapter();
      const ctrl = require('../../controllers/activityController');
      await ctrl.updateActivity({
        params: { id: 'activity_aaa' },
        body: { description: 'y', _type: 'security_audit', eventId: 'EVT-1' },
        user: { userId: 'u1', role: 'admin', companyId: COMPANY },
      }, mockRes());
      expect(adapter.findByIdAndUpdate).toHaveBeenCalled();
      const update = adapter.findByIdAndUpdate.mock.calls[0][2];
      expect(update.$set || update).not.toHaveProperty('_type');
    });
  });
});
