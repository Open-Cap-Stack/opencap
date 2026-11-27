/**
 * Issue #1920: option-pool-summary's `byShareClass` groups grants by
 * `grant.shareClassId`, a field `EquityGrant`'s schema does not declare and no
 * server write path sets.
 *
 * What these tests pin, in the order the facts were established:
 *
 *  1. For a grant row shaped like the ones the three real write paths produce,
 *     `byShareClass` is `{}` — an absent key, not an error, sitting beside a
 *     correctly populated `byGrantType` built from the same grants. A reader
 *     comparing the two concludes no grant is associated with any share class.
 *
 *  2. The issue says the grouping is *structurally impossible*. It is not, and
 *     that is worse than if it were. All three grant write paths spread
 *     caller-supplied data (`req.body` / extracted `data`) into the row, and
 *     `stripTenancyFields` is a tenancy DENYLIST, not a field allowlist — so a
 *     caller who happens to send `shareClassId` gets it persisted (#1189 lets
 *     ZeroDB store undeclared fields), and that one grant then appears in
 *     `byShareClass` while its siblings do not. The section is therefore not
 *     reliably empty: it is a breakdown of whichever subset of grants had the
 *     field smuggled in, presented as a breakdown of all of them.
 *
 *  3. `byShareClass`'s share totals are a strict SUBSET of `byGrantType`'s
 *     whenever any grant lacks the field. Two breakdowns of the same grants
 *     that do not sum to the same total is the defect a consumer can actually
 *     observe.
 *
 * Mocked only at the databaseAdapter boundary; the service under test is real.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn()
}));

const equityPlanReportService = require('../../../services/equityPlanReportService');
const databaseAdapter = require('../../../services/databaseAdapter');
const EquityGrant = require('../../../models/EquityGrant');

const COMPANY_ID = 'COMP-1920';

const SHARE_CLASSES = [
  { name: 'Common', authorizedShares: 1000000, dilutedShares: 800000, ownershipPercentage: 80 },
  { name: 'Preferred Series A', authorizedShares: 200000, dilutedShares: 150000, ownershipPercentage: 20 }
];

/**
 * Grants shaped the way the real write paths produce them:
 * controllers/equityGrantController.js:188 and :621, and
 * controllers/dataRoomExtractController.js:386. None of the three sets a
 * share class, and the schema declares no field for one.
 */
const SCHEMA_SHAPED_GRANTS = [
  { grantId: 'G-1', companyId: COMPANY_ID, grantType: 'ISO', numberOfShares: 10000, exercisedShares: 2500 },
  { grantId: 'G-2', companyId: COMPANY_ID, grantType: 'NSO', numberOfShares: 5000, exercisedShares: 0 },
  { grantId: 'G-3', companyId: COMPANY_ID, grantType: 'RSU', numberOfShares: 3000, exercisedShares: 1000 }
];

const stubReads = (grants) => {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'EquityGrant') return grants;
    if (model === 'ShareClass') return SHARE_CLASSES;
    return [];
  });
};

const sumShares = (breakdown) =>
  Object.values(breakdown).reduce((total, bucket) => total + bucket.totalShares, 0);

describe('Issue #1920: option pool summary share-class breakdown', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('the field the grouping reads', () => {
    it('is not declared on the EquityGrant schema', () => {
      expect(Object.keys(EquityGrant.schema)).not.toContain('shareClassId');
    });
  });

  describe('a response built from schema-shaped grants', () => {
    it('reports no share-class breakdown at all, beside a populated grant-type one', async () => {
      stubReads(SCHEMA_SHAPED_GRANTS);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      // The grant-type breakdown proves the grants were read and aggregated.
      expect(Object.keys(report.byGrantType).sort()).toEqual(['ISO', 'NSO', 'RSU']);
      expect(sumShares(report.byGrantType)).toBe(18000);

      // Pre-fix this is `{}` — present, empty, and indistinguishable from a
      // genuine "no grant has a share class" answer.
      expect(report.byShareClass).toBeUndefined();
    });

    it('does not advertise a share-class dimension the data cannot support', async () => {
      stubReads(SCHEMA_SHAPED_GRANTS);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      expect(Object.prototype.hasOwnProperty.call(report, 'byShareClass')).toBe(false);
    });
  });

  describe('the half the issue called structurally impossible, which is not', () => {
    it('does not let a caller-smuggled share class become a partial breakdown', async () => {
      // One grant carries shareClassId because a caller sent it in the request
      // body and every grant write path spreads caller data; the other two are
      // schema-shaped. Pre-fix, byShareClass describes only the first grant.
      stubReads([
        { ...SCHEMA_SHAPED_GRANTS[0], shareClassId: 'SC-COMMON' },
        SCHEMA_SHAPED_GRANTS[1],
        SCHEMA_SHAPED_GRANTS[2]
      ]);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      expect(report.byShareClass).toBeUndefined();
      // The grant-type breakdown still covers all three, unchanged.
      expect(sumShares(report.byGrantType)).toBe(18000);
    });

    it('keeps every remaining breakdown summing to the same share total', async () => {
      stubReads([
        { ...SCHEMA_SHAPED_GRANTS[0], shareClassId: 'SC-COMMON' },
        { ...SCHEMA_SHAPED_GRANTS[1], shareClassId: 'SC-PREF-A' },
        SCHEMA_SHAPED_GRANTS[2]
      ]);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      // Pre-fix: byShareClass summed to 15000 against byGrantType's 18000 —
      // two breakdowns of one grant set that disagree by a whole grant.
      const breakdowns = Object.keys(report).filter((k) => k.startsWith('by'));
      expect(breakdowns).toEqual(['byGrantType']);
      expect(sumShares(report.byGrantType)).toBe(report.grantedShares);
    });
  });

  describe('what the report still reports', () => {
    it('keeps the real share classes of the company, which are a genuine relation', async () => {
      stubReads(SCHEMA_SHAPED_GRANTS);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      // `shareClasses` is read straight off ShareClass rows, not grouped from
      // grants, so it is real data and must survive the fix.
      expect(report.shareClasses).toHaveLength(2);
      expect(report.shareClasses.map((sc) => sc.name)).toEqual([
        'Common',
        'Preferred Series A'
      ]);
      expect(report.totalPoolShares).toBe(950000);
      expect(report.totalAuthorizedShares).toBe(1200000);
    });

    it('still coerces ZeroDB string numerics in the grant-type breakdown', async () => {
      // #1811 migrated this file to numericField. Removing the byShareClass
      // block must not disturb the sibling coercion four lines above it.
      stubReads([
        { grantId: 'G-S', companyId: COMPANY_ID, grantType: 'ISO', numberOfShares: '10000', exercisedShares: '2500' },
        { grantId: 'G-S2', companyId: COMPANY_ID, grantType: 'ISO', numberOfShares: '5000', exercisedShares: '0' }
      ]);

      const report = await equityPlanReportService.generateOptionPoolSummary(COMPANY_ID);

      expect(report.byGrantType.ISO.totalShares).toBe(15000);
      expect(report.byGrantType.ISO.exercisedShares).toBe(2500);
      expect(report.grantedShares).toBe(15000);
    });
  });
});
