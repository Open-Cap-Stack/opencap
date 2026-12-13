'use strict';

/**
 * Issue #1377 — two live sites filtered `Document` on `companyId`, a field the
 * model does not declare.
 *
 *   models/Document.js:47   ownerCompany: { type: 'string', required: true }
 *   companyId               — absent from all 26 declared fields
 *
 * so both queries matched nothing, silently, while reading as correct tenancy
 * scoping:
 *
 *   controllers/exportController.js:213  find('Document', { companyId })
 *       → document export returned an EMPTY file for every caller
 *   services/billingService.js:101       count('Document', { companyId })
 *       → document quota always 0, so plan limits never enforced
 *
 * WHY THE FIX IS NOT `{ ownerCompany }`
 *
 * Document tenancy is written under BOTH spellings into the same `documents`
 * table, which the tests below pin against the real source:
 *
 *   controllers/documentController.js:211         companyId     (createDocument)
 *   controllers/clerkyIntegrationController.js:217  ownerCompany
 *
 * and ZeroDB supports only basic equality — no OR. So filtering on either
 * single field undercounts, which is the failure mode
 * documentController.getDocumentAnalytics (~line 862) already documents at
 * length. Swapping one undeclared key for one declared key would convert a
 * visibly-empty export into a quietly-PARTIAL one — harder to notice, wrong in
 * the same direction, and for the billing quota still under-enforcing.
 *
 * WHY IT IS ALSO NOT AN UNFILTERED READ
 *
 * getDocumentAnalytics solves the no-OR problem by reading the table
 * unfiltered and scoping in JS. That is the wrong shape *here*: issue #832
 * hardened this very controller against an unfiltered read reaching ZeroDB,
 * after a self-provisioned agent token with `company_id: null` exported every
 * tenant's data through exactly that shape (confirmed live in production), and
 * left a regression test demanding every query carry the caller's companyId.
 *
 * My first draft of this fix did read unfiltered, and broke that test. The
 * #832 breach itself was still closed (`refuseIfNoCompanyScope` runs first, and
 * all 12 of its unscoped-caller assertions still passed) — but relaxing a
 * security regression test to fit a bug fix is the wrong trade, and it would
 * have dragged every tenant's documents across the process boundary on every
 * scoped export.
 *
 * So both sites issue ONE SCOPED QUERY PER SPELLING and union the results —
 * the pattern databaseAdapter._resolveById already uses for this same no-OR
 * limitation. Every query stays filtered, both spellings are found, and #832's
 * test passes unmodified.
 *
 * These tests assert the resulting BEHAVIOUR — a company sees exactly its own
 * documents under either spelling and nobody else's — rather than the shape of
 * a filter object, which is what the #1242 guard already covers.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  count: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');

// Two documents owned by company A under the TWO DIFFERENT spellings the
// codebase really writes, plus one owned by company B, plus one with no
// determinable tenancy at all.
const DOC_A_COMPANYID = {
  row_id: 'r1',
  title: 'Board Consent',
  companyId: 'COMP-A',
  type: 'legal',
  status: 'active',
};
const DOC_A_OWNERCOMPANY = {
  row_id: 'r2',
  title: 'Clerky Incorporation',
  ownerCompany: 'COMP-A',
  type: 'legal',
  status: 'active',
};
const DOC_B = {
  row_id: 'r3',
  title: "Other Tenant's Secret",
  ownerCompany: 'COMP-B',
  type: 'legal',
  status: 'active',
};
const DOC_NO_TENANCY = { row_id: 'r4', title: 'Orphan', status: 'active' };

const ALL_DOCS = [DOC_A_COMPANYID, DOC_A_OWNERCOMPANY, DOC_B, DOC_NO_TENANCY];

/**
 * Behave like ZeroDB for the two scoped queries the fixed code issues.
 *
 * The fix does NOT read the table unfiltered — issue #832 hardened this
 * controller against exactly that shape — so it issues one scoped query per
 * tenancy spelling and unions them. This mock answers each filter with the rows
 * that genuinely carry that field, and deliberately also returns a
 * SUBSTRING-matching row when asked, because ZeroDB substring-matches string
 * fields (#979) and the production code re-checks tenancy in JS for that
 * reason.
 */
function mockScopedFind(adapter, rows = ALL_DOCS) {
  adapter.find.mockImplementation(async (model, filter = {}) => {
    // The current subscription is read as an ordered list; serve whatever the
    // test configured on findOne.
    if (model === 'Subscription') {
      const subscription = await adapter.findOne('Subscription');
      return subscription ? [subscription] : [];
    }
    if (model !== 'Document') return [];
    const [key] = Object.keys(filter);
    if (!key) return rows; // an unfiltered read would see everything
    const wanted = String(filter[key]);
    // Substring semantics, as ZeroDB really behaves.
    return rows.filter((r) => r[key] !== undefined && String(r[key]).includes(wanted));
  });
}

