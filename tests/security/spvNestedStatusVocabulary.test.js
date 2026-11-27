'use strict';

/**
 * Issue #2033 — SPVNested writes two statuses no model declares
 *
 * controllers/SPVNested.js wrote and compared two string literals that are not
 * members of their model's enum:
 *
 *   SPV.Status      'Closed'      vs  ['draft','in_review','raising','closing','wired','canceled']
 *   SPVAsset.status 'liquidated'  vs  ['active','sold','written_off','in_litigation']
 *
 * WHY THESE PERSISTED RATHER THAN BEING REJECTED
 *
 * Not because validation was bypassed — it RAN. `ZeroDBModel.updateOne`
 * validates the update as a partial (#1189) and both violations were detected:
 *
 *   SPVAsset.validateSchema({status:'liquidated'}, {partial:true})
 *     -> "'status' must be one of [active, sold, written_off, in_litigation]"
 *
 * But `_applySchemaValidation` only THROWS for a model declaring
 * `enforceSchema: true`, and neither of these two does. So each violation was
 * logged as a warning and the write proceeded. The validation layer has been
 * reporting this bug on every liquidation the whole time.
 *
 * WHY THE TWO DEFECTS ARE SEVERE RATHER THAN COSMETIC
 *
 * 1. `liquidateSPV`'s ONLY idempotency guard was `spv.Status === 'Closed'`.
 *    Since no lifecycle path produces 'Closed', an SPV that reached its real
 *    terminal state passed the guard and liquidated AGAIN — re-marking every
 *    asset and re-running the distribution payout. The 400 was reachable only
 *    for a row this same file had already written.
 *
 * 2. Writing 'Closed' puts the row OUTSIDE its own enum, where
 *    `TRANSITION_RULES['Closed']` is undefined — so every later transition is
 *    refused and `getSPVsByStatus` matches nothing. The SPV is frozen and
 *    invisible to status queries.
 *
 * 3. The tax report's realized/unrealized filters used the undeclared
 *    'liquidated' and together covered only 2 of the 4 declared asset
 *    statuses. `written_off` and `in_litigation` fell into NEITHER bucket, so
 *    `totalGains` silently omitted them and did not equal realized +
 *    unrealized.
 *
 * MUTATION COVERAGE, including one mutant deliberately left ALIVE
 *
 * Nine mutants of the fix were run against this file plus
 * tests/unit/controllers/SPVNestedEndpoints.test.js, and all nine were killed:
 * reverting either SPV status write to 'Closed'; reverting the asset status to
 * 'liquidated'; dropping the legacy 'Closed' term from the liquidation guard;
 * disabling that guard entirely; widening it to also refuse `wired` (the
 * over-refusal direction, which would break liquidation for every real SPV);
 * and dropping either member from either tax bucket, in both directions.
 *
 * ONE MUTANT SURVIVES, honestly. Deleting the
 * `SPVAsset.validators.isValidStatus(LIQUIDATED_ASSET_STATUS)` pre-write check
 * in liquidateSPV changes no observable behaviour, because
 * LIQUIDATED_ASSET_STATUS is 'sold' — a declared member — so the check never
 * fires. It is defence-in-depth against a FUTURE edit, not live logic, and no
 * test can observe its absence without also mutating the status. Rather than
 * manufacture a kill, note that the combined mutant (guard deleted AND status
 * reverted to 'liquidated') IS caught here, which is the state the guard
 * exists to prevent reaching production unnoticed.
 *
 * ASSERTION STYLE
 *
 * Every status assertion below is made against the model's own exported
 * VALID_STATUSES / LEGACY_STATUS_MAP, never against a hard-coded 'wired' or
 * 'sold'. A test that pins the literal can drift away from the enum exactly
 * the way the controller did — which is what the pre-existing cases in
 * tests/unit/controllers/SPVNestedEndpoints.test.js did: they mocked
 * `Status: 'Closed'` and asserted 'Closed' back, self-confirming over a
 * vocabulary the model rejects.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/SPV', () => {
  // The real enums/maps are the contract under test, so they are required
  // through rather than invented here. Only the I/O methods are mocked.
  const actual = jest.requireActual('../../models/SPV');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    LEGACY_STATUS_MAP: actual.LEGACY_STATUS_MAP,
    TRANSITION_RULES: actual.TRANSITION_RULES,
    validateTransition: actual.validateTransition,
    findById: jest.fn(),
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    // Issue #2079: liquidateSPV now CLAIMS the liquidation through a
    // version-asserted transition before marking any asset, so this is part
    // of the contract the handler reads rather than incidental I/O. Omitting
    // it makes the handler 500 — the same incomplete-mock trap #2033 fixed
    // for the enums.
    transitionTo: jest.fn(),
  };
});

jest.mock('../../models/SPVAssetModel', () => {
  const actual = jest.requireActual('../../models/SPVAssetModel');
  return {
    VALID_STATUSES: actual.VALID_STATUSES,
    validators: actual.validators,
    find: jest.fn(),
    updateMany: jest.fn(),
  };
});

jest.mock('../../models/SPVInvestment', () => ({ find: jest.fn() }));

const httpMocks = require('node-mocks-http');
const SPV = require('../../models/SPV');
const SPVAsset = require('../../models/SPVAssetModel');
const SPVInvestment = require('../../models/SPVInvestment');
const controller = require('../../controllers/SPVNested');

const COMPANY = 'COMP-2033';

const spvRow = (overrides = {}) => ({
  _id: 'spv-row-2033',
  SPVID: 'SPV-2033',
  Name: 'Status Vocabulary SPV',
  Purpose: 'Investment vehicle',
  ParentCompanyID: COMPANY,
  ComplianceStatus: 'Compliant',
  // 'raising' is a real lifecycle state, not the 'Active' the legacy unit
  // fixtures used — which is itself not a member of VALID_STATUSES.
  Status: 'raising',
  ...overrides,
});

// ZeroDB returns numeric fields as strings for real rows (#1220), so the
// fixtures below are DB-shaped: numbers arrive as strings.
const assetRow = (status, acquisitionCost, currentValue) => ({
  _id: `asset-${status}`,
  spvId: 'spv-row-2033',
  name: `Asset ${status}`,
  type: 'venture_capital',
  acquisitionCost: String(acquisitionCost),
  currentValue: String(currentValue),
  status,
});

const investmentRow = () => ({
  _id: 'inv-2033',
  spvId: 'spv-row-2033',
  investorId: 'INV-2033',
  investorName: 'LP One',
  investmentAmount: '100000',
  equityPercentage: '100',
});

let req;
let res;

beforeEach(() => {
  // resetAllMocks, NOT clearAllMocks. `clearAllMocks` wipes recorded calls but
  // KEEPS an implementation installed by `mockResolvedValue`, so a case that
  // deliberately leaves `SPVAsset.find` unmocked silently inherits the
  // previous case's asset array. That bit during development: the
  // already-liquidated refusal case passed in a full-file run and failed with
  // a 500 when run alone with `-t`. A leaked fixture is indistinguishable from
  // a real pass, so every mock below is given an explicit per-test default.
  jest.resetAllMocks();

  // Defaults chosen so an UNSET expectation cannot look like a pass: the SPV
  // resolves to nothing (404) unless a case says otherwise, and the
  // collections are empty arrays rather than undefined, so a handler that
  // reads `.length` reports its own refusal rather than a 500 that masks it.
  SPV.findById.mockResolvedValue(null);
  SPV.findOne.mockResolvedValue(null);
  SPV.findByIdAndUpdate.mockResolvedValue(null);
  // Issue #2079: a faithful stand-in for the real helper — re-read the row,
  // evaluate the caller's precondition against THAT row, then apply. Stubbing
  // it as an unconditional success would make the liquidate cases below stop
  // exercising the terminal-state refusal they exist to check.
  SPV.transitionTo.mockImplementation(async (spvId, nextStatus, precondition, fields = {}) => {
    const fresh = await SPV.findOne({ SPVID: spvId });
    if (!fresh) throw new Error('SPV not found');
    if (typeof precondition === 'function') {
      const refusal = precondition(fresh);
      if (refusal) throw new Error(refusal);
    }
    return { ...fresh, ...fields, Status: nextStatus };
  });
  SPVAsset.find.mockResolvedValue([]);
  SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 0 });
  SPVInvestment.find.mockResolvedValue([]);

  req = httpMocks.createRequest();
  req.user = { userId: 'u-2033', role: 'founder', companyId: COMPANY };
  res = httpMocks.createResponse();
});

/** The status a legacy 'closed' maps to, read from the model, not assumed. */
const terminalCloseStatus = () => SPV.LEGACY_STATUS_MAP.closed;
/** The status a legacy 'liquidated' maps to, read from the model. */
const terminalLiquidateStatus = () => SPV.LEGACY_STATUS_MAP.liquidated;

