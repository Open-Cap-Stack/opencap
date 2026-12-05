/**
 * Issue #2040 part 2: `IntegrationModule` rows are written with no tenancy.
 *
 * ============================================================================
 * THE MECHANISM
 * ============================================================================
 *
 * `controllers/integrationController.createIntegrationModule` destructured
 * exactly four fields and wrote exactly those four:
 *
 *     const { IntegrationID, ToolName, Description, Link } = req.body;
 *     const integrationData = { IntegrationID, ToolName, Description, Link };
 *     await integrationModel.create(integrationData);
 *
 * No `companyId` from `req.user`, none from the body. Meanwhile
 * `scripts/createZeroDBTables.js:897` declares `CompanyID: { notNull: true }`
 * on the `integrations` table it names as this model's destination — so the
 * schema the repo INTENDS says tenancy is required and the write path supplied
 * none.
 *
 * ============================================================================
 * WHY THIS IS FIXABLE NOW WHEN #1994 CORRECTLY DEFERRED IT
 * ============================================================================
 *
 * #1994 filed this as a forward risk rather than a live defect, and that was
 * right at the time: the write landed in a singular `integration_module` table
 * that nothing read, so there was nothing to attribute and nothing to leak.
 * #2038 repointed the write through `models/integrationModel`, which is bound
 * to `companies` and stamps `_type: 'integration_module'`. The rows are now
 * READABLE. An unattributed readable row is the thing worth preventing.
 *
 * ============================================================================
 * WHAT THIS CHANGE DOES **NOT** DECIDE
 * ============================================================================
 *
 * #2040 is labelled `blocked-on-decision` on "are integration modules
 * per-company or platform-wide?", and this suite does not answer that. It
 * asserts only the strictly-safer half: a NEW row carries the writer's company.
 *
 * The asymmetry is what makes it safe to do unilaterally. A tenanted row can
 * always be widened later — a platform-wide read simply ignores `companyId`,
 * or a one-line migration drops it. An UNTENANTED row cannot be narrowed
 * later, because the information needed to attribute it was never recorded and
 * cannot be reconstructed: there is no author column, no audit row naming the
 * creator, and no read endpoint whose logs could be mined. So the two outcomes
 * of the open question are "the field is redundant" and "the field is
 * required", and only one of those is recoverable from the wrong default.
 *
 * It also does NOT add a read or list endpoint, and deliberately asserts below
 * that none appeared. Scoping a read is the half that depends on the product
 * decision; stamping a write is not.
 *
 * ============================================================================
 * THE TEMPLATE IS THE SIBLING, NOT AN INVENTION
 * ============================================================================
 *
 * `investmentTrackerController` is the same model shape over the same shared
 * table and was hardened for exactly this in #1013: server-pinned `companyId`
 * from the JWT, NO `req.body` fallback, an explicit field list, 403 when the
 * caller has no company. `integrationController` never was. Every case below
 * mirrors `tests/security/investmentTrackerCompanyPersisted.test.js` so the two
 * cannot drift, and the parity is asserted rather than described (last block).
 *
 * ============================================================================
 * ANTI-VACUITY: WHY EACH CASE CANNOT PASS FOR THE WRONG REASON
 * ============================================================================
 *
 * 1. A suite that only asserted "no cross-tenant write" would pass if the
 *    endpoint were broken and wrote nothing at all. So there is a NEGATIVE
 *    CONTROL: the legitimate write must still reach the model and still answer
 *    201 with the company on it.
 *
 * 2. A suite that only asserted `companyId === OWN` would pass if the
 *    controller ignored the body entirely by accident. So the override probe
 *    sends `companyId: OTHER` in the body and asserts BOTH that the stored
 *    value is OWN and that it is not OTHER — the #1203 write-side override
 *    shape, which is live for the first time precisely because the value now
 *    reaches the write.
 *
 * 3. The 403 cases would pass if the controller rejected EVERYTHING, which
 *    case 1 rules out, and a missing-field body must still be 400 rather than
 *    403 so a client error is not relabelled as an authorization failure.
 *
 * 4. Case 1 alone could pass against a mocked model that never persists. One
 *    case therefore runs the REAL model against a stubbed transport and reads
 *    the row back, so "it carries companyId" means "it is on the stored row".
 *
 * ============================================================================
 * THE INTERACTION #1675 ALREADY ANTICIPATED, AND WHY IT IS CHECKED HERE
 * ============================================================================
 *
 * `companies` is shared by four models (#1636), and `Company`'s own tenancy /
 * identity field is also named `companyId`. So stamping `companyId` onto an
 * integration module row makes it look, field-for-field, like a Company row —
 * and #1675 records that `Company.deleteOne({ companyId })` matched exactly
 * such a row.
 *
 * That is the one way this fix could make things WORSE rather than better, so
 * it is not taken on trust. `models/Company.js:198` already refuses a row
 * positively stamped as a secondary type (`COMPANY_TABLE_FOREIGN_TYPES`), and
 * the final block exercises that against a row carrying the new `companyId` to
 * confirm the existing defence covers the shape this change introduces. If
 * that guard ever regresses, this fix becomes the thing that arms it, so the
 * check belongs with the fix rather than only in #1675's own suite.
 */

