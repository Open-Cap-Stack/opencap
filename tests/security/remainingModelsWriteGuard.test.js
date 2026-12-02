'use strict';

/**
 * Issue #1675, the last six models in the issue's scope table:
 *
 *   stakeholders  Stakeholder          (shares with Investor)
 *   audit_logs    Activity             (shares with SecurityAudit)
 *   companies     Company              (shares with Migration, integrationModel, investmentTrackerModel)
 *   valuations    Valuation409A        (shares with ValuationPartner)
 *   valuations    ValuationPartner     (shares with Valuation409A)
 *   securities    EquityPlanModel      (shares with ShareClass, SAFE, SAFEConversion)
 *
 * An earlier pass judged the first five "protected by their own write
 * wrappers" and EquityPlanModel "exposes no write methods". Neither holds,
 * and every case below that is marked PRE-FIX FAILED was run against the
 * models as they stood before this change:
 *
 *   - The wrappers on updateMany/deleteMany only check that AT LEAST ONE row
 *     of the model's own type matches, then hand the whole query to the base
 *     seam, which writes EVERY matching row. `Activity.deleteMany({})` with one
 *     activity present deleted every SecurityAudit row in `audit_logs`.
 *   - findOneAndUpdate / findByIdAndUpdate / findOneAndDelete /
 *     findByIdAndDelete are bound straight through to the base instance, and
 *     `save` is inherited through `...baseModel`. None of them saw the guard.
 *   - EquityPlanModel spreads `...baseModel`, so it exports every base write
 *     seam unguarded, and its reads only add an inert `_type` term (ZeroDB
 *     cannot filter inside `row_data`), so its reads leaked too.
 *
 * The predicates have to IDENTIFY the row type, not test one field's
 * presence — the ShareClass lesson (#2142): a SAFE conversion carries
 * `shareClassId`. Here the equivalents are mass-assignment shaped: Investor,
 * SecurityAudit, integrationModel and investmentTrackerModel all build rows as
 * `{ ...data, _type: <stamp> }`, and the valuation / partner update
 * controllers `$set` a request body, so a foreign row can carry this model's
 * key field. Each predicate therefore also refuses a row positively stamped or
 * keyed as a sibling type, while leaving the model's own unstamped legacy rows
 * writable — every positive control below uses an unstamped row for that
 * reason.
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

describeGuardedModel({
  title: 'Stakeholder (stakeholders, shared with Investor)',
  model: 'Stakeholder',
  key: { stakeholderId: 'SH-1' },
  // Legacy shape: models/Stakeholder.js has never written `_type`.
  own: () => ({
    _id: 'id-sh', stakeholderId: 'SH-1', companyId: COMPANY, name: 'Ada', email: 'a@x.io',
    role: 'founder', row_id: 'row-stakeholder'
  }),
  foreign: () => [{
    _id: 'id-inv', investorId: 'INV-1', companyId: COMPANY, name: 'Fund', _type: 'investor',
    row_id: 'row-investor'
  }],
  // models/Investor.js builds `{ ...data, _type: 'investor' }`, so an investor
  // created with a `stakeholderId` (linking it to its stakeholder) carries one.
  impostor: () => ({
    _id: 'id-inv-linked', investorId: 'INV-2', stakeholderId: 'SH-1', companyId: COMPANY,
    _type: 'investor', row_id: 'row-investor-linked'
  })
});

// ------------------------------------------------------------------ audit_logs

describeGuardedModel({
  title: 'Activity (audit_logs, shared with SecurityAudit)',
  model: 'Activity',
  key: { activityId: 'ACT-1' },
  own: () => ({
    _id: 'id-act', activityId: 'ACT-1', companyId: COMPANY, activityType: 'UserLogin',
    userInvolved: 'u1', timestamp: '2026-01-01T00:00:00.000Z', row_id: 'row-activity'
  }),
  foreign: () => [{
    _id: 'id-evt', eventId: 'EVT-1', companyId: COMPANY, eventType: 'login_failed',
    _type: 'security_audit', row_id: 'row-security-audit'
  }],
  // models/SecurityAudit.js builds `{ ...data, _type: 'security_audit' }`, so an
  // audit event ABOUT an activity can carry its activityId.
  impostor: () => ({
    _id: 'id-evt-linked', eventId: 'EVT-2', activityId: 'ACT-1', companyId: COMPANY,
    _type: 'security_audit', row_id: 'row-security-audit-linked'
  })
});

// ------------------------------------------------------------------- companies

describeGuardedModel({
  title: 'Company (companies, shared with Migration / integrationModel / investmentTrackerModel)',
  model: 'Company',
  key: { companyId: COMPANY },
  idOf: (r) => r._id,
  own: () => ({
    _id: 'id-co', companyId: COMPANY, CompanyName: 'Acme', row_id: 'row-company'
  }),
  foreign: () => [
    { _id: 'id-mig', name: '001-initial', applied: true, _type: 'migration', row_id: 'row-migration' },
    { _id: 'id-trk', TrackID: 'TRK-1', Company: 'Acme', _type: 'investment_tracker', row_id: 'row-tracker' }
  ],
  // models/integrationModel.js builds `{ ...data, _type: 'integration_module' }`
  // from a request body, so a module scoped to a company carries `companyId`.
  impostor: () => ({
    _id: 'id-int', IntegrationID: 'INT-1', ToolName: 'Slack', companyId: COMPANY,
    _type: 'integration_module', row_id: 'row-integration'
  })
});

// ------------------------------------------------------------------ valuations

describeGuardedModel({
  title: 'Valuation409A (valuations, shared with ValuationPartner)',
  model: 'Valuation409A',
  key: { valuationId: 'VAL-1' },
  own: () => ({
    _id: 'id-val', valuationId: 'VAL-1', companyId: COMPANY, status: 'requested',
    row_id: 'row-valuation'
  }),
  foreign: () => [{
    _id: 'id-vp', partnerId: 'VP-1', companyId: COMPANY, name: 'Carta Valuations',
    row_id: 'row-partner'
  }],
  // controllers/valuationPartnerController.updatePartner `$set`s the request
  // body minus a deny-list that does not include `valuationId`, so a partner
  // row can be made to carry one.
  impostor: () => ({
    _id: 'id-vp-hybrid', partnerId: 'VP-2', valuationId: 'VAL-1', companyId: COMPANY,
    row_id: 'row-partner-hybrid'
  })
});

describeGuardedModel({
  title: 'ValuationPartner (valuations, shared with Valuation409A)',
  model: 'ValuationPartner',
  key: { partnerId: 'VP-1' },
  own: () => ({
    _id: 'id-vp', partnerId: 'VP-1', companyId: COMPANY, name: 'Carta Valuations',
    row_id: 'row-partner'
  }),
  foreign: () => [{
    _id: 'id-val', valuationId: 'VAL-1', companyId: COMPANY, status: 'requested',
    row_id: 'row-valuation'
  }],
  // controllers/valuation409AController's update `$set`s the request body, and
  // `partnerId` is not stripped, so a valuation row can be made to carry one.
  impostor: () => ({
    _id: 'id-val-hybrid', valuationId: 'VAL-2', partnerId: 'VP-1', companyId: COMPANY,
    row_id: 'row-valuation-hybrid'
  })
});

// ------------------------------------------------------------------ securities

describeGuardedModel({
  title: 'EquityPlanModel (securities, shared with ShareClass / SAFE / SAFEConversion)',
  model: 'EquityPlanModel',
  key: { planId: 'PLAN-1' },
  // EquityPlanModel has stamped `_type: 'equity_plan'` since 68644e3b, the
  // commit that created it on ZeroDB, so its own rows have no unstamped window.
  own: () => ({
    _id: 'id-plan', planId: 'PLAN-1', companyId: COMPANY, planName: 'ESOP', _type: 'equity_plan',
    participants: [], row_id: 'row-plan'
  }),
  foreign: () => [
    { _id: 'id-sc', shareClassId: 'SC-1', companyId: COMPANY, name: 'Common', row_id: 'row-share-class' },
    { _id: 'id-safe', safeId: 'SAFE-1', companyId: COMPANY, investmentAmount: 1, row_id: 'row-safe' }
  ],
  // A share class reserved for a plan, carrying that plan's id.
  impostor: () => ({
    _id: 'id-sc-plan', shareClassId: 'SC-2', planId: 'PLAN-1', companyId: COMPANY,
    row_id: 'row-share-class-plan'
  })
});

// ----------------------------------------------- availability edge cases, named

describe('#1675 — predicate edges that must NOT become outages', () => {
  it('a GLOBAL valuation partner (companyId: null) stays writable', async () => {
    // Issue #1675 trap 2: ValuationPartner deliberately stores companyId null
    // for platform-wide partners. A companyId-keyed predicate would refuse them.
    const globalPartner = { _id: 'id-gp', partnerId: 'VP-G', companyId: null, name: 'Global', row_id: 'row-global-partner' };
    const { writes } = await withStubbedTransport([globalPartner], async () => (
      load('ValuationPartner').updateOne({ partnerId: 'VP-G' }, { $set: { notes: 'x' } })
    ));
    expect(touched(writes)).toContain('row-global-partner');
  });

  it('a legacy Company row (no _type) stays deletable', async () => {
    const legacy = { _id: 'id-co', companyId: 'CO-L', CompanyName: 'Legacy', row_id: 'row-legacy-company' };
    const { writes } = await withStubbedTransport([legacy], async () => (
      load('Company').deleteOne({ companyId: 'CO-L' })
    ));
    expect(touched(writes)).toContain('row-legacy-company');
  });

  it('Activity.deleteMany({}) — the reported shape — leaves every SecurityAudit row alone', async () => {
    const rows = [
      { _id: 'a', activityId: 'ACT-1', row_id: 'row-activity' },
      { _id: 'e1', eventId: 'EVT-1', _type: 'security_audit', row_id: 'row-audit-1' },
      { _id: 'e2', eventId: 'EVT-2', _type: 'security_audit', row_id: 'row-audit-2' }
    ];
    const { writes } = await withStubbedTransport(rows, async () => load('Activity').deleteMany({}));
    expect(touched(writes)).toContain('row-activity');
    expect(touched(writes)).not.toContain('row-audit-1');
    expect(touched(writes)).not.toContain('row-audit-2');
  });
});
