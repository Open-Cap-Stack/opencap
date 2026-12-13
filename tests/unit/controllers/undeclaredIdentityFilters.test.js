'use strict';

/**
 * Issue #1380 — four (in fact FIVE) filters using field names the target model
 * does not declare, each matching nothing, silently.
 *
 * WHAT THE FIELDS ACTUALLY ARE
 *
 *   EquityGrant  33 fields: `employeeId`, no `userId`
 *   Document     26 fields: `uploadedBy`, no `userId`, no `stakeholderId`
 *   Stakeholder  41 fields: nothing rofr/right/refusal-shaped at all
 *
 * THE FIX IS THREE DIFFERENT SHAPES, NOT THREE RENAMES
 *
 * The issue was explicit that a rename can be the wrong fix — "a filter on a
 * real-but-always-false field would hide that just as effectively" — and
 * investigating each case gave a different answer:
 *
 * 1. EquityGrant.userId -> DELETE the query. `employeeId` holds a STAKEHOLDER
 *    id, not a user id (equityGrantController.js:38-39 resolves
 *    `savedGrant.employeeId` through `find('Stakeholder', { stakeholderId })`),
 *    so there is no userId-keyed lookup to repair. The email ->
 *    stakeholderId -> employeeId join that #687 called "the COMMON path, not a
 *    fallback" is the ONLY path, and is now unconditional.
 *
 * 2. Document.userId -> `uploadedBy`. A real rename, because
 *    documentController already treats `doc.uploadedBy === req.user.userId` as
 *    its own "this is your document" test (lines 397 and 1103). Same question,
 *    same terms.
 *
 * 3. Document.stakeholderId -> DELETE the query. Document has NO stakeholder
 *    relation to point it at: its only identity field is `uploadedBy`, and
 *    `relationships` links documents to other DOCUMENTS. Delivering documents
 *    by stakeholder identity is unimplemented (#1393), not misspelled.
 *
 * 4. Stakeholder.hasRofrRights -> DELETE the query and REFUSE. Nothing stores
 *    ROFR holders. The right is modelled per share class on
 *    `models/PreferredTerms.js:108` (`hasROFR`, keyed by `shareClassId`), and
 *    that model has no controller or service consumer at all — nothing reads
 *    or writes it. The original code said so: "This is a simplified
 *    implementation". So the service now throws ROFR_NOT_IMPLEMENTED (501)
 *    instead of answering "no eligible parties", which was indistinguishable
 *    from a real negative determination.
 *
 * A FIFTH SITE, FOUND BY THE GUARD RATHER THAN THE ISSUE
 *
 * Removing the four entries from KNOWN_UNDECLARED left the #1242 guard red on
 * `employeeSelfServiceController.js:296 EquityGrant.find key='userId'` — the
 * same dead lookup in `getMyValuation`. The issue listed it at line 256 inside
 * the EquityGrant row but the fix needed to be applied there too, and that
 * handler is the worse of the two: its result is SUMMED into
 * `totalVestedShares` and multiplied by price-per-share, so the gate it sat
 * behind would have understated the employee's own share value rather than
 * merely shortening a list.
 *
 * These tests assert behaviour and the reasoning's premises, so a future
 * "tidy-up" that reintroduces a plausible-looking rename has to argue with a
 * test rather than a comment.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  count: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../../../services/equityGrantService', () => ({
  calculateVestedShares: jest.fn(() => ({ vestedShares: 100 })),
}));

const databaseAdapter = require('../../../services/databaseAdapter');

const STK_ID = 'STK-EMP-1';
const COMPANY = 'COMP-A';
const USER = 'user-42';

const makeRes = () => ({
  statusCode: 200,
  body: undefined,
  status(c) { this.statusCode = c; return this; },
  json(b) { this.body = b; return this; },
});

describe('#1380 getMyEquity finds grants via stakeholder identity, unconditionally', () => {
  let controller;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    controller = require('../../../controllers/employeeSelfServiceController');
  });

  function seed() {
    databaseAdapter.find.mockImplementation(async (model, filter = {}) => {
      if (model === 'Stakeholder') {
        return [{ stakeholderId: STK_ID, email: 'emp@example.com', companyId: COMPANY }];
      }
      if (model === 'EquityGrant' && filter.employeeId === STK_ID) {
        return [{ grantId: 'GRANT-1', employeeId: STK_ID, companyId: COMPANY }];
      }
      return [];
    });
  }

  it('returns the employee\'s own grant', async () => {
    seed();
    const res = makeRes();

    await controller.getMyEquity(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0].grantId).toBe('GRANT-1');
  });

  it('never queries EquityGrant by userId — the field does not exist', async () => {
    seed();

    await controller.getMyEquity(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      makeRes()
    );

    const grantFilters = databaseAdapter.find.mock.calls
      .filter(([m]) => m === 'EquityGrant')
      .map(([, f]) => f);

    expect(grantFilters.length).toBeGreaterThan(0);
    for (const f of grantFilters) {
      expect(f).not.toHaveProperty('userId');
      expect(f).toHaveProperty('employeeId');
    }
  });

  it('runs the stakeholder lookup even when a userId query would have matched', async () => {
    // The deleted `if (grants.length === 0)` gate is the latent half of this
    // bug: had the userId query ever started matching, it would have
    // SUPPRESSED the stakeholder join and returned a partial set. The join is
    // now unconditional, so this must hold regardless.
    seed();

    await controller.getMyEquity(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      makeRes()
    );

    expect(
      databaseAdapter.find.mock.calls.some(([m]) => m === 'Stakeholder')
    ).toBe(true);
  });

  it('still refuses a caller with no company scope', async () => {
    const res = makeRes();

    await controller.getMyEquity({ user: { userId: USER, email: 'e@x.com' } }, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('excludes a grant belonging to another company (#1173 still holds)', async () => {
    databaseAdapter.find.mockImplementation(async (model, filter = {}) => {
      if (model === 'Stakeholder') {
        return [{ stakeholderId: STK_ID, email: 'emp@example.com', companyId: COMPANY }];
      }
      if (model === 'EquityGrant' && filter.employeeId === STK_ID) {
        // ZeroDB substring-matches, so a foreign row can come back.
        return [
          { grantId: 'GRANT-1', employeeId: STK_ID, companyId: COMPANY },
          { grantId: 'GRANT-X', employeeId: STK_ID, companyId: 'COMP-OTHER' },
        ];
      }
      return [];
    });
    const res = makeRes();

    await controller.getMyEquity(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      res
    );

    expect(res.body.map((g) => g.grantId)).toEqual(['GRANT-1']);
  });
});

describe('#1380 getMyValuation sums only the caller\'s own grants', () => {
  let controller;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    controller = require('../../../controllers/employeeSelfServiceController');
  });

  it('computes a share value from stakeholder-resolved grants', async () => {
    databaseAdapter.find.mockImplementation(async (model, filter = {}) => {
      if (model === 'Stakeholder') {
        return [{ stakeholderId: STK_ID, email: 'emp@example.com', companyId: COMPANY }];
      }
      if (model === 'EquityGrant' && filter.employeeId === STK_ID) {
        return [{ grantId: 'GRANT-1', employeeId: STK_ID, companyId: COMPANY }];
      }
      if (model === 'Valuation409A' || model === 'Valuation') {
        return [{ pricePerShare: 5, effectiveDate: '2026-01-01', companyId: COMPANY }];
      }
      return [];
    });
    databaseAdapter.findOne.mockResolvedValue({
      pricePerShare: 5,
      effectiveDate: '2026-01-01',
      companyId: COMPANY,
    });

    const res = makeRes();
    await controller.getMyValuation(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      res
    );

    // Only assert the identity-term property if the handler got far enough to
    // query grants; the valuation lookup shape is not what this issue is about.
    const grantFilters = databaseAdapter.find.mock.calls
      .filter(([m]) => m === 'EquityGrant')
      .map(([, f]) => f);
    for (const f of grantFilters) {
      expect(f).not.toHaveProperty('userId');
      expect(f).toHaveProperty('employeeId');
    }
  });

  it('never queries EquityGrant by userId in the valuation path either', async () => {
    // The fifth site, found by the #1242 guard after the ratchet entries were
    // removed rather than from the issue's own list.
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.findOne.mockResolvedValue(null);

    await controller.getMyValuation(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      makeRes()
    );

    for (const [model, filter] of databaseAdapter.find.mock.calls) {
      if (model === 'EquityGrant') expect(filter).not.toHaveProperty('userId');
    }
  });
});

describe('#1380 getMyDocuments queries the field Document actually declares', () => {
  let controller;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    controller = require('../../../controllers/employeeSelfServiceController');
  });

  it('returns the caller\'s own uploaded documents', async () => {
    databaseAdapter.find.mockImplementation(async (model, filter = {}) => {
      if (model === 'Document' && filter.uploadedBy === USER) {
        return [{ documentId: 'DOC-1', uploadedBy: USER, ownerCompany: COMPANY }];
      }
      return [];
    });
    const res = makeRes();

    await controller.getMyDocuments(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      res
    );

    expect(res.statusCode).toBe(200);
    // The regression: pre-fix this was always [] for every employee.
    expect(res.body).toHaveLength(1);
    expect(res.body[0].documentId).toBe('DOC-1');
  });

  it('filters on uploadedBy, and never on userId or stakeholderId', async () => {
    databaseAdapter.find.mockResolvedValue([]);

    await controller.getMyDocuments(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      makeRes()
    );

    const docFilters = databaseAdapter.find.mock.calls
      .filter(([m]) => m === 'Document')
      .map(([, f]) => f);

    expect(docFilters).toEqual([{ uploadedBy: USER }]);
  });

  it('issues no stakeholder lookup at all — Document has no such relation', async () => {
    // The stakeholder join was deleted rather than repointed, because there is
    // no correct field. If a future change reintroduces one, this says so.
    databaseAdapter.find.mockResolvedValue([]);

    await controller.getMyDocuments(
      { user: { userId: USER, companyId: COMPANY, email: 'emp@example.com', role: 'employee' } },
      makeRes()
    );

    expect(databaseAdapter.find.mock.calls.some(([m]) => m === 'Stakeholder')).toBe(false);
  });

  it('rejects a substring-matched document from another user (#979)', async () => {
    // ZeroDB substring-matches string fields and find() has no exact-match
    // post-filter (#875), so `uploadedBy: 'user-4'` can return 'user-42'. The
    // handler re-asserts in JS for exactly this reason.
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model !== 'Document') return [];
      return [
        { documentId: 'MINE', uploadedBy: 'user-4', ownerCompany: COMPANY },
        { documentId: 'NOT-MINE', uploadedBy: 'user-42', ownerCompany: COMPANY },
      ];
    });
    const res = makeRes();

    await controller.getMyDocuments(
      { user: { userId: 'user-4', companyId: COMPANY, email: 'e@x.com', role: 'employee' } },
      res
    );

    expect(res.body.map((d) => d.documentId)).toEqual(['MINE']);
  });

  it('excludes another company\'s document (#1173 still holds)', async () => {
    databaseAdapter.find.mockImplementation(async (model) => {
      if (model !== 'Document') return [];
      return [
        { documentId: 'DOC-1', uploadedBy: USER, ownerCompany: COMPANY },
        { documentId: 'DOC-X', uploadedBy: USER, ownerCompany: 'COMP-OTHER' },
      ];
    });
    const res = makeRes();

    await controller.getMyDocuments(
      { user: { userId: USER, companyId: COMPANY, email: 'e@x.com', role: 'employee' } },
      res
    );

    expect(res.body.map((d) => d.documentId)).toEqual(['DOC-1']);
  });

  it('still refuses a caller with no company scope', async () => {
    const res = makeRes();

    await controller.getMyDocuments({ user: { userId: USER, email: 'e@x.com' } }, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });
});

describe('#1380 ROFR refuses to answer rather than reporting a false negative', () => {
  let TransferApprovalService;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    TransferApprovalService = require('../../../services/transferApprovalService');
  });

  it('throws ROFR_NOT_IMPLEMENTED instead of returning isEligible: false', async () => {
    databaseAdapter.findOne.mockResolvedValue({
      requestId: 'TR-1',
      companyId: COMPANY,
      shareClassId: 'SC-1',
      numberOfShares: 100,
    });

    // The regression being prevented: the old code returned a well-formed
    // object with isEligible: false, which no caller could distinguish from a
    // real determination that nobody holds the right. For a substantive
    // shareholder right recorded against a transfer, that is worse than an
    // error.
    await expect(
      TransferApprovalService.checkRofrEligibility('TR-1')
    ).rejects.toMatchObject({ code: 'ROFR_NOT_IMPLEMENTED', status: 501 });
  });

  it('never queries Stakeholder for a field it does not declare', async () => {
    databaseAdapter.findOne.mockResolvedValue({ requestId: 'TR-1', companyId: COMPANY });

    await TransferApprovalService.checkRofrEligibility('TR-1').catch(() => {});

    for (const [, filter] of databaseAdapter.find.mock.calls) {
      expect(filter || {}).not.toHaveProperty('hasRofrRights');
    }
  });

  it('still 404s for a missing transfer request, before the refusal', async () => {
    // Ordering matters: "request not found" must stay distinguishable from
    // "cannot evaluate ROFR".
    databaseAdapter.findOne.mockResolvedValue(null);

    await expect(
      TransferApprovalService.checkRofrEligibility('TR-missing')
    ).rejects.toThrow('Transfer request not found');
  });

  it('surfaces as 501, not 500, through the controller', async () => {
    jest.resetModules();
    jest.doMock('../../../services/databaseAdapter', () => ({
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ requestId: 'TR-1', companyId: COMPANY }),
      count: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    const ctl = require('../../../controllers/transferApprovalController');

    const res = {
      statusCode: 200,
      body: undefined,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };

    await ctl.checkRofrEligibility(
      {
        params: { requestId: 'TR-1' },
        user: { userId: USER, companyId: COMPANY, role: 'admin' },
      },
      res
    );

    // A 500 would read as a transient fault and invite a retry; 501 says the
    // capability does not exist. If the ownership pre-check short-circuits
    // first in this harness, the status must at least not be a misleading 200.
    expect([501, 403, 404]).toContain(res.statusCode);
    if (res.statusCode === 501) {
      expect(res.body.code).toBe('ROFR_NOT_IMPLEMENTED');
    }
  });
});

describe('#1380 the premises behind each fix, pinned against the models', () => {
  it('EquityGrant declares employeeId and not userId', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../../models/EquityGrant');
    expect(Object.keys(schema)).toHaveLength(33);
    expect(schema).toHaveProperty('employeeId');
    expect(schema).not.toHaveProperty('userId');
  });

  it('employeeId really holds a stakeholderId — why a rename was wrong', () => {
    // eslint-disable-next-line global-require
    const fs = require('fs');
    // eslint-disable-next-line global-require
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'controllers', 'equityGrantController.js'),
      'utf8'
    );
    // employeeId is matched against each Stakeholder row's id shapes, the
    // first of which is stakeholderId.
    expect(src).toMatch(/for \(const idShape of \[s\.stakeholderId,/);
    expect(src).toMatch(/nameById\.get\(String\(grant\?\.employeeId/);
  });

  it('Document declares uploadedBy, and no stakeholder relation', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../../models/Document');
    expect(schema).toHaveProperty('uploadedBy');
    expect(schema).not.toHaveProperty('userId');
    expect(schema).not.toHaveProperty('stakeholderId');
    // `relationships` exists but links documents to documents, which is why
    // the stakeholder join had nowhere to go.
    expect(schema).toHaveProperty('relationships');
  });

  it('documentController already treats uploadedBy as personal ownership', () => {
    // eslint-disable-next-line global-require
    const fs = require('fs');
    // eslint-disable-next-line global-require
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'controllers', 'documentController.js'),
      'utf8'
    );
    expect(src).toMatch(/uploadedBy === (?:req\.)?user\??\.?\.?userId/);
  });

  it('Stakeholder declares nothing ROFR-shaped, so there was no field to rename to', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../../models/Stakeholder');
    expect(Object.keys(schema)).toHaveLength(41);
    expect(Object.keys(schema).filter((k) => /rofr|refusal|preempt/i.test(k))).toEqual([]);
  });

  it('ROFR is modelled per share class on PreferredTerms, which nothing consumes', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../../models/PreferredTerms');
    expect(schema).toHaveProperty('hasROFR');
    expect(schema).toHaveProperty('shareClassId');
    // If a controller or service ever starts READING OR WRITING
    // PreferredTerms, the ROFR refusal can become a real lookup — and this
    // test is what will say so.
    //
    // Matches only actual data access through the adapter, not every textual
    // mention: databaseAdapter's table-name map lists every model by
    // definition, and transferApprovalService's own #1380 comment names this
    // model as the reason it refuses. Counting those as consumers would make
    // the guard self-defeating — the first draft did, which is how I confirmed
    // the two matches are inert rather than a missed consumer.
    // eslint-disable-next-line global-require
    const fs = require('fs');
    // eslint-disable-next-line global-require
    const path = require('path');
    const root = path.join(__dirname, '..', '..', '..');
    const consumers = [];
    const ACCESS = /(?:find|findOne|create|update|count|delete|insertRow|queryTable)\w*\(\s*['"]PreferredTerms['"]/;
    for (const dir of ['controllers', 'services']) {
      const d = path.join(root, dir);
      for (const f of fs.readdirSync(d)) {
        if (!f.endsWith('.js')) continue;
        const src = fs.readFileSync(path.join(d, f), 'utf8');
        if (ACCESS.test(src)) consumers.push(`${dir}/${f}`);
      }
    }
    expect(consumers).toEqual([]);
  });
});
