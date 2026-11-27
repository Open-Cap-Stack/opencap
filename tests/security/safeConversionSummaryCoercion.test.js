/**
 * Issue #2034 — SAFE conversion totals concatenate instead of summing.
 *
 * ZeroDB returns numeric row fields as STRINGS for real rows (#1220, measured
 * on live data) and the base model enforces neither declared types nor
 * `required` (#1189). `+=` on a string CONCATENATES:
 *
 *     let total = 0;
 *     total += '100000';   // '0100000'
 *     total += '250000';   // '0100000250000'   <- not 350000
 *
 * `services/safeConversionService.js` documents this family at length at
 * :121-137 and :36-39, and #1779/#1786 already fixed several sites in this file
 * and its sibling `safeDilutionService.js`. Two sites in
 * `getCompanyConversionSummary` were never reached by that sweep.
 *
 * WHY FIX A FUNCTION WITH NO CALLER. #2034 is explicit that
 * `getCompanyConversionSummary` is unreachable through the API — the only
 * reference outside the file is a jest mock in
 * `tests/security/safeConversionOwnership.test.js:46`, which stubs it and never
 * calls the real implementation. Verified: no controller, route or service
 * calls it.
 *
 * It is fixed anyway on this file's own stated reasoning, quoted in the issue:
 * "a dead function that is silently wrong is worse than no function, because
 * the next person to wire it up reasonably assumes it works." The same standard
 * already applied to `calculateMultiSAFEDilution` and `calculateMFNTerms`.
 *
 * A THIRD SITE, NOT IN #2034's REPORT, AND THIS ONE IS REACHABLE.
 *
 * `models/SAFEConversion.js:414`:
 *
 *     return conversions.reduce((total, conv) => total + (conv.sharesIssued || 0), 0);
 *
 * `|| 0` does NOT coerce — `'100000' || 0` is the string `'100000'` — so this
 * concatenates exactly like the two `+=` sites. It matters more than they do on
 * the model's own account (:121): "`getTotalSharesForRound` is the one that
 * matters most: it sums `sharesIssued` across the rows a read returns, and that
 * figure is **how many shares a funding round issued**."
 *
 * Unlike the summary, it has real callers and a real test suite
 * (`tests/security/safeConversionRoundScope.test.js`), so it is not latent.
 * That suite's own fixtures use NUMBERS, which is why its tenancy assertions
 * pass while the string case — the normal shape for a stored row — was never
 * exercised.
 *
 * A concatenated share count is not a cosmetic total: '0100000250000' is a
 * hundred billion shares, and it is the number a round's own issuance is read
 * from.
 */

const SAFEConversionService = require('../../services/safeConversionService');
const SAFEConversion = require('../../models/SAFEConversion');

const COMPANY = 'COMP-2034';
const ROUND = 'FR-2034';

/**
 * Conversion rows shaped the way ZeroDB really returns them: every numeric
 * field a STRING, and `conversionId` present so the model's own
 * `isConversionRow` presence filter (#1398 family) keeps them.
 */
const stringRows = () => ([
  {
    row_id: 'cv-1',
    conversionId: 'CONV-1',
    companyId: COMPANY,
    fundingRoundId: ROUND,
    status: 'executed',
    sharesIssued: '100000',
    pricePerShare: '2.50',
    safeTerms: { investmentAmount: '250000' },
    calculation: { methodUsed: 'valuation_cap' }
  },
  {
    row_id: 'cv-2',
    conversionId: 'CONV-2',
    companyId: COMPANY,
    fundingRoundId: ROUND,
    status: 'executed',
    sharesIssued: '250000',
    pricePerShare: '2.00',
    safeTerms: { investmentAmount: '500000' },
    calculation: { methodUsed: 'discount' }
  }
]);

