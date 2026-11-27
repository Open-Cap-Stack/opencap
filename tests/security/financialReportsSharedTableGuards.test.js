'use strict';

/**
 * Issue #1675 (the `financial_reports` half) — FIVE models share one physical
 * table and discriminate on nothing that works.
 *
 * | model | documentType it stamps |
 * |---|---|
 * | `models/financialReport.js`     | `financial_report`     |
 * | `models/IncomeStatement.js`     | `income_statement`     |
 * | `models/BalanceSheet.js`        | `balance_sheet`        |
 * | `models/CashFlowStatement.js`   | `cash_flow_statement`  |
 * | `models/FinancialMetrics.js`    | `financial_metrics`    |
 *
 * ## Why this is NOT the one-line case the issue's follow-up list describes
 *
 * That list groups these five with `Investor`/`SecurityAudit` as *"models
 * carrying a read guard"* whose write paths are unprotected, implying a
 * one-line `setRowTypeGuard(<existing predicate>)` each. There is no existing
 * predicate to re-register: all five only ADD a filter term
 * (`query.documentType = '<own type>'`) and never filter results client-side.
 * `documentType` lives in `row_data`, which ZeroDB cannot filter (documented at
 * `ZeroDBModel._scanPagesFor`), so the term is accepted and silently ignored —
 * the same inert-discriminator mechanism as `_type` in #1626/#1636 and
 * `Migration`'s `_type` in this issue's own reproduced case.
 *
 * So BOTH sides are broken here, and the read is the half that leaks today.
 *
 * ## MEASURED on `main` before the fix
 *
 * Transport stubbed to answer any query with a foreign `income_statement` row:
 *
 *     financialReport.findOne({ reportId: 'RPT-COLLIDE' })
 *       queryTable(financial_reports, {filter:{reportId,documentType:'financial_report'}})
 *       -> {"reportId":"RPT-COLLIDE","documentType":"income_statement", ...}
 *          ^^^ the READ returned a foreign row
 *
 *     financialReport.deleteOne({ reportId: 'RPT-COLLIDE' })
 *       queryTable(financial_reports, {filter:{reportId}})
 *                                              ^^^ documentType GONE from the wire
 *       WRITES ISSUED: deleteRowById(financial_reports, row-income-statement)
 *          ^^^ DESTROYED an income statement through the financial-report model
 *
 * The write filter loses the term entirely because `deleteOne` resolves its
 * target through the base INSTANCE's `findOne`, not the guarded `findOne` on
 * the exported object literal — this issue's headline mechanism.
 *
 * ## THE AVAILABILITY RISK, and why the predicates are ASYMMETRIC
 *
 * A write guard destroys availability where a read guard merely hides rows, so
 * an over-strict predicate here is worse than the bug (#1658, #1007). The trap
 * specific to this table is that `documentType` equality looks like the obvious
 * predicate and is WRONG for one of the five:
 *
 *   - `controllers/v1/financialReportController.zerodb.js` only began stamping
 *     `documentType` at `dbe9de01` (#1613). Every financial report the API
 *     wrote BEFORE that commit carries no `documentType` at all — a real legacy
 *     window, confirmed by that fix's own test
 *     (`financialReportDocumentTypeScope.test.js`, "the quieter half").
 *   - The other four have only ever been written by their models, which have
 *     stamped since the ZeroDB migration (`68644e3b`). No legacy window.
 *
 * `financial_report` therefore OWNS the table's default shape: its predicate
 * must accept a missing `documentType` and refuse only POSITIVELY FOREIGN
 * values. The other four require their own value exactly. That asymmetry is
 * the `Company`/`ValuationPartner` lesson from #1398 on a five-way table, and
 * picking the uniform-looking answer would silently stop every legacy report
 * from being writable.
 *
 * ## Why an equality predicate had to be read off the STAMP, not the docs
 *
 * `FinancialMetrics` stamps `'financial_metrics'`
 * (`models/FinancialMetrics.js:321`) while #1613's controller comment names the
 * type `FinancialMetrics`. A predicate written from the comment would refuse
 * EVERY genuine metrics write — the outage shape above. Each `EXPECTED_STAMP`
 * below is asserted against the value the model's own `create` writes, so the
 * two cannot drift.
 */

