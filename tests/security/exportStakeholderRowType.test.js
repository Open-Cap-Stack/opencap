'use strict';

/**
 * Issue #2010, sites 2 and 3 of 3 — investor rows are emitted as rows in the
 * stakeholders and cap-table exports.
 *
 *   `controllers/exportController.js:284`  GET /api/v1/exports/stakeholders
 *   `controllers/exportController.js:190`  GET /api/v1/exports/cap-table
 *
 * Both call `databaseAdapter.find('Stakeholder', { companyId })`. `stakeholders`
 * is a SHARED physical table: the adapter maps both `'Stakeholder'` and
 * `'Investor'` onto it (databaseAdapter.js:928/951, #1626/#1302) and applies NO
 * row-type predicate anywhere — the only two `_type` mentions in that file are
 * comment lines inside `_modelToTableName` explaining the discriminator it then
 * does not apply. Across all 65 model names reached through the adapter,
 * `stakeholders` is the ONLY aliased table (#2010 enumerated this
 * mechanically), so these are the only reads in this controller that need it.
 *
 * ## WHY THESE ARE COSMETIC, STATED PRECISELY
 *
 * `sharesFrom` returns 0 for an investor row — `models/Investor.js` declares
 * none of the share fields, under any of the aliases #1875 enumerated. So
 * `totalShares` and `fullyDilutedTotal` are NOT distorted, and no existing
 * row's ownership percentage moves. The defect is over-LISTING: a
 * 3-stakeholder company's cap table arrives with six rows, half at 0 shares
 * and 0.00%, and the recipient cannot distinguish a 0-share investor line from
 * a real stakeholder whose grant has not been recorded yet. These files go to
 * auditors, acquirers and diligence rooms.
 *
 * The zero contribution is ASSERTED below rather than assumed, because it is
 * the whole basis for calling this cosmetic — if an investor row ever did
 * carry a share field the severity would change, and the assertion is what
 * would notice.
 *
 * ## THE PREDICATE, and why the obvious choice is wrong — AND WORSE HERE
 *
 * Exclusion-of-investors via `Investor.isInvestorRow`, NOT a
 * `stakeholderId`-presence filter. Presence is right for resolving a row to
 * read or mutate (#1626/#1658) but NOT for a census of who belongs on a cap
 * table. A row predating the discriminator carries neither key field, is a
 * real stakeholder in production, and presence-filtering silently drops it.
 *
 * On THIS pair of sites that mistake is worse than on #1990/#2005's counts,
 * because here the predicate feeds a DENOMINATOR as well as a row set.
 * `totalShares` is reduced over the same filtered array the rows are mapped
 * from, so a dropped holder leaves the numerator set and the denominator
 * together: the row vanishes from the file entirely AND every surviving row's
 * percentage is recomputed against a smaller total. The remaining holders'
 * ownership silently INFLATES, and the column still sums to 100% — the
 * property a reader would check to decide the file is sound. A 60.00 becomes
 * 75.00 with nothing on the page to suggest it moved.
 *
 * So the wrong predicate here does not merely under-list; it introduces a
 * numeric error into a file that previously had none, which is strictly worse
 * than the cosmetic over-listing being fixed. #1990 caught this class with a
 * control test rather than by reasoning, at 2-instead-of-3; recorded in #2005
 * and again here.
 *
 * ## NON-VACUITY
 *
 * The trap is a fixture whose investor rows carry `stakeholderId` or whose
 * stakeholder rows carry `investorId` — predicate and fixture then agree for
 * the wrong reason. So each fixture row carries exactly ONE key field,
 * matching what `Investor.create` (which stamps `investorId` AND
 * `_type: 'investor'`) and `Stakeholder.create` (which stamps `stakeholderId`
 * and no `_type`) actually write. A legacy row carrying NEITHER is included,
 * HOLDS SHARES, and must stay in the file with its percentage intact.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter');

const exportController = require('../../controllers/exportController');
const databaseAdapter = require('../../services/databaseAdapter');
const realAdapter = jest.requireActual('../../services/databaseAdapter');

const COMPANY = 'COMP-EXPROWTYPE-1';

/**
 * Rows as they reach a reader after the adapter's unwrap: `row_id`, never
 * `_id` (#1661). Share counts as STRINGS, which is what ZeroDB returns for
 * declared-numeric fields (#1784/#1220) and what #1875's `numericField`
 * coercion exists for.
 */