describe('#1377 exportDocuments returns the caller\'s documents under either spelling', () => {
  let exportController;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    exportController = require('../../../controllers/exportController');
  });

  const makeRes = () => {
    const res = {
      statusCode: 200,
      headers: {},
      body: undefined,
      setHeader(k, v) {
        this.headers[k] = v;
        return this;
      },
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        this.body = b;
        return this;
      },
      send(b) {
        this.body = b;
        return this;
      },
    };
    return res;
  };

  it('exports BOTH of company A\'s documents, not zero', async () => {
    mockScopedFind(databaseAdapter);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      res
    );

    expect(res.statusCode).toBe(200);
    // The regression: pre-fix this body contained only the header row.
    expect(res.body).toContain('Board Consent');
    // And this is the half a naive `{ ownerCompany }` fix would still get
    // right while breaking the other — both must be present.
    expect(res.body).toContain('Clerky Incorporation');
  });

  it('excludes another tenant\'s document', async () => {
    mockScopedFind(databaseAdapter);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      res
    );

    expect(res.body).not.toContain("Other Tenant's Secret");
  });

  it('excludes a document whose tenancy is indeterminable (#970 deny-by-default)', async () => {
    mockScopedFind(databaseAdapter);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      res
    );

    // A row carrying no tenancy under ANY known field must not be handed to
    // whoever happens to ask. Reading unfiltered makes this reachable, so it
    // has to be asserted — it is the risk the fix introduces and closes.
    expect(res.body).not.toContain('Orphan');
  });

  it('does NOT widen a super_admin export to every tenant', async () => {
    // isCompanyScopeSatisfied would return true for a platform role and pull in
    // COMP-B's documents. The three sibling exports in this controller
    // (exportCapTable, exportStakeholders) pin strictly to the caller's own
    // company with no platform exemption, so this one must too — a bug fix is
    // the wrong place to smuggle in a cross-tenant behaviour change.
    mockScopedFind(databaseAdapter);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'super_admin' }, query: {} },
      res
    );

    expect(res.body).not.toContain("Other Tenant's Secret");
    expect(res.body).toContain('Board Consent');
  });

  it('refuses a caller with no company scope', async () => {
    const res = makeRes();

    await exportController.exportDocuments({ user: { role: 'admin' }, query: {} }, res);

    expect(res.statusCode).toBe(403);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });

  it('queries both spellings, and every query stays company-scoped (#832)', async () => {
    mockScopedFind(databaseAdapter);

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      makeRes()
    );

    const calls = databaseAdapter.find.mock.calls.filter(([m]) => m === 'Document');
    expect(calls).toHaveLength(2);

    const filters = calls.map(([, f]) => f);
    expect(filters).toEqual(
      expect.arrayContaining([{ companyId: 'COMP-A' }, { ownerCompany: 'COMP-A' }])
    );

    // #832's guarantee, asserted here too rather than relying on its own suite:
    // NO query may be unfiltered, and every one must carry the caller's own
    // company. An empty filter object is the exact shape that caused the breach.
    for (const f of filters) {
      expect(Object.keys(f).length).toBeGreaterThan(0);
      expect(Object.values(f)).toEqual(['COMP-A']);
    }
  });

  it('de-duplicates a document carrying BOTH tenancy fields', async () => {
    // A row with companyId AND ownerCompany set to this company is returned by
    // both queries. Unioning without de-duplication would export it twice,
    // which for a quota count would also over-count.
    const bothFields = {
      row_id: 'r9',
      title: 'Dual Tenancy Doc',
      companyId: 'COMP-A',
      ownerCompany: 'COMP-A',
      status: 'active',
    };
    mockScopedFind(databaseAdapter, [bothFields]);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      res
    );

    const occurrences = (res.body.match(/Dual Tenancy Doc/g) || []).length;
    expect(occurrences).toBe(1);
  });

  it('rejects a substring-matched row from another company (#979)', async () => {
    // ZeroDB substring-matches string fields, so a filter for COMP-A can
    // return COMP-A2's rows. The production code re-checks tenancy in JS for
    // exactly this reason; without that, scoping by filter alone would leak.
    const longerCompany = {
      row_id: 'r10',
      title: 'Neighbour Tenant Doc',
      companyId: 'COMP-A2',
      status: 'active',
    };
    mockScopedFind(databaseAdapter, [DOC_A_COMPANYID, longerCompany]);
    const res = makeRes();

    await exportController.exportDocuments(
      { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
      res
    );

    expect(res.body).toContain('Board Consent');
    expect(res.body).not.toContain('Neighbour Tenant Doc');
  });

  it('survives an empty or missing result set without throwing', async () => {
    for (const value of [[], null, undefined]) {
      databaseAdapter.find.mockResolvedValue(value);
      const res = makeRes();
      // eslint-disable-next-line no-await-in-loop
      await exportController.exportDocuments(
        { user: { companyId: 'COMP-A', role: 'admin' }, query: {} },
        res
      );
      expect(res.statusCode).toBe(200);
    }
  });
});