/*
 * `tests/setup.js` auto-mocks `zerodbService` for every suite. Without this
 * unmock the models run against mock functions returning `undefined`, the
 * guard never executes, and the refusal assertions pass or fail for reasons
 * unrelated to the fix — the shape #1512 catalogues. Verified against a direct
 * `node` probe that the two agree once unmocked.
 */
jest.unmock('../../services/zerodbService');

const path = require('path');

const REPO = path.join(__dirname, '../..');

/**
 * Load the models fresh with a recording transport, so what is asserted is the
 * request the model actually issues rather than a mock of our expectations.
 * Deliberately NOT an argument-asserting mock: this bug class is precisely one
 * where the arguments passed look right and the row written is wrong.
 */
const withCapturedWrites = async (rows, fn) => {
  jest.resetModules();
  // eslint-disable-next-line global-require
  const zerodb = require(path.join(REPO, 'services/zerodbService'));
  const calls = { update: [], delete: [], deleteById: [], insert: [], query: [] };
  const original = {};

  for (const m of ['queryTable', 'queryRows', 'updateRows', 'deleteRows',
    'deleteRowById', 'updateRowById', 'insertRow', 'initialize', 'createTable',
    '_withRetry']) {
    if (typeof zerodb[m] === 'function') original[m] = zerodb[m];
  }
  const originalClient = zerodb.client;
  const originalFallback = zerodb.useLocalFallback;

  const answer = () => (typeof rows === 'function' ? rows() : rows);

  zerodb.queryTable = async (table, opts) => {
    calls.query.push({ table, filter: (opts && opts.filter) || {} });
    const data = answer().map((r) => ({ row_id: r.row_id || r._id, row_data: r }));
    return { data, rows: data };
  };
  zerodb.queryRows = async (table, filter, opts) => {
    calls.query.push({ table, filter: filter || (opts && opts.filter) || {} });
    return answer().map((r) => ({ row_id: r.row_id || r._id, row_data: r }));
  };
  zerodb.updateRows = async (table, opts) => {
    calls.update.push({ table, filter: opts && opts.filter });
    return { modified_count: 1, matched_count: 1 };
  };
  zerodb.updateRowById = async (table, rowId, data) => {
    calls.update.push({ table, rowId, data });
    return { updated: true };
  };
  zerodb.deleteRows = async (table, opts) => {
    calls.delete.push({ table, filter: opts && opts.filter });
    return { deleted_count: 1 };
  };
  zerodb.deleteRowById = async (table, rowId) => {
    calls.deleteById.push({ table, rowId });
    return { deleted: true };
  };
  zerodb.insertRow = async (table, data) => {
    calls.insert.push({ table, data });
    return { ...data };
  };
  zerodb.initialize = async () => true;
  zerodb.createTable = async () => true;

  /**
   * `ZeroDBModel.updateOne`'s row_id path does NOT go through `updateRows` — it
   * issues a raw `client.put` wrapped in `_withRetry` (`:1300`, added by #808).
   * Capturing only `updateRows` made every "updateOne refuses" assertion pass
   * VACUOUSLY: the harness threw `_withRetry is not a function` before any
   * write, which is indistinguishable from a guard refusing. Caught because the
   * paired positive control ("updateOne mutates its OWN row") failed in the
   * same run — the exact reason each refusal here is paired with one.
   */
  zerodb.useLocalFallback = false;
  zerodb.projectId = 'proj-test';
  zerodb._withRetry = async (fn) => fn();
  zerodb.client = {
    put: async (url, body) => {
      calls.update.push({ url, rowId: String(url).split('/rows/')[1], body });
      return { data: { row_data: body && body.row_data } };
    }
  };

  try {
    const models = {
      // eslint-disable-next-line global-require
      financialReport: require(path.join(REPO, 'models/financialReport')),
      // eslint-disable-next-line global-require
      IncomeStatement: require(path.join(REPO, 'models/IncomeStatement')),
      // eslint-disable-next-line global-require
      BalanceSheet: require(path.join(REPO, 'models/BalanceSheet')),
      // eslint-disable-next-line global-require
      CashFlowStatement: require(path.join(REPO, 'models/CashFlowStatement')),
      // eslint-disable-next-line global-require
      FinancialMetrics: require(path.join(REPO, 'models/FinancialMetrics'))
    };
    const result = await fn(models);
    return { calls, result };
  } finally {
    for (const [k, v] of Object.entries(original)) zerodb[k] = v;
    zerodb.client = originalClient;
    zerodb.useLocalFallback = originalFallback;
  }
};