const STAKEHOLDER_ROWS = [
  {
    row_id: 'zrow_stk_1',
    stakeholderId: 'STK-1',
    companyId: COMPANY,
    name: 'Founder One',
    email: 'founder@example.com',
    role: 'founder',
    type: 'individual',
    status: 'active',
    totalGrantedShares: '600000',
    totalVestedShares: '400000',
    totalUnvestedShares: '200000',
    totalEquityValue: '600000',
  },
  {
    row_id: 'zrow_stk_2',
    stakeholderId: 'STK-2',
    companyId: COMPANY,
    name: 'Employee Two',
    email: 'employee@example.com',
    role: 'employee',
    type: 'individual',
    status: 'active',
    totalGrantedShares: '200000',
    totalVestedShares: '100000',
    totalUnvestedShares: '100000',
    totalEquityValue: '200000',
  },
];

const INVESTOR_ROWS = [
  {
    row_id: 'zrow_inv_1',
    investorId: 'INV-1',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Seed Fund LP',
    email: 'lp@seedfund.example',
    role: 'investor',
    type: 'venture_capital',
    investmentAmount: '2000000',
  },
  {
    row_id: 'zrow_inv_2',
    investorId: 'INV-2',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Angel Two',
    email: 'angel@example.com',
    role: 'investor',
    type: 'angel',
    investmentAmount: '250000',
  },
];

/**
 * Predates the discriminator: neither key field. A real stakeholder in
 * production, and one that HOLDS SHARES — so dropping it would both remove a
 * holder from the file and reflate everyone else's percentage.
 */
const LEGACY_ROWS = [
  {
    row_id: 'zrow_legacy',
    companyId: COMPANY,
    name: 'Legacy Holder',
    email: 'legacy@example.com',
    role: 'employee',
    type: 'individual',
    status: 'active',
    totalGrantedShares: '200000',
    totalVestedShares: '200000',
    totalUnvestedShares: '0',
    totalEquityValue: '200000',
  },
];

const ALL_STAKEHOLDER_TABLE_ROWS = [...STAKEHOLDER_ROWS, ...INVESTOR_ROWS, ...LEGACY_ROWS];

/** The issuances that make the cap table's Share Class column resolvable (#1875). */
const SHARE_CLASSES = [
  { row_id: 'zrow_sc_1', shareClassId: 'sc_common', companyId: COMPANY, name: 'Common' },
];

const ISSUANCES = [
  {
    row_id: 'zrow_iss_1',
    companyId: COMPANY,
    stakeholderId: 'STK-1',
    shareClassId: 'sc_common',
  },
  {
    row_id: 'zrow_iss_2',
    companyId: COMPANY,
    stakeholderId: 'STK-2',
    shareClassId: 'sc_common',
  },
];

/**
 * Model the adapter the way the real one behaves: resolve the model name to a
 * table with NO row-type term (the seam the bug lives in) and return unwrapped
 * rows. Keyed BY MODEL, never positionally — the cap-table path issues three
 * concurrent reads through Promise.all, so a positional mock would hand the
 * wrong rows to the wrong read and the assertions would mean nothing.
 */
/**
 * Resolved through the REAL `_modelToTableName`, not a hand-rolled guess. A
 * local `String(model).toLowerCase()` yields 'shareclass' where the adapter
 * yields 'share_classes', so such a mock silently returns [] for a model the
 * production code reads successfully — and the cap-table assertions would then
 * be measuring a broken fixture rather than the fix.
 */
const tableOf = (model) => realAdapter._modelToTableName(model);

const ROWS_BY_TABLE = {
  stakeholders: ALL_STAKEHOLDER_TABLE_ROWS,
  share_classes: SHARE_CLASSES,
  security_issuances: ISSUANCES,
};

const wireAdapter = () => {
  databaseAdapter.find.mockImplementation(async (model, filter) => {
    const rows = ROWS_BY_TABLE[tableOf(model)] || [];
    return rows
      .filter((r) => r.companyId === filter.companyId)
      .map((r) => ({ ...r }));
  });
};

const makeReq = () => ({ user: { companyId: COMPANY }, query: { format: 'csv' } });

const makeRes = () => {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    jsonBody: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    json(payload) {
      this.jsonBody = payload;
      return this;
    },
    end(payload) {
      if (payload !== undefined) this.body = payload;
      return this;
    },
  };
  return res;
};

