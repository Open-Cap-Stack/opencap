/**
 * Issue #1109: services/similarityService.js has no company scoping anywhere —
 * `companyId` appears in it only as a data field, never as a filter. Routed via
 * controllers/similarityController.js and routes/v1/similarityRoutes.js, gated
 * hasRole(['super_admin','admin','founder','manager','service_provider']) —
 * five roles, four of them company-scoped. A role gate proves the caller is a
 * founder SOMEWHERE, never HERE.
 *
 * NOT A DUPLICATE FORK OF investmentSimilarityService
 *
 * The issue's first comment asks whether these two files are the same feature
 * under two names, in which case resolving the duplication would beat porting
 * #959's fix a second time. Checked before assuming: they are NOT duplicates.
 * investmentSimilarityService operates on investments (storeInvestmentVector,
 * getInvestmentRecommendations, findInvestmentClusters, batchEmbedInvestments);
 * this one operates on stakeholders and companies in separate namespaces, with
 * no method in common. Same vector-search-over-shared-namespace PATTERN,
 * entirely different data. So #959's approach is the right model to apply, and
 * there is no dead-code fork to collapse.
 *
 * THE PART THAT MAKES A RESULT FILTER ALONE INSUFFICIENT
 *
 * indexStakeholder never wrote a company into the vector metadata at all — only
 * stakeholder_id, name, role, project_id, industry, equity_holdings. So
 * filtering search results by company, the way #959's filterVectorsByCompany
 * does, would have matched NOTHING for stakeholders: the field it filters on
 * does not exist on those vectors. That fails closed, so it would not have
 * leaked — it would have silently broken the feature while looking fixed, and
 * the leak would return the moment someone "fixed" the empty results by
 * removing the filter. Stakeholder.companyId is `required: true` in the model,
 * so the data was always there; it was just never indexed. company_id is now
 * written at index time, and the filter asserts on it.
 *
 * Company vectors already carried company_id, so only the stakeholder half
 * needed that.
 *
 * Dead code today: routes/v1/similarityRoutes.js is referenced by nothing —
 * app.js has no "similarity" anywhere. No route is added here.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService');
jest.mock('../../services/vectorService');
jest.mock('../../models/Stakeholder');
jest.mock('../../models/Company');

const zerodbService = require('../../services/zerodbService');
const vectorService = require('../../services/vectorService');
const Stakeholder = require('../../models/Stakeholder');
const Company = require('../../models/Company');
const similarityService = require('../../services/similarityService');
const controller = require('../../controllers/similarityController');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const founder = { userId: 'u-f', role: 'founder', companyId: OWN };
const manager = { userId: 'u-m', role: 'manager', companyId: OWN };
const serviceProvider = { userId: 'u-sp', role: 'service_provider', companyId: OWN };
const admin = { userId: 'u-a', role: 'admin', companyId: OWN };
const platform = { userId: 'u-s', role: 'super_admin', companyId: OWN };
const scopeless = { userId: 'u-n', role: 'admin', companyId: null };

const ownStakeholder = { stakeholderId: 'SH-OWN', companyId: OWN, name: 'Mine', role: 'Founder' };
const victimStakeholder = { stakeholderId: 'SH-VICTIM', companyId: VICTIM, name: 'Theirs', role: 'Investor' };

/** Vectors in the shared stakeholders namespace, one per tenant. */
const stakeholderVectors = () => [
  { vector_metadata: { stakeholder_id: 'SH-OWN', company_id: OWN, role: 'Founder', name: 'Mine' }, similarity_score: 0.8 },
  { vector_metadata: { stakeholder_id: 'SH-VICTIM', company_id: VICTIM, role: 'Investor', name: 'Theirs' }, similarity_score: 0.95 },
];

const companyVectors = () => [
  { vector_metadata: { company_id: OWN, company_type: 'Startup', company_name: 'Mine Inc' }, similarity_score: 0.8 },
  { vector_metadata: { company_id: VICTIM, company_type: 'Fund', company_name: 'Theirs LP' }, similarity_score: 0.95 },
];