describe('#2033 defect 1 — closeSPV/liquidateSPV must stay inside SPV.VALID_STATUSES', () => {
  it('closeSPV persists a Status that is a member of the declared enum', async () => {
    req.params = { id: 'SPV-2033' };
    req.body = { reason: 'Investment objectives met' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow());
    SPVAsset.find.mockResolvedValue([]); // no active assets
    SPV.findByIdAndUpdate.mockImplementation(async (_id, update) => ({
      ...spvRow(),
      ...update,
    }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(200);
    expect(SPV.findByIdAndUpdate).toHaveBeenCalledTimes(1);
    const written = SPV.findByIdAndUpdate.mock.calls[0][1];
    expect(SPV.VALID_STATUSES).toContain(written.Status);
    // And specifically the state the model itself says 'closed' means.
    expect(written.Status).toBe(terminalCloseStatus());
  });

  it('liquidateSPV persists a Status that is a member of the declared enum', async () => {
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([assetRow('active', 200000, 300000)]);
    SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 1 });
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(200);
    // Issue #2079: the liquidation status now goes through the
    // version-asserted transition rather than a bare findByIdAndUpdate, so
    // the status under test is that call's `nextStatus` argument.
    expect(SPV.transitionTo).toHaveBeenCalledTimes(1);
    const nextStatus = SPV.transitionTo.mock.calls[0][1];
    expect(SPV.VALID_STATUSES).toContain(nextStatus);
    expect(nextStatus).toBe(terminalLiquidateStatus());
  });

  it('the Status closeSPV writes has an entry in TRANSITION_RULES, so the row is not frozen', async () => {
    req.params = { id: 'SPV-2033' };
    req.body = { reason: 'done' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'closing' }));
    SPVAsset.find.mockResolvedValue([]);
    SPV.findByIdAndUpdate.mockImplementation(async (_id, u) => ({ ...spvRow(), ...u }));

    await controller.closeSPV(req, res);

    const written = SPV.findByIdAndUpdate.mock.calls[0][1];
    // THE FROZEN-ROW DEFECT: TRANSITION_RULES['Closed'] is undefined, so
    // validateTransition refused every subsequent transition.
    expect(SPV.TRANSITION_RULES).toHaveProperty(written.Status);
  });

  it('liquidateSPV refuses an SPV already in the state liquidation produces (no double payout)', async () => {
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: terminalLiquidateStatus() }));
    // Assets and investments are present and liquidatable, so the ONLY reason
    // to refuse is the terminal state. Without them a 500 from an empty
    // fixture would read as a refusal.
    SPVAsset.find.mockResolvedValue([assetRow('sold', 200000, 300000)]);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    // The mutation must not have happened — a 400 issued after updateMany has
    // already re-marked the assets is not a refusal.
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('closeSPV is idempotent on an already-closed SPV rather than corrupting it', async () => {
    // KNOWN RESIDUAL, asserted rather than hidden. VALID_STATUSES has no
    // member meaning "wound up" — `wired` is the raise completing — so an SPV
    // closed through closeSPV is not distinguishable by status from one that
    // merely finished raising. Re-closing therefore succeeds. What matters is
    // that it stays INSIDE the enum and moves no money; the destructive
    // operation is liquidation, guarded separately below.
    req.params = { id: 'SPV-2033' };
    req.body = { reason: 'again' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: terminalCloseStatus() }));
    SPVAsset.find.mockResolvedValue([]);
    SPV.findByIdAndUpdate.mockImplementation(async (_id, u) => ({ ...spvRow(), ...u }));

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(200);
    const written = SPV.findByIdAndUpdate.mock.calls[0][1];
    expect(written.Status).toBe(terminalCloseStatus());
    expect(SPV.VALID_STATUSES).toContain(written.Status);
  });

  it('liquidateSPV accepts a wired SPV — a completed raise is the ordinary input', async () => {
    // A guard that refused `wired` would break the feature rather than protect
    // it: liquidating a funded fund is what liquidation is for. Pinned so a
    // later "tighten the terminal check" edit cannot quietly disable the
    // endpoint for every real SPV.
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([assetRow('active', 200000, 300000)]);
    SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 1 });
    SPVInvestment.find.mockResolvedValue([investmentRow()]);
    SPV.findByIdAndUpdate.mockImplementation(async (_id, u) => ({ ...spvRow(), ...u }));

    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(200);
    expect(SPVAsset.updateMany).toHaveBeenCalledTimes(1);
  });

  it('closeSPV refuses an SPV that was cancelled, which is terminal in TRANSITION_RULES', async () => {
    // 'canceled' has TRANSITION_RULES.canceled === [] — no outgoing edge at
    // all — so it is terminal by the model's own definition and closing it
    // again is not a legal operation.
    expect(SPV.TRANSITION_RULES.canceled).toEqual([]);

    req.params = { id: 'SPV-2033' };
    req.body = { reason: 'after cancel' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'canceled' }));
    SPVAsset.find.mockResolvedValue([]);

    await controller.closeSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPV.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('a legacy row literally stored as "Closed" is still refused', async () => {
    // Rows this controller already wrote carry the undeclared literal. The new
    // guard must keep refusing them rather than reading them as open, or the
    // fix would make previously-refused SPVs re-liquidatable.
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'Closed' }));
    SPVAsset.find.mockResolvedValue([assetRow('sold', 200000, 300000)]);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.liquidateSPV(req, res);

    expect(res.statusCode).toBe(400);
    expect(SPVAsset.updateMany).not.toHaveBeenCalled();
  });
});

