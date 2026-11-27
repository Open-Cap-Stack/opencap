/**
 * Issue #1994: POST /integration-modules answered 201 into a table nothing reads.
 *
 * `controllers/integrationController.js` wrote through
 * `databaseAdapter.create('IntegrationModule', …)`. `_modelToTableName` has no
 * entry for that model and its pluraliser does not pluralise, so the write
 * landed in a SINGULAR `integration_module` table. Verified by running the
 * resolver rather than reading it:
 *
 *     IntegrationModule  -> integration_module
 *     InvestmentTracker  -> investment_tracker
 *     Company            -> companies
 *
 * Nothing reads `integration_module`. Every occurrence of that string outside
 * tests is a `_type` DISCRIMINATOR value stored inside `row_data` by
 * `models/integrationModel.js` — which writes to `companies`. So the live
 * endpoint wrote somewhere no reader, no model and no table-creation script
 * names, and answered 201.
 *
 * WHAT THE BYPASS ALSO DROPPED. Going around `models/integrationModel.js` meant
 * skipping everything that model does: `validateIntegration` (so `POST {}` was
 * accepted), the `findByIntegrationId` uniqueness pre-check that throws
 * `code: 11000`, and the `_type` stamp without which the row cannot be told
 * apart from a company on the shared `companies` table. The controller HAS a
 * handler for `error.code === 11000`, which is why the gap looked covered — the
 * adapter path simply never produces one.
 *
 * It also skipped ~60 lines of hardening from two security fixes that have
 * never been reachable from any live path: #1636's `isIntegrationModuleRow`
 * read predicate, and #1675's `setRowTypeGuard` on the write seam — whose
 * REPRODUCED case was this very model's `updateByIntegrationId`.
 *
 * WHY THE EXISTING SUITE PASSED THROUGHOUT, which is the reusable lesson.
 * `tests/unit/controllers/integrationController.zerodb.test.js` has cases named
 * "should return 400 for validation error - missing IntegrationID" and "should
 * return 400 for duplicate IntegrationID". Both call
 * `databaseAdapter.create.mockRejectedValue(...)` and INJECT the error
 * themselves. They assert the controller's catch branches format an error
 * correctly — true, and not the question. Nothing asserted that submitting a
 * body with no `IntegrationID` produces a 400, and with the real adapter it did
 * not. A test that supplies the very condition it is checking for cannot
 * distinguish a reachable guard from an unreachable one.
 *
 * So every case below drives the controller with ORDINARY input and asserts on
 * what it does, never on a pre-injected failure.
 */

const path = require('path');

const MODEL = 'IntegrationModule';