/** The row every case uses as "somebody else's row on this same table". */
const anIncomeStatement = (over = {}) => ({
  row_id: 'row-income', _id: 'row-income',
  reportId: 'RPT-COLLIDE', companyId: 'COMP-A',
  documentType: 'income_statement',
  periodStart: '2026-01-01', periodEnd: '2026-03-31', periodType: 'QUARTER',
  revenueTotal: 500000, netIncome: 80000,
  ...over
});

/**
 * The five models. `legacy` is `null` where the model has no legacy window —
 * stated per model rather than assumed, because getting this wrong in either
 * direction is the availability bug this fix must not introduce.
 */
const CASES = [
  {
    name: 'financialReport (owns the table default shape; HAS a legacy window)',
    model: 'financialReport',
    stamp: 'financial_report',
    own: {
      row_id: 'row-fr', _id: 'row-fr', reportId: 'RPT-A', companyId: 'COMP-A',
      userId: 'u-1', documentType: 'financial_report',
      reportingPeriod: 'Q1 2026', reportDate: '2026-03-31', reportType: 'quarterly',
      totalRevenue: 100000, totalExpenses: 50000, netIncome: 50000
    },
    // Written by the API before #1613 (`dbe9de01`) started stamping.
    legacy: {
      row_id: 'row-legacy', _id: 'row-legacy', reportId: 'RPT-LEGACY',
      companyId: 'COMP-A', userId: 'u-1',
      reportingPeriod: 'Q4 2025', reportDate: '2025-12-31', reportType: 'quarterly',
      totalRevenue: 90000, totalExpenses: 40000, netIncome: 50000
    },
    key: { reportId: 'RPT-A' },
    legacyKey: { reportId: 'RPT-LEGACY' }
  },
  {
    name: 'IncomeStatement (model-only writer; no legacy window)',
    model: 'IncomeStatement',
    stamp: 'income_statement',
    own: anIncomeStatement({ row_id: 'row-is', _id: 'row-is', reportId: 'IS-A' }),
    legacy: null,
    key: { reportId: 'IS-A' }
  },
  {
    name: 'BalanceSheet (model-only writer; no legacy window)',
    model: 'BalanceSheet',
    stamp: 'balance_sheet',
    own: {
      row_id: 'row-bs', _id: 'row-bs', reportId: 'BS-A', companyId: 'COMP-A',
      documentType: 'balance_sheet', reportingDate: '2026-03-31',
      reportingPeriod: 'Q1 2026', preparedBy: 'u-1',
      totalAssets: 900000, totalLiabilities: 300000
    },
    legacy: null,
    key: { reportId: 'BS-A' }
  },
  {
    name: 'CashFlowStatement (model-only writer; no legacy window)',
    model: 'CashFlowStatement',
    stamp: 'cash_flow_statement',
    own: {
      row_id: 'row-cf', _id: 'row-cf', reportId: 'CF-A', companyId: 'COMP-A',
      documentType: 'cash_flow_statement', reportingPeriod: 'Q1 2026',
      periodStartDate: '2026-01-01', periodEndDate: '2026-03-31',
      cashBeginningOfPeriod: 10000, preparedBy: 'u-1', netCashFlow: 42000
    },
    legacy: null,
    key: { reportId: 'CF-A' }
  },
  {
    name: 'FinancialMetrics (model-only writer; stamp differs from #1613 docs)',
    model: 'FinancialMetrics',
    stamp: 'financial_metrics',
    own: {
      row_id: 'row-fm', _id: 'row-fm', reportId: 'FM-A', companyId: 'COMP-A',
      documentType: 'financial_metrics', reportingDate: '2026-03-31',
      reportingPeriod: 'Q1 2026', calculatedBy: 'u-1', currentRatio: 2.1
    },
    legacy: null,
    key: { reportId: 'FM-A' }
  }
];