describe('#2033 defect 2 — liquidated assets must stay inside SPVAsset.VALID_STATUSES', () => {
  it('liquidateSPV marks assets with a status the asset model declares', async () => {
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([assetRow('active', 200000, 300000)]);
    SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 1 });
    SPVInvestment.find.mockResolvedValue([investmentRow()]);
    SPV.findByIdAndUpdate.mockResolvedValue(spvRow());

    await controller.liquidateSPV(req, res);

    expect(SPVAsset.updateMany).toHaveBeenCalledTimes(1);
    const assetUpdate = SPVAsset.updateMany.mock.calls[0][1];
    const writtenStatus = assetUpdate.$set ? assetUpdate.$set.status : assetUpdate.status;
    expect(SPVAsset.VALID_STATUSES).toContain(writtenStatus);
    expect(SPVAsset.validators.isValidStatus(writtenStatus)).toBe(true);
  });

  it('the status liquidation writes is one the tax report counts as realized', async () => {
    // The round trip that was broken: liquidation wrote 'liquidated', and
    // although the filter listed 'liquidated' too, nothing ELSE could ever
    // produce that value — so an asset disposed through the validated path
    // (written_off / in_litigation) contributed nothing. Asserting the write
    // and the read agree, through the handlers, rather than by inspection.
    req.params = { id: 'SPV-2033' };
    req.body = { distributionMethod: 'proportional' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([assetRow('active', 200000, 300000)]);
    SPVAsset.updateMany.mockResolvedValue({ modifiedCount: 1 });
    SPVInvestment.find.mockResolvedValue([investmentRow()]);
    SPV.findByIdAndUpdate.mockResolvedValue(spvRow());
    await controller.liquidateSPV(req, res);

    const assetUpdate = SPVAsset.updateMany.mock.calls[0][1];
    const writtenStatus = assetUpdate.$set ? assetUpdate.$set.status : assetUpdate.status;

    // Now read the tax report back with an asset in exactly that state.
    jest.clearAllMocks();
    const req2 = httpMocks.createRequest();
    req2.user = { userId: 'u-2033', role: 'founder', companyId: COMPANY };
    req2.params = { id: 'SPV-2033', type: 'tax' };
    const res2 = httpMocks.createResponse();
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'canceled' }));
    SPVAsset.find.mockResolvedValue([assetRow(writtenStatus, 200000, 300000)]);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.getSPVReport(req2, res2);

    expect(res2.statusCode).toBe(200);
    const tax = JSON.parse(res2._getData()).taxSummary;
    expect(tax.realizedGains).toBe(100000);
    expect(tax.unrealizedGains).toBe(0);
  });

  it('every declared asset status lands in exactly one tax bucket, so totalGains is complete', async () => {
    // THE SILENT-OMISSION DEFECT: realized covered only 'sold' and unrealized
    // only 'active', so written_off and in_litigation were in NEITHER and
    // totalGains did not equal realized + unrealized.
    //
    // One asset per declared status, each with a +100000 gain, so a bucket
    // miss shows up as a shortfall rather than cancelling out.
    const assets = SPVAsset.VALID_STATUSES.map((s) => assetRow(s, 200000, 300000));
    const expectedTotal = 100000 * SPVAsset.VALID_STATUSES.length;

    req.params = { id: 'SPV-2033', type: 'tax' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue(assets);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.getSPVReport(req, res);

    expect(res.statusCode).toBe(200);
    const tax = JSON.parse(res._getData()).taxSummary;
    expect(tax.realizedGains + tax.unrealizedGains).toBe(expectedTotal);
    expect(tax.totalGains).toBe(expectedTotal);
  });

  it('a still-held asset is not reported as a realized gain', async () => {
    // The partition must not be achieved by sweeping everything into
    // realized: 'active' and 'in_litigation' are held, not disposed, and a tax
    // document that reports them as realized is wrong in the other direction.
    req.params = { id: 'SPV-2033', type: 'tax' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([
      assetRow('active', 200000, 300000),
      assetRow('in_litigation', 200000, 300000),
    ]);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.getSPVReport(req, res);

    const tax = JSON.parse(res._getData()).taxSummary;
    expect(tax.realizedGains).toBe(0);
    expect(tax.unrealizedGains).toBe(200000);
  });

  it('a written-off asset is a realized loss, not an omission', async () => {
    req.params = { id: 'SPV-2033', type: 'tax' };
    SPV.findById.mockResolvedValue(null);
    SPV.findOne.mockResolvedValue(spvRow({ Status: 'wired' }));
    SPVAsset.find.mockResolvedValue([assetRow('written_off', 200000, 0)]);
    SPVInvestment.find.mockResolvedValue([investmentRow()]);

    await controller.getSPVReport(req, res);

    const tax = JSON.parse(res._getData()).taxSummary;
    expect(tax.realizedGains).toBe(-200000);
    expect(tax.unrealizedGains).toBe(0);
  });
});