function build(user, { params = {}, body = {}, query = {} } = {}) {
  const req = { user, params, body, query };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  vectorService.generateEmbedding = jest.fn().mockResolvedValue(new Array(8).fill(0.1));
  zerodbService.searchVectors = jest.fn().mockResolvedValue({ vectors: stakeholderVectors(), search_time_ms: 1 });
  zerodbService.listVectors = jest.fn().mockResolvedValue(stakeholderVectors());
  zerodbService.upsertVector = jest.fn().mockResolvedValue({ ok: true });

  // The store honours the filter it is handed, so an unfiltered findOne returns
  // the victim's row exactly as the real one would — otherwise the assertions
  // below would be circular.
  const all = [ownStakeholder, victimStakeholder];
  Stakeholder.findOne = jest.fn(async (q = {}) =>
    all.find(s => Object.entries(q).every(([k, v]) => v === undefined || s[k] === v)) || null
  );
  Stakeholder.find = jest.fn(async (q = {}) =>
    all.filter(s => Object.entries(q || {}).every(([k, v]) => v === undefined || s[k] === v))
  );
  const companies = [
    { companyId: OWN, CompanyName: 'Mine Inc', CompanyType: 'Startup' },
    { companyId: VICTIM, CompanyName: 'Theirs LP', CompanyType: 'Fund' },
  ];
  Company.findOne = jest.fn(async (q = {}) =>
    companies.find(c => Object.entries(q).every(([k, v]) => v === undefined || c[k] === v)) || null
  );
  Company.find = jest.fn(async (q = {}) =>
    companies.filter(c => Object.entries(q || {}).every(([k, v]) => v === undefined || c[k] === v))
  );
});