const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');

const OWN = 'company-own-2040';
const OTHER = 'company-other-2040';

const VALID_BODY = {
  IntegrationID: 'INT-2040',
  ToolName: 'Slack',
  Description: 'Chat notifications',
  Link: 'https://slack.com/integration',
};

const makeRes = () => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn().mockReturnThis(),
});

describe('#2040 createIntegrationModule persists the caller company', () => {
  let integrationModel;
  let createIntegrationModule;
  let res;
  let next;

  beforeEach(() => {
    jest.resetModules();
    // Mock the MODEL the controller writes through (#2038's destination), so
    // the object actually handed to the write is observable. The real model is
    // exercised separately below.
    jest.doMock(path.join(REPO, 'models/integrationModel'), () => ({
      create: jest.fn(),
      findByIntegrationId: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    integrationModel = require(path.join(REPO, 'models/integrationModel'));
    integrationModel.create.mockResolvedValue({ row_id: 'r1', ...VALID_BODY });
    // eslint-disable-next-line global-require
    ({ createIntegrationModule } = require(path.join(REPO, 'controllers/integrationController')));
    res = makeRes();
    next = jest.fn();
  });

  afterEach(() => {
    // `dontMock`, not just `resetModules`. `jest.doMock` registers against the
    // module PATH and that registration outlives `resetModules`, so without
    // this the real-model block below silently receives the stub — the #1387
    // order-dependence shape, which reads as "the fix does not work" rather
    // than "the test lies". Recorded on
    // tests/security/integrationModuleWritePath.test.js, which hit it for real.
    jest.dontMock(path.join(REPO, 'models/integrationModel'));
    jest.resetModules();
    jest.restoreAllMocks();
  });

  /** The object actually handed to the write. */
  const written = () => integrationModel.create.mock.calls[0][0];

  const req = (body, user) => ({ body, params: {}, user });

  it('exports createIntegrationModule, so these cases cannot pass vacuously', () => {
    expect(typeof createIntegrationModule).toBe('function');
  });

  it('writes companyId from the JWT onto the record', async () => {
    // RED before the fix: the four destructured fields were the entire write,
    // so the row reached a readable table with no company on it.
    await createIntegrationModule(
      req({ ...VALID_BODY }, { userId: 'u1', role: 'admin', companyId: OWN }),
      res,
      next
    );

    expect(integrationModel.create).toHaveBeenCalledTimes(1);
    expect(written()).toHaveProperty('companyId', OWN);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('NEGATIVE CONTROL: the legitimate write still succeeds end to end', async () => {
    // Without this, every cross-tenant assertion in this file would also pass
    // against a controller that refused all writes — the classic way a
    // tenancy suite becomes vacuous.
    const created = { row_id: 'r1', ...VALID_BODY, companyId: OWN };
    integrationModel.create.mockResolvedValue(created);

    await createIntegrationModule(
      req({ ...VALID_BODY }, { userId: 'u1', role: 'admin', companyId: OWN }),
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(created);
    expect(next).not.toHaveBeenCalled();
    // And the four original fields are still carried — the fix adds a field,
    // it does not replace the payload.
    expect(written()).toMatchObject(VALID_BODY);
  });

  it('a caller from company A cannot set companyId to company B via req.body', async () => {
    // The #1203 write-side tenancy override. The sibling's pre-#1013 code was
    // `req.user?.companyId || req.body.companyId`, harmless only because the
    // whole expression was dead; now that the value reaches the write, that
    // fallback would be a live override. The JWT is the only source.
    await createIntegrationModule(
      req({ ...VALID_BODY, companyId: OTHER }, { userId: 'u1', role: 'admin', companyId: OWN }),
      res,
      next
    );

    expect(written()).toHaveProperty('companyId', OWN);
    expect(written().companyId).not.toBe(OTHER);
  });

  it('ignores every tenancy ALIAS a caller might send instead of companyId', async () => {
    // #970 catalogues six spellings of the tenancy key. An explicit field list
    // is what keeps a second one from riding along and being resolved by a
    // later scoped read in preference to the server-pinned value — the reason
    // the fix must not become a `{ ...req.body }` spread.
    await createIntegrationModule(
      req(
        {
          ...VALID_BODY,
          companyId: OTHER,
          company_id: OTHER,
          CompanyID: OTHER,
          companyID: OTHER,
          company: OTHER,
          tenantId: OTHER,
        },
        { userId: 'u1', role: 'admin', companyId: OWN }
      ),
      res,
      next
    );

    const row = written();
    expect(row).toHaveProperty('companyId', OWN);
    expect(Object.values(row)).not.toContain(OTHER);
  });

  it('does not leak the raw body into the write', async () => {
    // A spread would re-admit arbitrary caller-authored columns, including
    // `row_id` and the `_type` discriminator the shared table depends on.
    await createIntegrationModule(
      req(
        { ...VALID_BODY, row_id: 'forged', _type: 'company', isAdmin: true },
        { userId: 'u1', role: 'admin', companyId: OWN }
      ),
      res,
      next
    );

    const row = written();
    expect(row).not.toHaveProperty('row_id');
    expect(row).not.toHaveProperty('isAdmin');
    expect(row._type).toBeUndefined();
    expect(row).toHaveProperty('companyId', OWN);
  });

  it('refuses the write when the caller has no company, rather than storing an unattributable row', async () => {
    // Writing an unattributable row IS the defect, so a scopeless caller must
    // not be able to create one by another route. Denying is safe: the shared
    // read gate already denies indeterminable tenancy rather than allowing it
    // (#970), and this mirrors the sibling exactly.
    await createIntegrationModule(
      req({ ...VALID_BODY }, { userId: 'u1', role: 'admin' }),
      res,
      next
    );

    expect(integrationModel.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('refuses the write when there is no authenticated user at all', async () => {
    await createIntegrationModule(req({ ...VALID_BODY }), res, next);

    expect(integrationModel.create).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('a missing-field body is still 400, not 403', async () => {
    // The company check must not swallow client errors. A 403 here would
    // relabel "you forgot IntegrationID" as "you are not allowed", which is
    // both wrong and the kind of thing that hides the real cause in support.
    //
    // The model throws `Validation failed: …` as a PLAIN Error, so the
    // controller's `/^Validation failed:/` branch is what renders the 400.
    integrationModel.create.mockRejectedValue(new Error('Validation failed: IntegrationID is required'));

    await createIntegrationModule(
      req({ ToolName: 'Slack' }, { userId: 'u1', role: 'admin', companyId: OWN }),
      res,
      next
    );

    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.status).not.toHaveBeenCalledWith(403);
  });

  it('still propagates an unrecognised database error to next()', async () => {
    const dbError = new Error('Database connection failed');
    integrationModel.create.mockRejectedValue(dbError);

    await createIntegrationModule(
      req({ ...VALID_BODY }, { userId: 'u1', role: 'admin', companyId: OWN }),
      res,
      next
    );

    expect(next).toHaveBeenCalledWith(dbError);
  });
});

describe('#2040 the companyId is on the row that is actually STORED', () => {
  /**
   * The block above mocks the model, so it proves the controller HANDS a
   * companyId to the write. That is necessary and not sufficient: a model that
   * dropped unknown keys would satisfy it while storing nothing. This block
   * runs the REAL `models/integrationModel` with only the transport stubbed,
   * and reads the row back through the model's own guarded read.
   */
  let createIntegrationModule;
  let zerodbService;
  let res;
  let next;
  let rows;

  beforeEach(() => {
    jest.resetModules();
    rows = [];
    // Stub only the TRANSPORT — the seam tests/setup.js already mocks — so
    // `validateIntegration`, the uniqueness pre-check and the `_type` stamp all
    // execute for real. A mock placed ABOVE the behaviour under test cannot
    // observe that behaviour; recorded on integrationModuleWritePath.test.js,
    // where mocking `createModel` wholesale reported missing 400s the real
    // controller was returning correctly.
    // eslint-disable-next-line global-require
    zerodbService = require(path.join(REPO, 'services/zerodbService'));
    zerodbService.insertRow = jest.fn(async (table, doc) => ({
      data: [{ row_id: 'r1', row_data: doc }],
    }));
    // `queryTable`, NOT `queryRows`: `findOne` pages through `_scanPagesFor`,
    // which calls `queryTable`. Stubbing the wrong name leaves the read seeing
    // an empty table and makes a stored-row assertion look unfixed.
    zerodbService.queryTable = jest.fn(async () => ({
      data: rows.map((r, i) => ({ row_id: `seed-${i}`, row_data: r })),
    }));
    // eslint-disable-next-line global-require
    ({ createIntegrationModule } = require(path.join(REPO, 'controllers/integrationController')));
    res = makeRes();
    next = jest.fn();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  it('the stored row carries both the _type stamp and the server-pinned companyId', async () => {
    await createIntegrationModule(
      { body: { ...VALID_BODY }, params: {}, user: { companyId: OWN } },
      res,
      next
    );

    expect(zerodbService.insertRow).toHaveBeenCalledTimes(1);
    const stored = zerodbService.insertRow.mock.calls[0][1];
    // Both, together. `_type` without `companyId` is #2038's state; `companyId`
    // without `_type` would make the row indistinguishable from a company.
    expect(stored._type).toBe('integration_module');
    expect(stored.companyId).toBe(OWN);
  });

  it('the row reads back through the model with its company intact', async () => {
    await createIntegrationModule(
      { body: { ...VALID_BODY }, params: {}, user: { companyId: OWN } },
      res,
      next
    );

    rows = [zerodbService.insertRow.mock.calls[0][1]];

    // eslint-disable-next-line global-require
    const integrationModel = require(path.join(REPO, 'models/integrationModel'));
    await expect(integrationModel.findByIntegrationId(VALID_BODY.IntegrationID)).resolves.toMatchObject({
      IntegrationID: VALID_BODY.IntegrationID,
      _type: 'integration_module',
      companyId: OWN,
    });
  });

  it('nothing is stored at all when the caller has no company', async () => {
    await createIntegrationModule(
      { body: { ...VALID_BODY }, params: {}, user: {} },
      res,
      next
    );

    expect(zerodbService.insertRow).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('#2040 adding companyId does not make the row readable as a Company (#1675)', () => {
  /**
   * The one way this fix could be a net LOSS, and the reason it is checked
   * here rather than left to #1675's own suite.
   *
   * `companies` is shared by four models and `Company`'s own identity field is
   * also named `companyId`, so a TENANTED integration module row is
   * field-for-field Company-shaped. `models/Company.js:262` carries the comment
   *
   *     // #1636: never exploitable today (no foreign row carries a companyId),
   *     // but it must stay that way if one ever gains the field.
   *
   * This change is precisely that event: it is the first write in the repo to
   * put a `companyId` on a foreign row of the `companies` table. So the
   * conditional that guard was written against becomes true here, and the
   * guard stops being hypothetical.
   *
   * `isCompanyRow` is module-PRIVATE (checked: `Company.isCompanyRow` is
   * undefined), so this is asserted BEHAVIOURALLY — seed the fake table with
   * the tenanted row and perform a real `Company` read. A predicate re-derived
   * in the test could agree with a copy of the rule while the real rule drifts,
   * and a `typeof === 'function'` fallback would pass vacuously.
   */
  let Company;
  let zerodbService;
  let rows;

  const tenantedModuleRow = {
    IntegrationID: VALID_BODY.IntegrationID,
    ToolName: 'Slack',
    companyId: OWN,
    _type: 'integration_module',
  };

  const genuineCompanyRow = { companyId: OWN, name: 'Real Co', CompanyType: 'startup' };

  beforeEach(() => {
    jest.resetModules();
    rows = [];
    // eslint-disable-next-line global-require
    zerodbService = require(path.join(REPO, 'services/zerodbService'));
    zerodbService.queryTable = jest.fn(async () => ({
      data: rows.map((r, i) => ({ row_id: `seed-${i}`, row_data: r })),
    }));
    // eslint-disable-next-line global-require
    Company = require(path.join(REPO, 'models/Company'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  it('CONTROL: a genuine company row with the same companyId still reads back', async () => {
    // Without this the next case would also pass against a `findByCompanyId`
    // that returned null for everything — the guard refusing all rows reads
    // identically to the guard discriminating correctly.
    rows = [genuineCompanyRow];

    await expect(Company.findByCompanyId(OWN)).resolves.toMatchObject({ name: 'Real Co' });
  });

  it('a Company read does NOT return the tenanted integration module row', async () => {
    // Same `companyId`, different `_type`. Pre-#1675 this matched.
    rows = [tenantedModuleRow];

    await expect(Company.findByCompanyId(OWN)).resolves.toBeNull();
  });

  it('a Company list read excludes it while keeping the real company', async () => {
    // The list seam as well as the single read: #1636's reported instances were
    // unfiltered list reads feeding search results and analytics.
    rows = [tenantedModuleRow, genuineCompanyRow];

    const found = await Company.find({});
    expect(found.map((r) => r.name)).toEqual(['Real Co']);
    expect(found.some((r) => r.IntegrationID)).toBe(false);
  });

  it('the integration model still reads its OWN row back once companyId is on it', async () => {
    // The mirror half: the new field must not break the `IntegrationID`
    // presence predicate `models/integrationModel.js` reads with.
    rows = [tenantedModuleRow];

    // eslint-disable-next-line global-require
    const integrationModel = require(path.join(REPO, 'models/integrationModel'));
    await expect(
      integrationModel.findByIntegrationId(VALID_BODY.IntegrationID)
    ).resolves.toMatchObject({ companyId: OWN, _type: 'integration_module' });
  });
});

describe('#2040 parity with the sibling hardened in #1013', () => {
  /**
   * The issue's own argument is that the two controllers are "otherwise
   * identical in shape, so whatever the answer is, it should probably match".
   * Asserting the parity keeps that true as both files change, instead of
   * leaving it as a claim in a commit message.
   */
  const fs = require('fs');

  /**
   * COMMENTS ARE STRIPPED before any of these assertions run, and that is
   * load-bearing rather than tidiness. Both controllers carry long docblocks
   * that QUOTE the very patterns being banned — `integrationController`'s
   * #1994 note contains the literal string "`{ ...req.body }` spread" while
   * the code has no spread at all. Measured: without stripping, the
   * "no `...req.body`" case failed on the unmodified tree for the wrong
   * reason, i.e. it reported a defect that was not there, which is the
   * false-positive twin of a vacuous pass. A source-text guard has to read
   * code or it is reading documentation about code.
   */
  const stripComments = (src) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

  const integrationSrc = stripComments(
    fs.readFileSync(path.join(REPO, 'controllers/integrationController.js'), 'utf8')
  );
  const trackerSrc = stripComments(
    fs.readFileSync(path.join(REPO, 'controllers/investmentTrackerController.js'), 'utf8')
  );

  it('stripping comments left real code behind, so these cases are not reading an empty string', () => {
    // An over-greedy strip would delete the file and make every `not.toMatch`
    // below pass trivially.
    expect(integrationSrc).toMatch(/async function createIntegrationModule/);
    expect(trackerSrc).toMatch(/async function trackInvestment/);
  });

  it('the sibling is still the template this is copied from', () => {
    // If #1013's shape is ever removed from the sibling, the rest of this
    // block would compare against nothing.
    expect(trackerSrc).toMatch(/req\.user\?\.companyId/);
    expect(trackerSrc).toMatch(/403/);
  });

  it('pins companyId from req.user, exactly as the sibling does', () => {
    expect(integrationSrc).toMatch(/req\.user\?\.companyId/);
  });

  it('carries NO req.body fallback for companyId', () => {
    // The #1203 shape, asserted on the source because its absence is the
    // property — there is no input that distinguishes "no fallback" from
    // "a fallback that happened not to fire" once the JWT value is present.
    expect(integrationSrc).not.toMatch(/companyId\s*=\s*req\.user\?\.companyId\s*\|\|/);
    expect(integrationSrc).not.toMatch(/req\.body\.companyId/);
  });

  it('answers 403 rather than writing a company-less row', () => {
    expect(integrationSrc).toMatch(/403/);
  });

  it('keeps the field list explicit rather than spreading req.body', () => {
    expect(integrationSrc).not.toMatch(/\.\.\.req\.body/);
  });
});

describe('#2040 the deprecated alias announces itself', () => {
  /**
   * #2053 landed part 1 — canonical `/` plus the doubled path kept as an alias
   * — and recorded the deprecation only in a SOURCE COMMENT. A comment is
   * invisible to the callers who need to migrate and to anyone deciding when
   * the alias can be deleted.
   *
   * The alias exists on the premise that an external caller "cannot be ruled
   * out" because there is no read endpoint and no request log to consult. That
   * premise is also the problem: without a signal, the condition #2053 set for
   * removal — "once a release has passed and nothing is observed calling it" —
   * can never be evaluated, so the alias becomes permanent by default. A logged
   * warning is what makes "nothing is observed calling it" an observation
   * rather than an assumption.
   *
   * Two signals, because they serve different audiences:
   *   - `Deprecation` / `Sunset` response headers (RFC 8594) tell the CALLER.
   *   - a logged warning tells US, and is the one that makes removal decidable.
   *
   * Asserted through a real mounted router, for the same reason the route-path
   * test is: these are properties of the composed request, not of the file.
   */
  const MOUNT = '/api/v1/integration-modules';

  let request;
  let express;
  let logger;

  const buildApp = () => {
    jest.resetModules();
    jest.doMock(path.join(REPO, 'middleware/authMiddleware'), () => ({
      authenticateToken: (req, _res, next) => {
        req.user = { role: 'admin', companyId: OWN };
        next();
      },
    }));
    jest.doMock(path.join(REPO, 'middleware/rbacMiddleware'), () => ({
      hasRole: () => (_req, _res, next) => next(),
    }));
    jest.doMock(path.join(REPO, 'controllers/integrationController'), () => ({
      createIntegrationModule: (_req, res) => res.status(201).json({ ok: true }),
    }));

    // eslint-disable-next-line global-require
    logger = require(path.join(REPO, 'utils/logger'));
    jest.spyOn(logger, 'warn').mockImplementation(() => {});

    // eslint-disable-next-line global-require
    express = require('express');
    // eslint-disable-next-line global-require
    request = require('supertest');
    // eslint-disable-next-line global-require
    const router = require(path.join(REPO, 'routes/v1/integrationModuleRoutes'));
    const app = express();
    app.use(express.json());
    app.use(MOUNT, router);
    app.use((_req, res) => res.status(404).json({ message: 'Route not found' }));
    return app;
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.dontMock(path.join(REPO, 'middleware/authMiddleware'));
    jest.dontMock(path.join(REPO, 'middleware/rbacMiddleware'));
    jest.dontMock(path.join(REPO, 'controllers/integrationController'));
    jest.resetModules();
  });

  it('the alias answers with a Deprecation header', async () => {
    const app = buildApp();
    const res = await request(app).post(`${MOUNT}/integration-modules`).send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(res.headers).toHaveProperty('deprecation');
  });

  it('the alias names its replacement, so the header is actionable', async () => {
    // A bare `Deprecation: true` tells a caller it is wrong without telling it
    // what to do. The canonical path has to be in the response.
    const app = buildApp();
    const res = await request(app).post(`${MOUNT}/integration-modules`).send(VALID_BODY);

    const pointer = `${res.headers.link || ''} ${res.headers.sunset || ''} ${res.headers.warning || ''}`;
    expect(pointer).toContain(MOUNT);
  });

  it('the alias logs a warning, which is what makes removal decidable', async () => {
    const app = buildApp();
    await request(app).post(`${MOUNT}/integration-modules`).send(VALID_BODY);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/deprecat/i);
  });

  it('CONTROL: the CANONICAL path carries no deprecation signal at all', async () => {
    // Without this, a router that deprecated BOTH paths — or set the header in
    // shared middleware — would pass every case above while telling every
    // caller, including correct ones, that they are wrong.
    const app = buildApp();
    const res = await request(app).post(MOUNT).send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(res.headers).not.toHaveProperty('deprecation');
    expect(res.headers).not.toHaveProperty('sunset');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('CONTROL: the alias still actually works', async () => {
    // Deprecating must not mean breaking. The whole point of keeping the alias
    // is that an unknown caller keeps working through one release.
    const app = buildApp();
    const res = await request(app).post(`${MOUNT}/integration-modules`).send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
  });

  it('a REJECTED caller does not emit the "alias in use" warning', async () => {
    // The log line's only job is to answer "is anyone still calling the old
    // path?", and that answer has to mean a caller who got through. If the
    // announcement ran before `requireAdmin`, every unauthorized probe would
    // log as a live caller and the alias could never be retired — the signal
    // would defeat its own purpose. Hence the middleware order
    // `requireAdmin` -> `announceDeprecatedAlias`, asserted here rather than
    // left to the reading of the route line.
    jest.resetModules();
    jest.doMock(path.join(REPO, 'middleware/authMiddleware'), () => ({
      authenticateToken: (req, _res, next) => { req.user = { role: 'employee' }; next(); },
    }));
    jest.doMock(path.join(REPO, 'middleware/rbacMiddleware'), () => ({
      hasRole: () => (_req, res) => res.status(403).json({ message: 'forbidden' }),
    }));
    jest.doMock(path.join(REPO, 'controllers/integrationController'), () => ({
      createIntegrationModule: (_req, res) => res.status(201).json({ ok: true }),
    }));

    // eslint-disable-next-line global-require
    const log = require(path.join(REPO, 'utils/logger'));
    jest.spyOn(log, 'warn').mockImplementation(() => {});
    // eslint-disable-next-line global-require
    const ex = require('express');
    // eslint-disable-next-line global-require
    const req2 = require('supertest');
    // eslint-disable-next-line global-require
    const router = require(path.join(REPO, 'routes/v1/integrationModuleRoutes'));
    const app = ex();
    app.use(ex.json());
    app.use(MOUNT, router);

    const res = await req2(app).post(`${MOUNT}/integration-modules`).send(VALID_BODY);

    expect(res.status).toBe(403);
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('#2040 no read or list endpoint was added', () => {
  /**
   * Scoping a READ is the half that depends on the unresolved product
   * question, so this change must not quietly create one. There is no
   * read/list route for these rows today (#2040 says so, and `grep` agrees);
   * pinning that keeps the write-only fix honest about its scope.
   */
  const fs = require('fs');

  it('the router still declares only POST handlers', () => {
    const routerSrc = fs.readFileSync(path.join(REPO, 'routes/v1/integrationModuleRoutes.js'), 'utf8');
    expect(routerSrc).toMatch(/router\.post\(/);
    expect(routerSrc).not.toMatch(/router\.(get|put|patch|delete)\(/);
  });

  it('the controller still exports only the create handler', () => {
    // eslint-disable-next-line global-require
    const controller = require(path.join(REPO, 'controllers/integrationController'));
    expect(Object.keys(controller).sort()).toEqual(['createIntegrationModule']);
  });
});
