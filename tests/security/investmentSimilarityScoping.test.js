/**
 * Regression tests for issue #959
 *
 * controllers/investmentSimilarityController.js and
 * services/investmentSimilarityService.js contained ZERO occurrences of
 * `companyId` across 1090 lines. All seven routes are gated by
 * hasRole(['super_admin','admin','founder','manager','service_provider']) and
 * nothing anywhere scoped by tenant, so similarity search, recommendations,
 * analytics and clustering each ran across EVERY company's investments at once.
 *
 * Investment vectors share a single ZeroDB namespace ('investments'), so there
 * is no per-tenant collection to filter on. Tenancy therefore has to be
 * recorded in the vector metadata on write and enforced on every read — which
 * means the write path matters as much as the read paths, and the batch write
 * matters as much as the single one.
 *
 * Like #957, the severity here is not about guessing ids: analytics and
 * clustering are AGGREGATES, so a caller simply loading their own dashboard
 * received other companies' investment profile as a summary, with nothing
 * anomalous to notice.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  upsertVector: jest.fn(),
  listVectors: jest.fn(),
  searchVectors: jest.fn(),
  deleteVector: jest.fn(),
  initialize: jest.fn()
}));

const service = require('../../services/investmentSimilarityService');
const zerodbService = require('../../services/zerodbService');

const OWN = 'company-own';
const VICTIM = 'company-victim';

// The service validates embeddings against its configured dimension (768),
// so fixtures must use the real size or the write path rejects them before
// any scoping is exercised.
const EMBEDDING_DIM = 768;
const embedding = () => new Array(EMBEDDING_DIM).fill(0.1);

const vec = (investmentId, companyId, extra = {}) => ({
  vector_metadata: { investmentId, companyId, amount: 100, sector: 'fintech', investmentType: 'Seed', ...extra },
  vector_embedding: embedding(),
  similarity_score: 0.9
});

// Two companies' vectors in one namespace, with distinctive victim values so a
// leak is detectable by value and not only by whether a filter was passed.
const ALL_VECTORS = [
  vec('inv-own-1', OWN, { amount: 100 }),
  vec('inv-victim-1', VICTIM, { amount: 9000000, sector: 'biotech' }),
  vec('inv-victim-2', VICTIM, { amount: 7000000, sector: 'biotech' })
];

describe('investmentSimilarityService scopes by company (#959)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    service.clearCache?.();
    zerodbService.listVectors.mockResolvedValue(ALL_VECTORS);
    zerodbService.searchVectors.mockResolvedValue({ vectors: ALL_VECTORS, search_time_ms: 1 });
    zerodbService.upsertVector.mockResolvedValue({ id: 'v1' });
  });

  describe('filterVectorsByCompany is the single enforcement point', () => {
    it('keeps only the caller\'s rows', () => {
      const kept = service.filterVectorsByCompany(ALL_VECTORS, OWN);
      expect(kept).toHaveLength(1);
      expect(kept[0].vector_metadata.investmentId).toBe('inv-own-1');
    });

    it('excludes legacy rows with no companyId rather than sharing them', () => {
      // An unattributed investment cannot be proven to belong to the caller,
      // and the safe direction for an unprovable record is to withhold it.
      const withLegacy = [...ALL_VECTORS, vec('inv-legacy', undefined)];
      const kept = service.filterVectorsByCompany(withLegacy, OWN);
      expect(kept.map((v) => v.vector_metadata.investmentId)).not.toContain('inv-legacy');
    });

    it('returns everything for an admin tier (null company)', () => {
      expect(service.filterVectorsByCompany(ALL_VECTORS, null)).toHaveLength(3);
    });
  });

  describe('getInvestmentVector', () => {
    it("does not resolve another company's investment", async () => {
      const found = await service.getInvestmentVector('inv-victim-1', OWN);
      expect(found).toBeNull();
    });

    it('resolves the caller\'s own investment', async () => {
      const found = await service.getInvestmentVector('inv-own-1', OWN);
      expect(found?.vector_metadata?.investmentId).toBe('inv-own-1');
    });

    it('does not serve a cross-company hit out of the cache', async () => {
      // The cache is keyed only by investmentId, so one company's lookup
      // warming a vector must not let another company read it straight back.
      const asAdmin = await service.getInvestmentVector('inv-victim-1', null);
      expect(asAdmin).not.toBeNull();

      const asOther = await service.getInvestmentVector('inv-victim-1', OWN);
      expect(asOther).toBeNull();
    });
  });

  describe('findSimilarInvestments', () => {
    it("refuses another company's source investment as not-found", async () => {
      await expect(
        service.findSimilarInvestments('inv-victim-1', 10, { companyId: OWN })
      ).rejects.toThrow('Investment not found');
    });

    it("never returns another company's investments among the results", async () => {
      const result = await service.findSimilarInvestments('inv-own-1', 10, { companyId: OWN });

      const ids = result.similarInvestments.map((r) => r.investmentId);
      expect(ids).not.toContain('inv-victim-1');
      expect(ids).not.toContain('inv-victim-2');
      expect(JSON.stringify(result)).not.toContain('9000000');
    });

    it('still searches the whole namespace for an admin tier', async () => {
      const result = await service.findSimilarInvestments('inv-own-1', 10, { companyId: null });
      const ids = result.similarInvestments.map((r) => r.investmentId);
      expect(ids).toContain('inv-victim-1');
    });
  });

  describe('aggregates — the #957-shaped half of this issue', () => {
    it('analytics counts only the caller\'s investments', async () => {
      const analytics = await service.getInvestmentAnalytics(OWN);

      expect(analytics.totalInvestments).toBe(1);
      // The victim's amounts must not reach the average.
      expect(JSON.stringify(analytics)).not.toContain('9000000');
      expect(analytics.bySector?.biotech).toBeUndefined();
    });

    it('analytics stays platform-wide for an admin tier', async () => {
      const analytics = await service.getInvestmentAnalytics(null);
      expect(analytics.totalInvestments).toBe(3);
    });

    it('clustering only sees the caller\'s investments', async () => {
      const clusters = await service.findInvestmentClusters(5, OWN);
      expect(JSON.stringify(clusters)).not.toContain('inv-victim-1');
      expect(JSON.stringify(clusters)).not.toContain('9000000');
    });
  });

  describe('recommendations', () => {
    it("does not recommend another company's investments", async () => {
      const result = await service.getInvestmentRecommendations('u1', {}, 10, OWN);
      expect(JSON.stringify(result)).not.toContain('inv-victim-1');
      expect(JSON.stringify(result)).not.toContain('9000000');
    });
  });

  describe('deleteInvestmentVector', () => {
    it("refuses to delete another company's vector", async () => {
      await expect(service.deleteInvestmentVector('inv-victim-1', OWN)).rejects.toThrow(
        'Investment not found'
      );
      expect(zerodbService.deleteVector).not.toHaveBeenCalled();
    });
  });

  describe('the write path records tenancy, or nothing above can work', () => {
    it('stores companyId in the vector metadata', async () => {
      await service.storeInvestmentVector('inv-new', embedding(), {
        investmentId: 'inv-new',
        companyId: OWN
      });

      const metadata = zerodbService.upsertVector.mock.calls[0][2];
      expect(metadata.companyId).toBe(OWN);
    });

    it('carries companyId through generateInvestmentEmbedding, which the batch path uses', async () => {
      // batchEmbedInvestments hands this metadata straight to
      // storeInvestmentVector, so dropping companyId here would have left
      // bulk-embedded vectors unscoped even though single ones were fine.
      const result = await service.generateInvestmentEmbedding({
        investmentId: 'inv-batch',
        companyId: OWN,
        amount: 1,
        sector: 'fintech'
      });

      expect(result.metadata.companyId).toBe(OWN);
    });
  });
});

describe('investmentSimilarityController passes only the JWT company (#959)', () => {
  let controller;
  let svc;

  beforeAll(() => {
    jest.resetModules();
    svc = {
      generateInvestmentEmbedding: jest.fn().mockResolvedValue({
        embedding: new Array(768).fill(0.1),
        metadata: { investmentId: 'inv-1' }
      }),
      storeInvestmentVector: jest.fn().mockResolvedValue({ vectorId: 'v1' }),
      findSimilarInvestments: jest.fn().mockResolvedValue({ similarInvestments: [] }),
      getInvestmentRecommendations: jest.fn().mockResolvedValue({ recommendations: [] }),
      batchEmbedInvestments: jest.fn().mockResolvedValue({ successful: [], failed: [] }),
      getInvestmentAnalytics: jest.fn().mockResolvedValue({ totalInvestments: 0 }),
      findInvestmentClusters: jest.fn().mockResolvedValue({ clusters: [] }),
      deleteInvestmentVector: jest.fn().mockResolvedValue({ success: true })
    };
    jest.doMock('../../services/investmentSimilarityService', () => svc);
    controller = require('../../controllers/investmentSimilarityController');
  });

  const makeRes = () => ({
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    statusCode: 200
  });

  const req = (role, { companyId = OWN, params = {}, query = {}, body = {} } = {}) => ({
    params,
    query,
    body,
    user: companyId
      ? { _id: 'u', userId: 'u', role, companyId }
      : { _id: 'u', userId: 'u', role }
  });

  beforeEach(() => jest.clearAllMocks());

  it('a victim companyId in the query cannot influence the similarity scope', async () => {
    await controller.findSimilarInvestments(
      req('manager', { params: { id: 'inv-1' }, query: { companyId: VICTIM } }),
      makeRes(),
      jest.fn()
    );

    const options = svc.findSimilarInvestments.mock.calls[0][2];
    expect(options.companyId).toBe(OWN);
    expect(options.companyId).not.toBe(VICTIM);
  });

  it('the embed write is stamped with the caller\'s company, overriding the body', async () => {
    await controller.createInvestmentEmbedding(
      req('manager', { params: { id: 'inv-1' }, body: { companyId: VICTIM, amount: 1 } }),
      makeRes(),
      jest.fn()
    );

    const metadata = svc.storeInvestmentVector.mock.calls[0][2];
    expect(metadata.companyId).toBe(OWN);
  });

  it('the batch write stamps every investment, overriding any body companyId', async () => {
    await controller.batchEmbedInvestments(
      req('manager', {
        body: { investments: [{ investmentId: 'a', companyId: VICTIM }, { investmentId: 'b' }] }
      }),
      makeRes(),
      jest.fn()
    );

    const passed = svc.batchEmbedInvestments.mock.calls[0][0];
    expect(passed.every((i) => i.companyId === OWN)).toBe(true);
    expect(JSON.stringify(passed)).not.toContain(VICTIM);
  });

  it.each([
    ['getAnalytics', 'getInvestmentAnalytics'],
    ['getClusters', 'findInvestmentClusters']
  ])('%s returns nothing, not everything, for a caller with no company', async (handler, svcFn) => {
    const res = makeRes();
    await controller[handler](req('manager', { companyId: null }), res, jest.fn());

    expect(svc[svcFn]).not.toHaveBeenCalled();
  });

  it('an admin tier still gets platform-wide analytics (null scope)', async () => {
    await controller.getAnalytics(req('super_admin', { companyId: null }), makeRes(), jest.fn());

    expect(svc.getInvestmentAnalytics).toHaveBeenCalledWith(null);
  });

  it('refuses an embed write from a caller with no company rather than storing it unscoped', async () => {
    const res = makeRes();
    await controller.createInvestmentEmbedding(
      req('manager', { companyId: null, params: { id: 'inv-1' }, body: { amount: 1 } }),
      res,
      jest.fn()
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(svc.storeInvestmentVector).not.toHaveBeenCalled();
  });
});