/** Every stamp other than this model's own — all "positively foreign". */
const foreignStampsFor = (stamp) =>
  CASES.map((c) => c.stamp).filter((s) => s !== stamp);

describe('Issue #1675 — the five `financial_reports` models', () => {
  /**
   * Guards the asymmetry's own premise. If a model's `create` ever stamps a
   * different value than its predicate accepts, that model's every legitimate
   * write stops landing — the outage this fix must not cause. Asserted against
   * what `create` actually puts on the wire, not against a constant.
   */
  describe.each(CASES)('$name — the stamp its own create writes', (c) => {
    it(`stamps documentType '${'$stamp'}'`.replace('$stamp', c.stamp), async () => {
      const { calls } = await withCapturedWrites([], async (m) => {
        try {
          await m[c.model].create({ ...c.own, row_id: undefined, _id: undefined });
        } catch (e) {
          // Schema validation may reject the fixture; the stamp is applied
          // before validation, so the captured insert is still the evidence.
          // Only rethrow if nothing was captured at all.
          if (!calls.insert.length) throw e;
        }
      });

      expect(calls.insert.length).toBeGreaterThan(0);
      expect(calls.insert.at(-1).data.documentType).toBe(c.stamp);
    });
  });

  describe.each(CASES)('$name — READS must not return a foreign row', (c) => {
    it.each(foreignStampsFor(c.stamp))(
      'findOne refuses a %s row sharing the key',
      async (foreignStamp) => {
        const foreign = anIncomeStatement({
          documentType: foreignStamp,
          ...c.key,
          row_id: 'row-foreign', _id: 'row-foreign'
        });

        const { result } = await withCapturedWrites([foreign], async (m) =>
          m[c.model].findOne({ ...c.key })
        );

        expect(result).toBeNull();
      }
    );

    it('find drops foreign rows and keeps its own', async () => {
      const foreign = anIncomeStatement({
        documentType: foreignStampsFor(c.stamp)[0],
        row_id: 'row-foreign', _id: 'row-foreign'
      });

      const { result } = await withCapturedWrites([c.own, foreign], async (m) =>
        m[c.model].find({ companyId: 'COMP-A' })
      );

      const ids = (result || []).map((r) => r.row_id || r._id);
      expect(ids).toContain(c.own.row_id);
      expect(ids).not.toContain('row-foreign');
    });

    it('still returns its OWN row (the positive control)', async () => {
      // Without this, a fix that refused everything would pass every refusal
      // assertion above while removing the model.
      const { result } = await withCapturedWrites([c.own], async (m) =>
        m[c.model].findOne({ ...c.key })
      );

      expect(result).not.toBeNull();
      expect(result.row_id || result._id).toBe(c.own.row_id);
    });
  });

  describe.each(CASES)('$name — WRITES must not reach a foreign row', (c) => {
    it.each(foreignStampsFor(c.stamp))(
      'deleteOne refuses to destroy a %s row',
      async (foreignStamp) => {
        const foreign = anIncomeStatement({
          documentType: foreignStamp,
          ...c.key,
          row_id: 'row-foreign', _id: 'row-foreign'
        });

        const { calls } = await withCapturedWrites([foreign], async (m) => {
          try {
            return await m[c.model].deleteOne({ ...c.key });
          } catch (e) {
            return null;
          }
        });

        // The decisive assertion: nothing was destroyed. A reported
        // deletedCount of 0 while still having issued the delete would be the
        // worst outcome, so this asserts on the WIRE, not the return value.
        expect(calls.deleteById).toHaveLength(0);
        expect(calls.delete).toHaveLength(0);
      }
    );

    it.each(foreignStampsFor(c.stamp))(
      'updateOne refuses to mutate a %s row',
      async (foreignStamp) => {
        const foreign = anIncomeStatement({
          documentType: foreignStamp,
          ...c.key,
          row_id: 'row-foreign', _id: 'row-foreign'
        });

        const { calls } = await withCapturedWrites([foreign], async (m) => {
          try {
            return await m[c.model].updateOne({ ...c.key }, { $set: { netIncome: -1 } });
          } catch (e) {
            return null;
          }
        });

        // Asserted on the WIRE and on the TARGET ROW, not on the return value:
        // a reported modifiedCount of 0 while still having PUT the foreign
        // row_id would be the worst outcome.
        expect(calls.update.map((u) => u.rowId)).not.toContain('row-foreign');
        expect(calls.update).toHaveLength(0);
      }
    );

    it('deleteMany refuses foreign rows (unbounded by construction)', async () => {
      const foreign = anIncomeStatement({
        documentType: foreignStampsFor(c.stamp)[0],
        row_id: 'row-foreign', _id: 'row-foreign'
      });

      const { calls } = await withCapturedWrites([foreign], async (m) => {
        try {
          return await m[c.model].deleteMany({ companyId: 'COMP-A' });
        } catch (e) {
          return null;
        }
      });

      expect(calls.deleteById.map((d) => d.rowId)).not.toContain('row-foreign');
      expect(calls.delete).toHaveLength(0);
    });
  });

  /**
   * The predicate's own edge cases, added because mutation testing showed the
   * behavioural suite above did not kill them. Each of these mutants survived
   * a full green run before these tests existed:
   *
   *   - `return false` → `return true` on the unrecognised-stamp branch
   *   - `typeof row !== 'object'` accepting instead of refusing
   *   - dropping `Array.isArray` from the guard clause
   *
   * All three are fail-OPEN mutations, which is the direction that matters:
   * the suite could not tell a guard that refuses unknowns from one that waves
   * them through. Asserted directly on the predicate rather than through a
   * model, because a sixth document type does not exist yet to drive a model
   * with — which is exactly why the branch was untested.
   */
  describe('the predicate\'s fail-closed edges (mutation-driven)', () => {
    // eslint-disable-next-line global-require
    const rowType = require(path.join(REPO, 'models/base/financialReportsRowType'));

    it('refuses an UNRECOGNISED stamp, even for the default-shape owner', () => {
      // A future sixth document type must not be claimed by anybody. Failing
      // closed on an unknown is recoverable; mis-claiming someone else's row
      // is the bug this whole fix closes.
      const owner = rowType.makeRowTypePredicate(rowType.DEFAULT_SHAPE_OWNER);
      expect(owner({ documentType: 'some_future_sixth_type', reportId: 'X' })).toBe(false);

      for (const stamp of rowType.ALL_STAMPS) {
        expect(rowType.makeRowTypePredicate(stamp)(
          { documentType: 'some_future_sixth_type' }
        )).toBe(false);
      }
    });

    it('refuses anything that is not a row object', () => {
      for (const stamp of rowType.ALL_STAMPS) {
        const p = rowType.makeRowTypePredicate(stamp);
        for (const notARow of [null, undefined, 0, '', 'a string', 42, true, []]) {
          // `[]` included deliberately, and it is the one that caught a real
          // bug: `typeof [] === 'object'`, so before `Array.isArray` was added
          // an array reached the stamp checks, had no `documentType`, and was
          // CLAIMED by the default-shape owner as a legacy row.
          expect(p(notARow)).toBe(false);
        }
      }
    });

    it('accepts an unstamped row for the default-shape owner and nobody else', () => {
      // Pins the asymmetry at the predicate level, not just through the one
      // model that happens to own it — so a future edit that moves ownership
      // has to change this line on purpose.
      const legacy = { reportId: 'RPT-LEGACY', companyId: 'COMP-A' };
      for (const stamp of rowType.ALL_STAMPS) {
        expect(rowType.makeRowTypePredicate(stamp)(legacy))
          .toBe(stamp === rowType.DEFAULT_SHAPE_OWNER);
      }
    });

    it('refuses to build a predicate for a stamp it does not know', () => {
      // A typo'd registration must be a startup error, not a predicate that
      // silently refuses every row the model writes — the outage shape.
      expect(() => rowType.makeRowTypePredicate('FinancialMetrics')).toThrow(/unknown documentType/);
      expect(() => rowType.makeRowTypePredicate(undefined)).toThrow(/unknown documentType/);
    });
  });

  describe.each(CASES)('$name — by-id reads are filtered too (mutation-driven)', (c) => {
    /**
     * `findByIdWith*` calls bare `baseModel.findById`, which carries NO
     * `documentType` term at all — the most direct of the leaks. Driven
     * explicitly because nothing else reached this path.
     *
     * Each model names its own enrichment method. Spelled out rather than
     * derived: my first pass assumed one shared name, and the
     * `NO_SUCH_METHOD` guard below is what caught it instead of letting four
     * of these pass vacuously on `undefined`.
     */
    const BY_ID_METHOD = {
      financialReport: 'findByIdWithMetrics',
      IncomeStatement: 'findByIdWithMargins',
      BalanceSheet: 'findByIdWithRatios',
      CashFlowStatement: 'findByIdWithRatios',
      FinancialMetrics: 'findByIdWithAnalysis'
    };

    it('refuses a foreign row resolved by id', async () => {
      const method = BY_ID_METHOD[c.model];
      const foreign = anIncomeStatement({
        documentType: foreignStampsFor(c.stamp)[0],
        row_id: 'row-foreign', _id: 'row-foreign'
      });

      const { result } = await withCapturedWrites([foreign], async (m) => {
        if (typeof m[c.model][method] !== 'function') return 'NO_SUCH_METHOD';
        try {
          return await m[c.model][method]('row-foreign');
        } catch (e) {
          return null;
        }
      });

      expect(result).not.toBe('NO_SUCH_METHOD');
      expect(result).toBeNull();
    });

    it('still returns its OWN row resolved by id', async () => {
      const method = BY_ID_METHOD[c.model];
      const { result } = await withCapturedWrites([c.own], async (m) => {
        try {
          return await m[c.model][method](c.own.row_id);
        } catch (e) {
          return null;
        }
      });

      expect(result).not.toBeNull();
    });
  });

  /**
   * Two more mutation survivors, both real behaviours this fix changed that
   * nothing else pinned:
   *
   *   - reverting `getLatest` to `limit: 1` BEFORE filtering survived green
   *   - reverting the merge read in `findOneAndUpdate` survived green
   *
   * Both are availability/integrity bugs rather than leaks, which is why the
   * refusal-shaped tests above could not see them.
   */
  describe('reads that cap or merge must filter FIRST (mutation-driven)', () => {
    /**
     * The genuine row sorts SECOND. With `limit: 1` applied before filtering,
     * the store hands back only the foreign row and the caller is told the
     * company has no financial report at all — a leak turned into a false
     * negative, which is the trade this fix exists not to make.
     */
    it('getLatest finds the newest genuine report behind a foreign row', async () => {
      const foreign = anIncomeStatement({
        row_id: 'row-foreign', _id: 'row-foreign',
        periodEnd: '2026-12-31'
      });
      const genuine = {
        row_id: 'row-fr', _id: 'row-fr', reportId: 'RPT-A', companyId: 'COMP-A',
        userId: 'u-1', documentType: 'financial_report',
        reportingPeriod: 'Q1 2026', reportDate: '2026-03-31',
        reportType: 'quarterly', totalRevenue: 100000
      };

      const { result } = await withCapturedWrites([foreign, genuine], async (m) =>
        m.financialReport.getLatest('COMP-A')
      );

      expect(result).not.toBeNull();
      expect(result.row_id).toBe('row-fr');
    });

    /**
     * `findOneAndUpdate` recalculates totals by merging the STORED row's
     * revenue/expenses with the caller's update. If that read returned a
     * sibling document type, its figures would enter a genuine report's
     * totals — worse than the leak, because the result looks like a plausible
     * report rather than like someone else's row.
     */
    it('findOneAndUpdate does not merge a foreign row\'s figures into the totals', async () => {
      const foreign = anIncomeStatement({
        row_id: 'row-foreign', _id: 'row-foreign',
        reportId: 'RPT-A',
        revenue: { sales: 999999999 },
        expenses: { salaries: 0 }
      });

      const { calls } = await withCapturedWrites([foreign], async (m) => {
        try {
          return await m.financialReport.findOneAndUpdate(
            { reportId: 'RPT-A' },
            { $set: { revenue: { sales: 10 } } }
          );
        } catch (e) {
          return null;
        }
      });

      // Either nothing was written (the row was refused), or what was written
      // carries no trace of the foreign figure. Both are correct; silently
      // folding 999999999 into a report's totals is not.
      expect(JSON.stringify(calls.update)).not.toContain('999999999');
    });

    /**
     * `FinancialMetrics.getHistory` and `getTrendAnalysis` cap their result to
     * `periods` AFTER filtering. Dropping that filter survived a green run, so
     * it is driven here: a page where foreign rows outnumber the cap must
     * still yield the genuine rows, not a truncated mix.
     *
     * `getTrendAnalysis` is the one that matters most — `metric` is a dotted
     * path walked into each row, so a sibling surviving into the series either
     * silently shortens it or, where two types share a field name, contributes
     * a FOREIGN NUMBER to a published trend.
     */
    it('getHistory returns genuine metrics even when foreign rows fill the cap', async () => {
      const foreigns = Array.from({ length: 6 }, (_, i) => anIncomeStatement({
        row_id: `row-f${i}`, _id: `row-f${i}`,
        reportingDate: `2026-1${i}-01`
      }));
      const genuine = Array.from({ length: 2 }, (_, i) => ({
        row_id: `row-fm${i}`, _id: `row-fm${i}`,
        companyId: 'COMP-A', documentType: 'financial_metrics',
        reportingPeriod: `Q${i + 1} 2026`, reportingDate: `2026-0${i + 1}-01`,
        calculatedBy: 'u-1',
        liquidityRatios: { currentRatio: 2 + i }
      }));

      const { result } = await withCapturedWrites([...foreigns, ...genuine], async (m) =>
        m.FinancialMetrics.getHistory('COMP-A', 3)
      );

      const ids = (result || []).map((r) => r.row_id);
      expect(ids).toEqual(expect.arrayContaining(['row-fm0', 'row-fm1']));
      for (const f of foreigns) expect(ids).not.toContain(f.row_id);
    });

    it('getTrendAnalysis builds its series from genuine metrics only', async () => {
      // The foreign rows deliberately carry the SAME dotted path, so a
      // leak contributes a plausible-looking number rather than a null — the
      // case a "did we get enough rows" check cannot distinguish.
      const foreigns = Array.from({ length: 5 }, (_, i) => anIncomeStatement({
        row_id: `row-f${i}`, _id: `row-f${i}`,
        reportingDate: `2026-1${i}-01`,
        liquidityRatios: { currentRatio: 99 }
      }));
      const genuine = [0, 1].map((i) => ({
        row_id: `row-fm${i}`, _id: `row-fm${i}`,
        companyId: 'COMP-A', documentType: 'financial_metrics',
        reportingPeriod: `Q${i + 1} 2026`, reportingDate: `2026-0${i + 1}-01`,
        calculatedBy: 'u-1',
        liquidityRatios: { currentRatio: 2 + i }
      }));

      const { result } = await withCapturedWrites([...foreigns, ...genuine], async (m) =>
        m.FinancialMetrics.getTrendAnalysis('COMP-A', 'liquidityRatios.currentRatio', 3)
      );

      expect(result).not.toBeNull();
      expect(JSON.stringify(result)).not.toContain('99');
    });
  });

  /**
   * A defect this fix found by being bitten by it, worth its own pin.
   *
   * The exported `find`/`findOne` used to do `query.documentType = '<stamp>'` —
   * writing into the CALLER'S object. So a caller that reuses one filter object
   * across calls (a loop, a memoised query, a module-level constant) had a
   * discriminator it never set silently injected into it, and on this table
   * that discriminator is exactly what decides which rows it may see.
   *
   * Not hypothetical: this suite's own `c.key` objects accumulated a
   * `documentType` across `describe.each` cases and poisoned a fixture two
   * cases along, producing read failures that looked like the guard not
   * working. Diffing against a direct `node` probe is what separated the two.
   */
  describe.each(CASES)('$name — the caller\'s filter object is not mutated', (c) => {
    it('find leaves the caller\'s filter untouched', async () => {
      const filter = { companyId: 'COMP-A' };
      await withCapturedWrites([c.own], async (m) => m[c.model].find(filter));

      expect(filter).toEqual({ companyId: 'COMP-A' });
      expect(filter).not.toHaveProperty('documentType');
    });

    it('findOne leaves the caller\'s filter untouched', async () => {
      const filter = { ...c.key };
      const before = { ...filter };
      await withCapturedWrites([c.own], async (m) => m[c.model].findOne(filter));

      expect(filter).toEqual(before);
      expect(filter).not.toHaveProperty('documentType');
    });

    it('the discriminator still reaches the wire', async () => {
      // The other half: not mutating the caller must not mean dropping the
      // term. It is inert today, but it is CORRECT, and #1626 keeps these
      // terms deliberately so they start working for free if ZeroDB ever
      // gains `row_data` filtering. A fix that simply deleted the line would
      // pass both assertions above.
      const { calls } = await withCapturedWrites([c.own], async (m) =>
        m[c.model].findOne({ ...c.key })
      );

      const stamps = calls.query.map((q) => q.filter && q.filter.documentType);
      expect(stamps).toContain(c.stamp);
    });
  });

  describe.each(CASES)('$name — legitimate writes still land', (c) => {
    it('deleteOne destroys its OWN row', async () => {
      const { calls } = await withCapturedWrites([c.own], async (m) =>
        m[c.model].deleteOne({ ...c.key })
      );

      const touched = [
        ...calls.deleteById.map((d) => d.rowId),
        ...calls.delete.map(() => c.own.row_id)
      ];
      expect(touched).toContain(c.own.row_id);
    });

    it('updateOne mutates its OWN row', async () => {
      const { calls } = await withCapturedWrites([c.own], async (m) =>
        m[c.model].updateOne({ ...c.key }, { $set: { touched: true } })
      );

      expect(calls.update.length).toBeGreaterThan(0);
    });
  });

  /**
   * The availability half, and the reason the predicates are asymmetric. Only
   * `financialReport` has a legacy window; asserting it for the other four
   * would bake in a window that does not exist and weaken their guards.
   */
  describe('the legacy window is respected where it exists, and only there', () => {
    const withLegacy = CASES.filter((c) => c.legacy);

    it('exactly one model has a legacy window', () => {
      // Pinned so a future agent widening this to all five has to argue for it.
      expect(withLegacy.map((c) => c.model)).toEqual(['financialReport']);
    });

    describe.each(withLegacy)('$name', (c) => {
      it('findOne still returns an UNSTAMPED legacy row', async () => {
        const { result } = await withCapturedWrites([c.legacy], async (m) =>
          m[c.model].findOne(c.legacyKey)
        );

        expect(result).not.toBeNull();
        expect(result.row_id || result._id).toBe(c.legacy.row_id);
      });

      it('deleteOne still destroys an UNSTAMPED legacy row', async () => {
        // If this fails, every financial report written through the API before
        // `dbe9de01` has become permanently unmanageable — strictly worse than
        // the bug being fixed.
        const { calls } = await withCapturedWrites([c.legacy], async (m) =>
          m[c.model].deleteOne(c.legacyKey)
        );

        const touched = [
          ...calls.deleteById.map((d) => d.rowId),
          ...calls.delete.map(() => c.legacy.row_id)
        ];
        expect(touched).toContain(c.legacy.row_id);
      });

      it('updateOne still mutates an UNSTAMPED legacy row', async () => {
        const { calls } = await withCapturedWrites([c.legacy], async (m) =>
          m[c.model].updateOne(c.legacyKey, { $set: { touched: true } })
        );

        expect(calls.update.length).toBeGreaterThan(0);
      });

      it('but an unstamped row is still refused by the OTHER four', async () => {
        // The asymmetry's teeth. `financialReport` accepting unstamped rows
        // must not mean the siblings do, or the five-way discrimination
        // collapses back to nothing for every legacy row.
        for (const other of CASES.filter((o) => o.model !== c.model)) {
          const { result } = await withCapturedWrites([c.legacy], async (m) =>
            m[other.model].findOne(c.legacyKey)
          );
          expect(result).toBeNull();
        }
      });
    });
  });
});