describe('#1994 the model name resolves to a table something actually reads', () => {
  /**
   * The mechanism, asserted against the real resolver. Not a fixture: the whole
   * defect was that a name nobody checked resolved somewhere nobody reads.
   */
  // eslint-disable-next-line global-require
  const databaseAdapter = require('../../services/databaseAdapter');
  const resolve = databaseAdapter._modelToTableName;

  it('exposes the resolver, so this guard cannot pass vacuously', () => {
    expect(typeof resolve).toBe('function');
  });

  it('IntegrationModule no longer resolves to a singular orphan table', () => {
    // `integration_module` is the orphan: zero readers repo-wide. Whatever this
    // resolves to must not be it.
    expect(resolve(MODEL)).not.toBe('integration_module');
  });

  it('resolves to the same table the model writes to', () => {
    // models/integrationModel.js builds on `createModel('companies', …)`. The
    // adapter and the model disagreeing is the defect; agreement is the fix,
    // and it has to be asserted as AGREEMENT rather than as a hard-coded
    // 'companies', so moving the model later cannot silently split them again.
    const src = require('fs').readFileSync(
      path.resolve(__dirname, '../../models/integrationModel.js'),
      'utf8'
    );
    const modelTable = (src.match(/createModel\(\s*'([^']+)'/) || [])[1];

    expect(modelTable).toBeTruthy();
    expect(resolve(MODEL)).toBe(modelTable);
  });
});

describe('#1994 the controller writes through the model, not around it', () => {
  let integrationModel;
  let createIntegrationModule;
  let res;
  let next;

  const freshController = () => {
    jest.resetModules();
    // Mock the MODEL, not the adapter. Mocking the adapter is what let the
    // original suite assert on injected errors; mocking the model asserts that
    // the controller goes through the layer carrying the validation,
    // uniqueness check and `_type` stamp.
    jest.doMock('../../models/integrationModel', () => ({
      create: jest.fn(),
      findByIntegrationId: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    integrationModel = require('../../models/integrationModel');
    // eslint-disable-next-line global-require
    ({ createIntegrationModule } = require('../../controllers/integrationController'));
  };

  beforeEach(() => {
    freshController();
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    next = jest.fn();
  });

  afterEach(() => {
    // `dontMock`, not just `resetModules`. `jest.doMock` registers the mock
    // against the module PATH and that registration outlives `resetModules`,
    // so without this the next describe block silently receives this stubbed
    // model instead of the real one.
    //
    // Found the hard way: the block below passed in isolation (`-t`) and failed
    // in sequence, reporting 201 where the real controller returns 400. That is
    // the #1387 order-dependence shape, introduced by this very file — and it
    // would have read as "the fix does not work" rather than "the test lies".
    jest.dontMock('../../models/integrationModel');
    jest.resetModules();
    jest.restoreAllMocks();
  });

  const req = (body, user = { companyId: 'co_1' }) => ({ body, params: {}, user });

  const VALID = {
    IntegrationID: 'INT001',
    ToolName: 'Slack',
    Description: 'Chat',
    Link: 'https://slack.com',
  };

  it('calls the model to create, so validation and uniqueness apply', async () => {
    integrationModel.create.mockResolvedValue({ ...VALID, row_id: 'r1' });

    await createIntegrationModule(req(VALID), res, next);

    expect(integrationModel.create).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('passes the submitted integration fields through', async () => {
    integrationModel.create.mockResolvedValue({ row_id: 'r1' });

    await createIntegrationModule(req(VALID), res, next);

    expect(integrationModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        IntegrationID: 'INT001',
        ToolName: 'Slack',
        Description: 'Chat',
        Link: 'https://slack.com',
      })
    );
  });

  it('does not pass a client-supplied row identifier', async () => {
    // Not reported on #1994, but the field list is explicit for a reason and a
    // future `{ ...req.body }` spread would reintroduce the whole family. The
    // sibling investmentTrackerController carries a comment about exactly this.
    integrationModel.create.mockResolvedValue({ row_id: 'r1' });

    await createIntegrationModule(
      req({ ...VALID, row_id: 'attacker', _type: 'company', companyId: 'other_co' }),
      res,
      next
    );

    const sent = integrationModel.create.mock.calls[0][0];
    expect(sent).not.toHaveProperty('row_id');
    expect(sent._type).toBeUndefined();
  });
});

describe('#1994 the guards the controller advertises actually fire', () => {
  /**
   * These run against the REAL `models/integrationModel.js`, with only the
   * base-model seam stubbed. That is the point: the original suite proved the
   * controller can format a 400 when handed one, and this proves ordinary input
   * produces one — the question that was never asked.
   */
  let createIntegrationModule;
  let zerodbService;
  let res;
  let next;

  /**
   * The rows the fake table holds for the duration of one test. The model's
   * uniqueness pre-check reads through `queryTable`, so seeding this is how a
   * duplicate is simulated WITHOUT injecting the error the controller is
   * supposed to produce for itself.
   */
  let rows;

  beforeEach(() => {
    jest.resetModules();

    // Stub only the TRANSPORT — `zerodbService`, already the globally mocked
    // seam in tests/setup.js — so `validateIntegration`, the
    // `findByIntegrationId` uniqueness pre-check and the `_type` stamp all
    // execute for real.
    //
    // An earlier version of this block mocked `createModel` wholesale, which
    // replaced the model's logic along with its transport and so asserted
    // nothing about the validation it claimed to cover — it reported missing
    // 400s while the real controller returned them correctly. Worth recording,
    // because it is the same mistake as the suite this file replaces: a mock
    // placed ABOVE the behaviour under test cannot observe that behaviour.
    rows = [];
    // eslint-disable-next-line global-require
    zerodbService = require('../../services/zerodbService');
    zerodbService.insertRow = jest.fn(async (table, doc) => ({
      data: [{ row_id: 'r1', row_data: doc }],
    }));
    // `queryTable`, NOT `queryRows` — checked against the real
    // ZeroDBModel rather than guessed. `findOne` reads through `_scanPagesFor`,
    // which pages via `zerodbService.queryTable`; stubbing the wrong name left
    // the uniqueness pre-check reading an empty table and made the duplicate
    // case look unfixed.
    zerodbService.queryTable = jest.fn(async () => ({
      data: rows.map((r, i) => ({ row_id: `seed-${i}`, row_data: r })),
    }));

    // eslint-disable-next-line global-require
    ({ createIntegrationModule } = require('../../controllers/integrationController'));
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    next = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });


  const call = (body) =>
    createIntegrationModule({ body, params: {}, user: { companyId: 'co_1' } }, res, next);

  it('rejects a body with no IntegrationID instead of writing it', async () => {
    // Pre-fix: `POST {}` reached the adapter and answered 201. No error was
    // injected here — the rejection has to come from the code itself.
    await call({ ToolName: 'Slack' });

    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('rejects an entirely empty body', async () => {
    await call({});

    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('rejects a duplicate IntegrationID, making the 11000 handler reachable', async () => {
    // The controller has handled `error.code === 11000` all along; nothing
    // could raise one, because the adapter path has no uniqueness pre-check.
    rows = [{ IntegrationID: 'INT001', ToolName: 'Slack', _type: 'integration_module' }];

    await call({ IntegrationID: 'INT001', ToolName: 'Slack' });

    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/unique/i) })
    );
  });

  it('stamps the _type discriminator, without which the row is a company', async () => {
    // `companies` is shared by four models (#1636). A row with no `_type`
    // cannot be told apart from a company by any of the reads, which is the
    // concrete reason the bypassed write was unreadable rather than merely
    // misfiled.
    await call({ IntegrationID: 'INT001', ToolName: 'Slack' });

    expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
    expect(zerodbService.insertRow.mock.calls[0][1]._type).toBe('integration_module');
  });

  it('writes a row the model can read back', async () => {
    // The end-to-end property #1994 is really about: a 201 must mean the row is
    // retrievable. Asserted via the model's own read predicate rather than by
    // trusting the write shape.
    await call({ IntegrationID: 'INT001', ToolName: 'Slack' });

    const written = zerodbService.insertRow.mock.calls[0][1];
    rows = [written];

    // eslint-disable-next-line global-require
    const integrationModel = require('../../models/integrationModel');
    await expect(integrationModel.findByIntegrationId('INT001')).resolves.toMatchObject({
      IntegrationID: 'INT001',
      _type: 'integration_module',
    });
  });
});

describe('#1994 the sibling instance: InvestmentTracker', () => {
  /**
   * `models/investmentTrackerModel.js` is the same shape — `createModel(
   * 'companies', ...)`, a `_type: 'investment_tracker'` stamp, a `validateTracker`
   * call and a `findByTrackId` uniqueness pre-check — and its controller
   * bypassed all of it through `databaseAdapter.create('InvestmentTracker',
   * ...)`, resolving to the singular `investment_tracker` table.
   *
   * IT IS FIXED HERE RATHER THAN DEFERRED, and not for tidiness. Adding
   * `'InvestmentTracker': 'companies'` to the adapter's map without routing the
   * controller through the model would move its writes out of an orphan table
   * and into the SHARED `companies` table with no `_type` stamp — making them
   * indistinguishable from company rows to every read on that table. That is
   * strictly worse than the orphan. The two halves have to ship together.
   *
   * This one also carries careful tenancy hardening (#1013: server-pinned
   * companyId, no req.body fallback, explicit field list) that was being
   * applied to an unreadable write — so the fix is what makes that hardening
   * verifiable for the first time.
   */
  const MODEL_TRACKER = 'InvestmentTracker';

  // eslint-disable-next-line global-require
  const resolve = require('../../services/databaseAdapter')._modelToTableName;

  it('no longer resolves to a singular orphan table', () => {
    expect(resolve(MODEL_TRACKER)).not.toBe('investment_tracker');
  });

  it('resolves to the same table its model writes to', () => {
    const src = require('fs').readFileSync(
      path.resolve(__dirname, '../../models/investmentTrackerModel.js'),
      'utf8'
    );
    const modelTable = (src.match(/createModel\(\s*'([^']+)'/) || [])[1];

    expect(modelTable).toBeTruthy();
    expect(resolve(MODEL_TRACKER)).toBe(modelTable);
  });

  describe('its controller writes through the model', () => {
    let createInvestment;
    let zerodbService;
    let rows;
    let res;
    let next;

    beforeEach(() => {
      jest.resetModules();
      rows = [];
      // eslint-disable-next-line global-require
      zerodbService = require('../../services/zerodbService');
      zerodbService.insertRow = jest.fn(async (table, doc) => ({
        data: [{ row_id: 'r1', row_data: doc }],
      }));
      zerodbService.queryTable = jest.fn(async () => ({
        data: rows.map((r, i) => ({ row_id: `seed-${i}`, row_data: r })),
      }));

      // Named explicitly. An earlier version resolved it as
      // `createInvestment || createInvestmentTracker || trackInvestment`, which
      // works but would also silently pick up a RENAMED handler — so a rename
      // that broke the route mount would still pass here. The real export is
      // `trackInvestment`; pin it.
      // eslint-disable-next-line global-require
      ({ trackInvestment: createInvestment } = require('../../controllers/investmentTrackerController'));
      res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      next = jest.fn();
    });

    afterEach(() => {
      jest.restoreAllMocks();
      jest.resetModules();
    });

    const call = (body, user = { companyId: 'co_1' }) =>
      createInvestment({ body, params: {}, user }, res, next);

    const VALID = {
      TrackID: 'TRK001',
      Company: 'Acme',
      EquityPercentage: 10,
      CurrentValue: 1000,
    };

    it('exports trackInvestment, so these cases cannot pass vacuously', () => {
      expect(typeof createInvestment).toBe('function');
    });

    it('stamps the _type discriminator on the written row', async () => {
      await call(VALID);

      expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
      expect(zerodbService.insertRow.mock.calls[0][1]._type).toBe('investment_tracker');
    });

    it('persists the server-pinned companyId alongside it (#1013 made verifiable)', async () => {
      // The #1013 hardening was applied to an unreadable write. Now that the
      // row lands where reads look, assert the tenancy actually reaches storage
      // — the thing that could not be checked before.
      await call(VALID, { companyId: 'co_42' });

      expect(zerodbService.insertRow.mock.calls[0][1].companyId).toBe('co_42');
    });

    it('still refuses a caller with no company scope', async () => {
      // #1013's gate must survive the re-routing.
      await call(VALID, {});

      expect(zerodbService.insertRow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('rejects a body with no TrackID instead of writing it', async () => {
      await call({ Company: 'Acme' });

      expect(zerodbService.insertRow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('rejects a duplicate TrackID', async () => {
      rows = [{ TrackID: 'TRK001', Company: 'Acme', _type: 'investment_tracker' }];

      await call(VALID);

      expect(zerodbService.insertRow).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });
});