describe('#2033 — the enum literals in the controller cannot drift from the models again', () => {
  it('every inline status literal in the controller is a declared enum member', () => {
    // A source-level backstop for the SHAPE of the bug rather than one
    // instance of it: a `Status: '...'` or `status: '...'` literal anywhere in
    // this controller — read filter or write — must name a value its model
    // declares. Both original defects were exactly such a literal.
    //
    // NON-VACUITY. A regex backstop that matches nothing passes for the wrong
    // reason, and this one nearly did: after the handlers moved to constants
    // the only surviving literal is the read filter
    // `SPVAsset.find({ status: 'active' })`. So the match count is asserted
    // first — if a refactor removes the last literal, this fails and asks to
    // be re-pointed rather than going quietly green.
    //
    // Comment lines are stripped: the docblocks deliberately QUOTE the removed
    // `status: 'liquidated'` to explain the bug, and a scanner that reads its
    // own explanation as a violation would make the fix undocumentable.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../controllers/SPVNested.js'),
      'utf8'
    );
    const code = src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');

    const spvLiterals = [...code.matchAll(/\bStatus:\s*'([^']+)'/g)].map((m) => m[1]);
    const assetLiterals = [...code.matchAll(/\bstatus:\s*'([^']+)'/g)].map((m) => m[1]);

    expect(spvLiterals.length + assetLiterals.length).toBeGreaterThan(0);

    for (const value of spvLiterals) {
      expect(SPV.VALID_STATUSES).toContain(value);
    }
    for (const value of assetLiterals) {
      expect(SPVAsset.VALID_STATUSES).toContain(value);
    }
  });

  it('the statuses the controller derives from LEGACY_STATUS_MAP are declared and transitionable', () => {
    // The controller reads CLOSED_STATUS/LIQUIDATED_STATUS out of
    // LEGACY_STATUS_MAP rather than hard-coding them. That indirection is only
    // safe while the map's targets are themselves declared members with
    // TRANSITION_RULES entries — otherwise the derivation would reintroduce
    // the out-of-enum row the fix removes. Pinned here so a change to the map
    // cannot silently break the handlers.
    //
    // The behavioural counterpart (what the handlers actually persist) is
    // asserted through the handlers in the defect-1 block above; this case is
    // the invariant the indirection rests on.
    expect(SPV.VALID_STATUSES).toContain(SPV.LEGACY_STATUS_MAP.closed);
    expect(SPV.VALID_STATUSES).toContain(SPV.LEGACY_STATUS_MAP.liquidated);
    expect(SPV.TRANSITION_RULES).toHaveProperty(SPV.LEGACY_STATUS_MAP.closed);
    expect(SPV.TRANSITION_RULES).toHaveProperty(SPV.LEGACY_STATUS_MAP.liquidated);
  });

  it('the disposed/held split covers every declared asset status exactly once', () => {
    // The partition property stated directly against the model, so adding a
    // fifth asset status fails here with a clear message rather than silently
    // dropping out of a tax total. Mirrors the behavioural assertion above.
    const disposed = ['sold', 'written_off'];
    const held = ['active', 'in_litigation'];
    expect([...disposed, ...held].sort()).toEqual([...SPVAsset.VALID_STATUSES].sort());
    expect(disposed.filter((s) => held.includes(s))).toEqual([]);
  });
});