describe('#1109 by-id stakeholder similarity is company-scoped', () => {
  const roles = [['founder', founder], ['manager', manager], ['service_provider', serviceProvider], ['admin', admin]];

  it.each(roles)('a %s cannot use another company\'s stakeholder as the source', async (_n, user) => {
    const { req, res } = build(user, { params: { id: 'SH-VICTIM' } });

    await controller.findSimilarStakeholdersById(req, res);

    // Either refused, or resolved to nothing — never the victim's profile.
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('resolves the source stakeholder with a company filter, not by id alone', async () => {
    const { req, res } = build(founder, { params: { id: 'SH-OWN' } });

    await controller.findSimilarStakeholdersById(req, res);

    const call = Stakeholder.findOne.mock.calls[0][0];
    expect(call.companyId).toBe(OWN);
  });

  it('still works for the caller\'s own stakeholder', async () => {
    const { req, res } = build(founder, { params: { id: 'SH-OWN' } });

    await controller.findSimilarStakeholdersById(req, res);

    expect(res.statusCode).toBe(200);
  });

  it('does not return another company\'s stakeholders among the results', async () => {
    const { req, res } = build(founder, { params: { id: 'SH-OWN' } });

    await controller.findSimilarStakeholdersById(req, res);

    expect(res.statusCode).toBe(200);
    for (const v of res.payload.similar_stakeholders) {
      expect(v.vector_metadata.company_id).toBe(OWN);
    }
    // The victim's vector scored HIGHER (0.95 vs 0.8), so a relevance-ordered
    // result without a company filter would have returned it first.
    const names = res.payload.similar_stakeholders.map(v => v.vector_metadata.name);
    expect(names).not.toContain('Theirs');
  });

  it('refuses a scopeless caller rather than searching every tenant', async () => {
    const { req, res } = build(scopeless, { params: { id: 'SH-OWN' } });

    await controller.findSimilarStakeholdersById(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('lets a platform role cross companies', async () => {
    const { req, res } = build(platform, { params: { id: 'SH-VICTIM' } });

    await controller.findSimilarStakeholdersById(req, res);

    expect(res.statusCode).toBe(200);
  });
});

describe('#1109 the body-supplied stakeholder cannot be used to probe the namespace', () => {
  it('a fabricated source profile still only returns the caller\'s company', async () => {
    // findSimilarStakeholders takes the source profile from req.body, so the
    // caller can describe any profile they like to steer the vector search.
    // That is fine as a query — what must not happen is foreign results.
    const { req, res } = build(founder, {
      body: { stakeholder: { stakeholderId: 'SH-MADE-UP', name: 'Probe', role: 'Investor', industry: 'Fintech' } },
    });

    await controller.findSimilarStakeholders(req, res);

    if (res.statusCode === 200) {
      for (const v of res.payload.similar_stakeholders) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
    } else {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it('refuses a scopeless caller on the body-driven search too', async () => {
    const { req, res } = build(scopeless, {
      body: { stakeholder: { stakeholderId: 'SH-X', name: 'X', role: 'Investor' } },
    });

    await controller.findSimilarStakeholders(req, res);

    expect(res.statusCode).toBe(403);
  });
});

describe('#1109 company similarity is company-scoped', () => {
  it('cannot use another company as the source', async () => {
    const { req, res } = build(founder, { params: { id: VICTIM } });

    await controller.findSimilarCompaniesById(req, res);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
  });

  it('does not return other companies among the results', async () => {
    zerodbService.searchVectors.mockResolvedValue({ vectors: companyVectors(), search_time_ms: 1 });
    const { req, res } = build(founder, { params: { id: OWN } });

    await controller.findSimilarCompaniesById(req, res);

    if (res.statusCode === 200) {
      for (const v of res.payload.similar_companies) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
    }
  });

  it('refuses a scopeless caller', async () => {
    const { req, res } = build(scopeless, { params: { id: OWN } });

    await controller.findSimilarCompaniesById(req, res);

    expect(res.statusCode).toBe(403);
  });
});

describe('#1109 text search endpoints are company-scoped', () => {
  it('searchStakeholdersByRole does not return another company\'s stakeholders', async () => {
    const { req, res } = build(founder, { body: { query: 'investor', limit: 10 } });

    await controller.searchStakeholdersByRole(req, res);

    if (res.statusCode === 200) {
      const list = res.payload.results || res.payload.stakeholders || [];
      for (const v of list) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
    }
  });

  it('searchCompaniesByType does not return other companies', async () => {
    zerodbService.searchVectors.mockResolvedValue({ vectors: companyVectors(), search_time_ms: 1 });
    const { req, res } = build(founder, { body: { query: 'fund', limit: 10 } });

    await controller.searchCompaniesByType(req, res);

    if (res.statusCode === 200) {
      const list = res.payload.results || res.payload.companies || [];
      for (const v of list) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
    }
  });
});

describe('#1109 index-all does not reindex every tenant', () => {
  it('indexAllStakeholders only touches the caller\'s company', async () => {
    const { req, res } = build(founder, {});

    await controller.indexAllStakeholders(req, res);

    // Stakeholder.find() took NO arguments, so it iterated every tenant's
    // stakeholders and re-embedded them on demand — a cross-tenant write and a
    // free compute-amplification primitive.
    const call = Stakeholder.find.mock.calls[0]?.[0] || {};
    expect(call.companyId).toBe(OWN);
  });

  it('indexAllCompanies only touches the caller\'s company', async () => {
    const { req, res } = build(founder, {});

    await controller.indexAllCompanies(req, res);

    const call = Company.find.mock.calls[0]?.[0] || {};
    expect(call.companyId).toBe(OWN);
  });

  it('refuses a scopeless caller rather than reindexing the platform', async () => {
    const { req, res } = build(scopeless, {});

    await controller.indexAllStakeholders(req, res);

    expect(res.statusCode).toBe(403);
    expect(zerodbService.upsertVector).not.toHaveBeenCalled();
  });

  it('a platform role may still reindex everything', async () => {
    const { req, res } = build(platform, {});

    await controller.indexAllStakeholders(req, res);

    expect(res.statusCode).toBeLessThan(400);
  });
});

describe('#1109 analytics are not platform-wide', () => {
  it('counts only the caller\'s company', async () => {
    zerodbService.listVectors = jest.fn(async (ns) =>
      ns === 'stakeholders' ? stakeholderVectors() : companyVectors()
    );
    const { req, res } = build(founder, {});

    await controller.getAnalytics(req, res);

    expect(res.statusCode).toBe(200);
    // One stakeholder and one company belong to OWN; the other of each is the
    // victim's.
    expect(res.payload.stakeholder_count).toBe(1);
    expect(res.payload.company_count).toBe(1);
    expect(res.payload.total_indexed).toBe(2);
  });

  it('does not leak another company\'s role distribution', async () => {
    zerodbService.listVectors = jest.fn(async (ns) =>
      ns === 'stakeholders' ? stakeholderVectors() : []
    );
    const { req, res } = build(founder, {});

    await controller.getAnalytics(req, res);

    // 'Investor' is the victim's stakeholder's role. Distributions are
    // aggregate but not anonymous — they disclose the shape of another
    // tenant's cap table.
    expect(Object.keys(res.payload.role_distribution)).toEqual(['Founder']);
  });

  it('refuses a scopeless caller', async () => {
    const { req, res } = build(scopeless, {});

    await controller.getAnalytics(req, res);

    expect(res.statusCode).toBe(403);
  });

  it('a platform role still sees platform-wide analytics', async () => {
    zerodbService.listVectors = jest.fn(async (ns) =>
      ns === 'stakeholders' ? stakeholderVectors() : companyVectors()
    );
    const { req, res } = build(platform, {});

    await controller.getAnalytics(req, res);

    expect(res.payload.total_indexed).toBe(4);
  });
});

describe('#1109 stakeholder vectors are indexed WITH a company (what makes the filter work)', () => {
  it('indexStakeholder writes company_id into the vector metadata', async () => {
    await similarityService.indexStakeholder(ownStakeholder);

    const metadata = zerodbService.upsertVector.mock.calls[0][2];
    // Without this, filtering results by company_id matches nothing for
    // stakeholders — failing closed, so not a leak, but silently breaking the
    // feature while looking fixed. The leak would return the moment somebody
    // "fixed" the empty results by removing the filter.
    expect(metadata.company_id).toBe(OWN);
  });

  it('indexStakeholder refuses a stakeholder with no company', async () => {
    // Stakeholder.companyId is `required: true` in the model, so a row without
    // one is corrupt data — indexing it would create a vector that no scoped
    // caller can ever see and no filter can attribute.
    await expect(
      similarityService.indexStakeholder({ stakeholderId: 'SH-ORPHAN', name: 'x', role: 'y' })
    ).rejects.toThrow();
  });

  it('indexCompany still writes company_id (it already did)', async () => {
    await similarityService.indexCompany({ companyId: OWN, CompanyName: 'Mine Inc', CompanyType: 'Startup' });

    const metadata = zerodbService.upsertVector.mock.calls[0][2];
    expect(metadata.company_id).toBe(OWN);
  });
});

describe('#1109 service-level filtering (not only the controller)', () => {
  it('a vector with no company_id is withheld from a scoped caller (#970)', async () => {
    zerodbService.searchVectors.mockResolvedValue({
      vectors: [{ vector_metadata: { stakeholder_id: 'SH-ORPHAN' }, similarity_score: 0.99 }],
      search_time_ms: 1,
    });

    const result = await similarityService.findSimilarStakeholders(ownStakeholder, 5, OWN);

    // An unattributable vector cannot be proven to be the caller's, and the
    // safe direction for an unprovable record is to withhold it — the same
    // decision #959 recorded for investments.
    expect(result.similar_stakeholders).toHaveLength(0);
  });

  it('passing no company keeps the platform-wide behaviour', async () => {
    const result = await similarityService.findSimilarStakeholders(ownStakeholder, 5, null);

    expect(result.similar_stakeholders.length).toBeGreaterThan(0);
  });
});

describe('#1109 two more handlers the issue did not list', () => {
  // Found while applying the fix: both search a shared namespace and return
  // other tenants' records as "recommendations", which is the same leak with a
  // friendlier label.
  it('findNetworkConnections does not suggest other tenants\' stakeholders', async () => {
    const { req, res } = build(founder, {
      body: { stakeholder: { stakeholderId: 'SH-OWN', name: 'Mine', role: 'Founder' } },
    });

    await controller.findNetworkConnections(req, res);

    if (res.statusCode === 200) {
      const list = res.payload.recommendations || res.payload.connections || [];
      for (const v of list) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
    } else {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it('findCompaniesForStakeholder filters the RETURNED list, not just the count', async () => {
    zerodbService.searchVectors.mockResolvedValue({ vectors: companyVectors(), search_time_ms: 1 });
    const { req, res } = build(founder, {
      body: { stakeholder: { stakeholderId: 'SH-OWN', role: 'Investor', industry: 'Fintech' } },
    });

    await controller.findCompaniesForStakeholder(req, res);

    if (res.statusCode === 200) {
      // An intermediate pass of this fix scoped total_count while leaving
      // matched_companies unfiltered — a response still carrying every
      // tenant's companies beside a count claiming fewer. Both are asserted.
      for (const v of res.payload.matched_companies) {
        expect(v.vector_metadata.company_id).toBe(OWN);
      }
      expect(res.payload.total_count).toBe(res.payload.matched_companies.length);
    }
  });

  it('both refuse a scopeless caller', async () => {
    for (const handler of ['findNetworkConnections', 'findCompaniesForStakeholder']) {
      const { req, res } = build(scopeless, {
        body: { stakeholder: { stakeholderId: 'SH-X', role: 'Investor' } },
      });

      await controller[handler](req, res);

      expect(res.statusCode).toBe(403);
    }
  });
});

describe('#1109 anti-vacuity and status quo', () => {
  it('the unfiltered store genuinely contains both tenants\' vectors', async () => {
    const vectors = stakeholderVectors();
    expect(vectors.map(v => v.vector_metadata.company_id)).toEqual([OWN, VICTIM]);
  });

  it('an unfiltered Stakeholder.findOne genuinely returns the victim', async () => {
    const found = await Stakeholder.findOne({ stakeholderId: 'SH-VICTIM' });
    expect(found).not.toBeNull();
    expect(found.companyId).toBe(VICTIM);
  });

  it('app.js still does not mount similarityRoutes', () => {
    const fs = require('fs');
    const path = require('path');
    const appSrc = fs.readFileSync(path.resolve(__dirname, '../../app.js'), 'utf8');
    // Landmine, not a live IDOR, per the issue's first comment. The code is
    // fixed; wiring it up stays a separate decision.
    expect(appSrc).not.toMatch(/similarityRoutes/);
  });
});