describe('#2034 SAFE conversion totals must sum, not concatenate', () => {
  describe('getCompanyConversionSummary (latent — no caller, fixed anyway)', () => {
    const summaryOver = async (rows) => {
      const original = SAFEConversion.find;
      SAFEConversion.find = async () => rows;
      try {
        return await SAFEConversionService.getCompanyConversionSummary(COMPANY);
      } finally {
        SAFEConversion.find = original;
      }
    };

    it('sums string sharesIssued instead of concatenating', async () => {
      const summary = await summaryOver(stringRows());

      // Pre-fix: '0100000250000' — a hundred billion shares.
      expect(summary.totalSharesIssued).toBe(350000);
      expect(typeof summary.totalSharesIssued).toBe('number');
    });

    it('sums string investmentAmount instead of concatenating', async () => {
      const summary = await summaryOver(stringRows());

      // Pre-fix: '0250000500000'.
      expect(summary.totalInvestmentConverted).toBe(750000);
      expect(typeof summary.totalInvestmentConverted).toBe('number');
    });

    it('still sums plain numbers correctly', async () => {
      const rows = stringRows().map((r) => ({
        ...r,
        sharesIssued: Number(r.sharesIssued),
        safeTerms: { investmentAmount: Number(r.safeTerms.investmentAmount) }
      }));

      const summary = await summaryOver(rows);
      expect(summary.totalSharesIssued).toBe(350000);
      expect(summary.totalInvestmentConverted).toBe(750000);
    });

    it('counts only executed conversions toward the money totals', async () => {
      const rows = [
        ...stringRows(),
        {
          row_id: 'cv-3',
          conversionId: 'CONV-3',
          companyId: COMPANY,
          fundingRoundId: ROUND,
          status: 'pending',
          sharesIssued: '999999',
          safeTerms: { investmentAmount: '999999' },
          calculation: { methodUsed: 'valuation_cap' }
        }
      ];

      const summary = await summaryOver(rows);
      // The pending row must appear in the status census but NOT in the totals.
      expect(summary.total).toBe(3);
      expect(summary.byStatus.pending).toBe(1);
      expect(summary.byStatus.executed).toBe(2);
      expect(summary.totalSharesIssued).toBe(350000);
      expect(summary.totalInvestmentConverted).toBe(750000);
    });

    it('treats an absent or unparseable amount as zero rather than NaN', async () => {
      // A missing figure must not poison the whole total. `numericField`'s
      // default-0 fallback is correct HERE — unlike #1809, where a 0 fallback
      // on a strike price would have written a $0 cost basis into a tax ledger
      // — because an absent amount contributing nothing to a census total is
      // the honest reading, and the alternative is NaN for every other row.
      const rows = [
        stringRows()[0],
        {
          row_id: 'cv-bad',
          conversionId: 'CONV-BAD',
          companyId: COMPANY,
          fundingRoundId: ROUND,
          status: 'executed',
          sharesIssued: null,
          safeTerms: { investmentAmount: 'n/a' },
          calculation: { methodUsed: 'discount' }
        }
      ];

      const summary = await summaryOver(rows);
      expect(summary.totalSharesIssued).toBe(100000);
      expect(summary.totalInvestmentConverted).toBe(250000);
      expect(Number.isFinite(summary.totalSharesIssued)).toBe(true);
      expect(Number.isFinite(summary.totalInvestmentConverted)).toBe(true);
    });

    it('survives a row with no safeTerms at all', async () => {
      const rows = [
        stringRows()[0],
        {
          row_id: 'cv-noterms',
          conversionId: 'CONV-NT',
          companyId: COMPANY,
          fundingRoundId: ROUND,
          status: 'executed',
          sharesIssued: '50000',
          calculation: { methodUsed: 'discount' }
        }
      ];

      // Pre-fix this threw on `conversion.safeTerms.investmentAmount`.
      const summary = await summaryOver(rows);
      expect(summary.totalSharesIssued).toBe(150000);
      expect(summary.totalInvestmentConverted).toBe(250000);
    });

    it('survives a row with no calculation object, instead of throwing', async () => {
      // `const method = conversion.calculation.methodUsed` was read bare, so a
      // conversion row missing `calculation` threw a TypeError and took down
      // the whole summary — not a wrong number, no number at all. Neither
      // nested object is guaranteed on a stored row (#1189: declared
      // `required` is never enforced), and this reads the SHARED securities
      // table, so a row shaped by a sibling model can reach here.
      //
      // This case exists because a mutant that removed the `?.` SURVIVED the
      // first pass of this suite. Added rather than shipping the change
      // unguarded.
      const rows = [
        stringRows()[0],
        {
          row_id: 'cv-nocalc',
          conversionId: 'CONV-NC',
          companyId: COMPANY,
          status: 'executed',
          sharesIssued: '50000',
          safeTerms: { investmentAmount: '125000' }
        }
      ];

      const summary = await summaryOver(rows);

      // The row still contributes its money, and is still counted by status.
      expect(summary.totalSharesIssued).toBe(150000);
      expect(summary.totalInvestmentConverted).toBe(375000);
      expect(summary.byStatus.executed).toBe(2);
      // It simply has no method to bucket under — which must not become an
      // 'undefined' key masquerading as a real conversion method.
      expect(Object.keys(summary.byMethod)).toEqual(['valuation_cap']);
      expect(summary.byMethod).not.toHaveProperty('undefined');
    });

    it('does not create an "undefined" method bucket from a null methodUsed', async () => {
      const summary = await summaryOver([{
        row_id: 'cv-nullm',
        conversionId: 'CONV-NM',
        companyId: COMPANY,
        status: 'executed',
        sharesIssued: '1000',
        safeTerms: { investmentAmount: '1000' },
        calculation: { methodUsed: null }
      }]);

      expect(summary.byMethod).toEqual({});
      expect(summary.totalSharesIssued).toBe(1000);
    });

    it('returns zeroed totals for a company with no conversions', async () => {
      const summary = await summaryOver([]);
      expect(summary.total).toBe(0);
      expect(summary.totalSharesIssued).toBe(0);
      expect(summary.totalInvestmentConverted).toBe(0);
    });

    it('never returns a string for either total, for any row shape', async () => {
      // The core invariant, stated once over hostile input.
      const hostile = ['100000', 100000, null, undefined, '', '   ', 'n/a', [], {}, false];
      for (const value of hostile) {
        const summary = await summaryOver([{
          row_id: 'cv-h',
          conversionId: 'CONV-H',
          companyId: COMPANY,
          status: 'executed',
          sharesIssued: value,
          safeTerms: { investmentAmount: value },
          calculation: { methodUsed: 'discount' }
        }]);

        expect(typeof summary.totalSharesIssued).toBe('number');
        expect(typeof summary.totalInvestmentConverted).toBe('number');
        expect(Number.isFinite(summary.totalSharesIssued)).toBe(true);
        expect(Number.isFinite(summary.totalInvestmentConverted)).toBe(true);
      }
    });
  });

  describe('getTotalSharesForRound — the third site, and it IS reachable', () => {
    /**
     * Stubbed at the TRANSPORT, not at `SAFEConversion.find`.
     *
     * `find` is overridden at models/SAFEConversion.js:545 to apply
     * `onlyConversions`, the #1398-family presence filter over the shared
     * `securities` table. Replacing `find` would bypass that filter and make
     * the row-type assertions below vacuous — my first version of this harness
     * did exactly that and reported the non-conversion row as counted, which is
     * how I found out the code was right and the test was wrong.
     *
     * Rows are handed over in ZeroDB's real wrapped `{row_id, row_data}` shape,
     * and the filter is deliberately NOT honoured, because ZeroDB accepts and
     * ignores a filter on a `row_data` field — so a query-term-only "fix" could
     * not pass vacuously. Mirrors the harness in
     * tests/security/safeConversionRoundScope.test.js, which exists for this
     * same table and the same reason.
     */
    const totalOver = async (rows) => {
      jest.resetModules();
      // eslint-disable-next-line global-require
      const zerodb = require('../../services/zerodbService');
      const saved = {
        queryTable: zerodb.queryTable,
        queryRows: zerodb.queryRows,
        withRetry: zerodb._withRetry,
        projectId: zerodb.projectId
      };

      zerodb._withRetry = async (f) => f();
      zerodb.projectId = 'proj-test';
      zerodb.queryTable = async (_table, opts) => {
        const skip = (opts && opts.skip) || 0;
        const limit = opts && opts.limit;
        const page = rows.slice(skip, limit ? skip + limit : undefined);
        return { rows: page.map((r) => ({ row_id: r.row_id, row_data: r })) };
      };
      zerodb.queryRows = zerodb.queryTable;

      try {
        // eslint-disable-next-line global-require
        const model = require('../../models/SAFEConversion');
        return await model.getTotalSharesForRound(ROUND, COMPANY);
      } finally {
        zerodb.queryTable = saved.queryTable;
        zerodb.queryRows = saved.queryRows;
        zerodb._withRetry = saved.withRetry;
        zerodb.projectId = saved.projectId;
        jest.resetModules();
      }
    };

    it('sums string sharesIssued instead of concatenating', async () => {
      // Pre-fix: '0100000250000'. This figure is, per the model's own comment
      // at :121, "how many shares a funding round issued".
      expect(await totalOver(stringRows())).toBe(350000);
    });

    it('returns a number, never a string', async () => {
      const total = await totalOver(stringRows());
      expect(typeof total).toBe('number');
      expect(Number.isFinite(total)).toBe(true);
    });

    it('still sums plain numbers, the shape the existing suite uses', async () => {
      // tests/security/safeConversionRoundScope.test.js uses numeric fixtures,
      // which is why its tenancy assertions passed while the string case —
      // the normal shape for a stored row — was never exercised.
      const rows = stringRows().map((r) => ({ ...r, sharesIssued: Number(r.sharesIssued) }));
      expect(await totalOver(rows)).toBe(350000);
    });

    it('treats an absent sharesIssued as zero, preserving the || 0 intent', async () => {
      const rows = [
        stringRows()[0],
        { row_id: 'x', conversionId: 'CONV-X', companyId: COMPANY, fundingRoundId: ROUND, status: 'executed' }
      ];
      expect(await totalOver(rows)).toBe(100000);
    });

    it('does not count a foreign tenant\'s row, string-shaped or not', async () => {
      // The #1771/#1398 boundary must survive the coercion change. A foreign
      // row carrying a NUMERIC sharesIssued was the dangerous case the model
      // documents at :123-126; it must still be excluded.
      const rows = [
        ...stringRows(),
        {
          row_id: 'cv-foreign',
          conversionId: 'CONV-FOREIGN',
          companyId: 'COMP-OTHER',
          fundingRoundId: ROUND,
          status: 'executed',
          sharesIssued: '999999'
        }
      ];
      expect(await totalOver(rows)).toBe(350000);
    });

    it('does not count a non-conversion row from the shared securities table', async () => {
      // No `conversionId`, so the model's presence filter must drop it even
      // though it carries a plausible sharesIssued.
      const rows = [
        ...stringRows(),
        { row_id: 'sc-1', companyId: COMPANY, fundingRoundId: ROUND, status: 'executed', sharesIssued: '888888' }
      ];
      expect(await totalOver(rows)).toBe(350000);
    });
  });
});