describe('#1377 the Document quota actually counts documents', () => {
  it('counts both spellings for the caller, and nobody else\'s', async () => {
    jest.resetModules();
    jest.doMock('../../../services/databaseAdapter', () => ({
      find: jest.fn(),
      count: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    const adapter = require('../../../services/databaseAdapter');
    // eslint-disable-next-line global-require
    const BillingService = require('../../../services/billingService');

    adapter.findOne.mockImplementation(async (model) => {
      if (model === 'Subscription') {
        return { companyId: 'COMP-A', planId: 'growth', status: 'active' };
      }
      if (model === 'SubscriptionPlan') {
        return { planId: 'growth', limits: { stakeholders: 50, documents: 2, users: 10 } };
      }
      return null;
    });
    adapter.count.mockResolvedValue(0);
    mockScopedFind(adapter);

    const metrics = await BillingService.getUsageMetrics('COMP-A');

    // Two documents belong to COMP-A (one per spelling); the limit is 2.
    // Pre-fix the count was 0, so a company at or over its limit was always
    // reported as using none of it — the limit could never fire.
    expect(metrics.documents.current).toBe(2);
    expect(metrics.documents.limit).toBe(2);
    expect(metrics.documents.percentUsed).toBe(100);
  });

  it('a company over its document limit is actually flagged', async () => {
    jest.resetModules();
    jest.doMock('../../../services/databaseAdapter', () => ({
      find: jest.fn(),
      count: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    }));
    // eslint-disable-next-line global-require
    const adapter = require('../../../services/databaseAdapter');
    // eslint-disable-next-line global-require
    const BillingService = require('../../../services/billingService');

    adapter.findOne.mockImplementation(async (model) => {
      if (model === 'Subscription') {
        return { companyId: 'COMP-A', planId: 'starter', status: 'active' };
      }
      if (model === 'SubscriptionPlan') {
        return { planId: 'starter', limits: { stakeholders: 50, documents: 1, users: 10 } };
      }
      return null;
    });
    adapter.count.mockResolvedValue(0);
    mockScopedFind(adapter);

    const metrics = await BillingService.getUsageMetrics('COMP-A');

    // 2 documents against a limit of 1. This is the billing-integrity half of
    // the issue: with the count stuck at 0 this assertion was unreachable, so
    // a company could exceed any plan's document limit indefinitely.
    expect(metrics.documents.current).toBe(2);
    expect(metrics.documents.current).toBeGreaterThan(metrics.documents.limit);
  });
});

describe('#1377 the premise: Document really is written under both spellings', () => {
  /**
   * The fix's whole justification is that neither single field is sufficient.
   * If that ever stops being true — say every writer is normalised onto
   * `ownerCompany` — then a plain indexed filter becomes correct and cheaper
   * than reading the table, and this suite should say so rather than leaving a
   * stale rationale in a comment. So the premise is asserted, not narrated.
   */
  it('models/Document.js declares ownerCompany and not companyId', () => {
    // eslint-disable-next-line global-require
    const { schema } = require('../../../models/Document');
    expect(Object.keys(schema)).toHaveLength(26);
    expect(schema).toHaveProperty('ownerCompany');
    expect(schema).not.toHaveProperty('companyId');
  });

  it('documentController.createDocument writes tenancy as companyId', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'controllers/documentController.js'),
      'utf8'
    );
    expect(src).toMatch(/companyId:\s*resolveTargetCompanyId\(req\)/);
  });

  it('clerkyIntegrationController writes a document row as ownerCompany', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'controllers/clerkyIntegrationController.js'),
      'utf8'
    );
    expect(src).toMatch(/ownerCompany:\s*companyId/);
    // ...into the same table the other path writes, which is what makes one
    // filter insufficient rather than just inconsistent.
    expect(src).toMatch(/DOCUMENTS_TABLE\s*=\s*'documents'/);
    expect(src).toMatch(/insertRow\(DOCUMENTS_TABLE/);
  });

  it('resourceCompanyId reads both spellings', () => {
    // eslint-disable-next-line global-require
    const { resourceCompanyId } = require('../../../middleware/companyScope');
    expect(resourceCompanyId({ companyId: 'X' })).toBe('X');
    expect(resourceCompanyId({ ownerCompany: 'X' })).toBe('X');
    // And null for a row with neither, which is what makes the orphan
    // exclusion above work.
    expect(resourceCompanyId({ title: 'no tenancy' })).toBeNull();
  });
});