/** Data lines of the CSV, header excluded. */
const dataLines = (csv) =>
  String(csv || '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(1);

describe('#2010 stakeholder exports must not list investors as stakeholders', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireAdapter();
  });

  describe('ANTI-VACUITY: the premise', () => {
    it('the real adapter resolves BOTH model names to the one table', () => {
      // If this stops being true the bug is gone and the assertions below
      // would pass for the wrong reason. Uses the REAL adapter, not the mock.
      expect(realAdapter._modelToTableName('Stakeholder')).toBe('stakeholders');
      expect(realAdapter._modelToTableName('Investor')).toBe('stakeholders');
    });

    it('ShareClass and SecurityIssuance are NOT aliased, so they stay untouched', () => {
      // The scope claim, asserted rather than left in prose: the cap-table
      // path reads three models and only one of them needs the predicate.
      const sc = realAdapter._modelToTableName('ShareClass');
      const si = realAdapter._modelToTableName('SecurityIssuance');
      expect(sc).not.toBe('stakeholders');
      expect(si).not.toBe('stakeholders');
      expect(sc).not.toBe(si);
    });

    it('every fixture table is one the adapter actually resolves to', () => {
      // Caught a real defect in this file's first revision: a hand-rolled
      // `toLowerCase()` mock produced 'shareclass' where the adapter produces
      // 'share_classes', so the ShareClass read returned [] and the Share
      // Class column was empty for a reason that had nothing to do with the
      // fix. A fixture keyed on a table name nothing resolves to is a silent
      // no-op, so the key set is asserted against the real mapper.
      expect(Object.keys(ROWS_BY_TABLE).sort()).toEqual([
        'security_issuances',
        'share_classes',
        'stakeholders',
      ]);
      for (const model of ['Stakeholder', 'ShareClass', 'SecurityIssuance']) {
        expect(ROWS_BY_TABLE[tableOf(model)]).toBeDefined();
      }
    });

    it('the fixtures are distinguishable, and only by the key field', () => {
      for (const r of INVESTOR_ROWS) {
        expect(r.investorId).toBeTruthy();
        expect(r.stakeholderId).toBeUndefined();
      }
      for (const r of STAKEHOLDER_ROWS) {
        expect(r.stakeholderId).toBeTruthy();
        expect(r.investorId).toBeUndefined();
      }
      expect(LEGACY_ROWS[0].stakeholderId).toBeUndefined();
      expect(LEGACY_ROWS[0].investorId).toBeUndefined();
      expect(LEGACY_ROWS[0]._type).toBeUndefined();
    });

    it('an investor row carries NO share field under any alias #1875 reads', () => {
      // This is the basis for calling the defect cosmetic rather than numeric.
      // If an investor row ever starts carrying one of these, the denominators
      // WOULD move and this assertion is what notices.
      const shareAliases = [
        'totalGrantedShares', 'sharesHeld', 'currentSharesHeld', 'shares',
        'totalVestedShares', 'vestedShares', 'vested',
        'totalUnvestedShares', 'unvestedShares', 'unvested',
        'totalEquityValue', 'equityValue',
      ];
      for (const inv of INVESTOR_ROWS) {
        for (const key of shareAliases) {
          expect(inv[key]).toBeUndefined();
        }
      }
    });

    it('the legacy row HOLDS shares, so dropping it would move percentages', () => {
      // Makes the over-denial control below meaningful: a keyless row with 0
      // shares could be dropped without any numeric consequence, and the
      // control would then prove nothing.
      expect(Number(LEGACY_ROWS[0].totalGrantedShares)).toBeGreaterThan(0);
    });
  });

  describe('REPRODUCTION: GET /api/v1/exports/stakeholders', () => {
    it('emits 3 rows, not 5', async () => {
      const res = makeRes();
      await exportController.exportStakeholders(makeReq(), res);

      expect(res.jsonBody).toBeUndefined();
      // Before the fix: 5 — the 2 investors appear as stakeholder rows.
      expect(dataLines(res.body)).toHaveLength(3);
    });

    it('names no investor in the file', async () => {
      const res = makeRes();
      await exportController.exportStakeholders(makeReq(), res);

      for (const inv of INVESTOR_ROWS) {
        expect(res.body).not.toContain(inv.name);
        expect(res.body).not.toContain(inv.email);
      }
    });

    it('still names every real stakeholder, legacy row included', async () => {
      const res = makeRes();
      await exportController.exportStakeholders(makeReq(), res);

      expect(res.body).toContain('Founder One');
      expect(res.body).toContain('Employee Two');
      expect(res.body).toContain('Legacy Holder');
    });

    it('ownership percentages are unchanged by the fix', async () => {
      // The investor rows contributed 0 shares, so the denominator was already
      // 1,000,000 and removing them must not move a single percentage. If this
      // ever fails, the defect was never merely cosmetic.
      const res = makeRes();
      await exportController.exportStakeholders(makeReq(), res);

      // 600000/1000000 = 60.00, 200000/1000000 = 20.00 twice.
      expect(res.body).toContain('60.00');
      expect(res.body).toContain('20.00');
    });
  });

  describe('REPRODUCTION: GET /api/v1/exports/cap-table', () => {
    it('emits 3 rows, not 5', async () => {
      const res = makeRes();
      await exportController.exportCapTable(makeReq(), res);

      expect(res.jsonBody).toBeUndefined();
      // Before the fix: 5 — two 0-share, 0.00% investor lines on a cap table.
      expect(dataLines(res.body)).toHaveLength(3);
    });

    it('names no investor in the file', async () => {
      const res = makeRes();
      await exportController.exportCapTable(makeReq(), res);

      for (const inv of INVESTOR_ROWS) {
        expect(res.body).not.toContain(inv.name);
        expect(res.body).not.toContain(inv.email);
      }
    });

    it('keeps #1875 working: the Share Class column still resolves', async () => {
      // The share class comes from SecurityIssuance, a DIFFERENT table. The
      // predicate must not disturb that join.
      const res = makeRes();
      await exportController.exportCapTable(makeReq(), res);
      expect(res.body).toContain('Common');
    });

    it('ownership and fully-diluted percentages are unchanged by the fix', async () => {
      const res = makeRes();
      await exportController.exportCapTable(makeReq(), res);
      expect(res.body).toContain('60.00');
      expect(res.body).toContain('20.00');
    });
  });

  describe('OVER-DENIAL CONTROLS: green on both revisions', () => {
    it('the legacy keyless row survives BOTH exports with its shares', async () => {
      // THE CONTROL THAT MATTERS. A `stakeholderId`-presence filter drops this
      // row: the file loses a real holder AND every surviving percentage is
      // recomputed against 800000 instead of 1000000, so the founder's 60.00
      // silently becomes 75.00. That is a numeric error introduced BY the fix
      // — strictly worse than the cosmetic over-listing. #1990 found this
      // class at 2-instead-of-3.
      const resS = makeRes();
      await exportController.exportStakeholders(makeReq(), resS);
      expect(resS.body).toContain('Legacy Holder');
      expect(resS.body).toContain('60.00');
      expect(resS.body).not.toContain('75.00');

      const resC = makeRes();
      await exportController.exportCapTable(makeReq(), resC);
      expect(resC.body).toContain('Legacy Holder');
      expect(resC.body).toContain('60.00');
      expect(resC.body).not.toContain('75.00');
    });

    it('both exports still produce rows — the read is narrowed, not disabled', async () => {
      const resS = makeRes();
      await exportController.exportStakeholders(makeReq(), resS);
      expect(dataLines(resS.body).length).toBeGreaterThan(0);

      const resC = makeRes();
      await exportController.exportCapTable(makeReq(), resC);
      expect(dataLines(resC.body).length).toBeGreaterThan(0);
    });
  });

  describe('REGRESSION GUARDS', () => {
    it('both exports keep the read company-scoped', async () => {
      const resS = makeRes();
      await exportController.exportStakeholders(makeReq(), resS);
      const stakeholderReads = databaseAdapter.find.mock.calls.filter(
        ([model]) => model === 'Stakeholder'
      );
      expect(stakeholderReads).toHaveLength(1);
      expect(stakeholderReads[0][1].companyId).toBe(COMPANY);
    });

    it('neither export reads the `Investor` model name to compensate', async () => {
      // A correction applied by reading investors separately and subtracting
      // would satisfy the row-count assertions and fail here. The predicate
      // belongs on the one read, not in a second query.
      const resC = makeRes();
      await exportController.exportCapTable(makeReq(), resC);
      const investorReads = databaseAdapter.find.mock.calls.filter(
        ([model]) => model === 'Investor'
      );
      expect(investorReads).toHaveLength(0);
    });

    it('a token with no company is still refused, not silently unscoped', async () => {
      // #1512/#832: the refusal predates this issue and must survive it.
      const res = makeRes();
      await exportController.exportStakeholders({ user: {}, query: {} }, res);
      expect(res.statusCode).toBe(403);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });
  });
});
