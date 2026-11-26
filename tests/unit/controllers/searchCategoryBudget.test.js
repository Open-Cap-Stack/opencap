'use strict';

/**
 * Issue #1106 — one slow collection blanked every other search category.
 *
 * Reported live on production: `GET /api/v1/search?q=Toby` returned
 * `stakeholders: []` with `searchTimeMs: 5001, timedOut: true` while a real
 * stakeholder "Toby Morning" existed and obviously matched — yet `q=Karsten`
 * returned its stakeholder correctly in 2117ms.
 *
 * THE MECHANISM
 *
 * globalSearch raced `Promise.all(searchPromises)` against a single 5s timer.
 * `Promise.all` is all-or-nothing: when the timer won, the race rejected and
 * the handler went straight on to build the response. Categories that had
 * already resolved had assigned into `results`; every category still in
 * flight never did. So nothing was slow about the stakeholders collection —
 * it was collateral damage from whichever category was still running.
 *
 * Why "Toby" and not "Karsten": every category fetches the WHOLE collection
 * and filters in JS, so cost scales with how many rows the term MATCHES, not
 * with how many are returned. A common term matches far more rows in the
 * 13k-row investor-database, and that category then spent the shared budget
 * on everyone's behalf.
 *
 * THE FIX, AND WHAT IT DELIBERATELY IS NOT
 *
 * Each category now settles against its own budget (`settleWithinBudget`), so
 * a timeout returns [] for THAT category only. The underlying searches are
 * still fetch-all-then-filter-in-JS — making them genuinely fast means real
 * indexed text search across seven collections, far beyond this issue's scope,
 * and it would leave the starvation bug in place for whatever stayed slow.
 * This fixes the starvation, which is what made the endpoint lie.
 *
 * These tests assert the starvation is gone — that a fast category survives a
 * slow sibling — rather than asserting any particular latency, which would be
 * a flaky thing to pin.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/Stakeholder');
jest.mock('../../../models/Document');
jest.mock('../../../models/Company');
jest.mock('../../../models/ShareClass');
// `documents` does NOT go through Document.find — searchDocuments delegates to
// SemanticSearchService (controllers/searchController.js:236). Mocking the
// model instead left the category fast, which is how the first draft of these
// tests "passed" the starvation case while proving nothing.
jest.mock('../../../services/semanticSearchService');

const Stakeholder = require('../../../models/Stakeholder');
const Company = require('../../../models/Company');
const ShareClass = require('../../../models/ShareClass');
const SemanticSearchService = require('../../../services/semanticSearchService');

const searchController = require('../../../controllers/searchController');

const COMPANY = 'ainative-studio';

const mkRes = () => {
  const res = { statusCode: 200, body: undefined, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  return res;
};

const mkReq = (query = {}) => ({
  query,
  user: { userId: 'u1', role: 'super_admin', companyId: COMPANY }
});

/** A stakeholder row that matches the query "Toby" on name. */
const TOBY = {
  _id: 'stk-1',
  name: 'Toby Morning',
  email: 'toby@opencapstack.com',
  role: 'founder',
  companyId: COMPANY
};

/** Resolve after `ms`, used to simulate the slow collection. */
const slowResolve = (value, ms) =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

describe('#1106 a slow category no longer blanks the fast ones', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Everything fast and empty by default; each test slows one collection.
    Stakeholder.find = jest.fn().mockResolvedValue([TOBY]);
    Company.find = jest.fn().mockResolvedValue([]);
    ShareClass.find = jest.fn().mockResolvedValue([]);
    SemanticSearchService.search = jest.fn().mockResolvedValue({ results: [] });
  });

  it('returns the matching stakeholder even when documents is slow', async () => {
    // The production repro, in miniature: stakeholders resolves immediately,
    // documents outlives its budget. Pre-fix, the shared timer rejected and
    // `stakeholders` was never assigned — the reported `stakeholders: []`.
    SemanticSearchService.search = jest.fn().mockImplementation(() => slowResolve({ results: [] }, 10000));

    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents' }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.results.stakeholders).toHaveLength(1);
    expect(res.body.results.stakeholders[0].name).toBe('Toby Morning');
    // Only the slow category comes back empty.
    expect(res.body.results.documents).toEqual([]);
  }, 20000);

  it('names which category ran out of time, not just that one did', async () => {
    SemanticSearchService.search = jest.fn().mockImplementation(() => slowResolve({ results: [] }, 10000));

    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents' }),
      res
    );

    // A caller can now say "documents may be incomplete" rather than
    // distrusting the whole result set — which is what the frontend banner
    // this issue mentions had to do.
    expect(res.body.metadata.timedOut).toBe(true);
    expect(res.body.metadata.timedOutCategories).toEqual(['documents']);
  }, 20000);

  it('reports timedOut false when every category completes', async () => {
    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents' }),
      res
    );

    // The old flag was `searchTimeMs >= SEARCH_TIMEOUT_MS`, which was
    // over-inclusive: a request finishing in 5001ms with every category
    // complete was reported as timed out.
    expect(res.body.metadata.timedOut).toBe(false);
    expect(res.body.metadata.timedOutCategories).toEqual([]);
  }, 20000);

  it('a category that THROWS also does not blank its siblings', async () => {
    // A rejection inside Promise.all rejected the race exactly as a timeout
    // did, so a single failing collection produced the same silent blanking.
    // It is not a timeout, so it must not be reported as one.
    SemanticSearchService.search = jest.fn().mockRejectedValue(new Error('ZeroDB unavailable'));

    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents' }),
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.results.stakeholders).toHaveLength(1);
    expect(res.body.results.documents).toEqual([]);
    expect(res.body.metadata.timedOutCategories).toEqual([]);
  }, 20000);

  it('counts only the rows it actually returned', async () => {
    SemanticSearchService.search = jest.fn().mockImplementation(() => slowResolve({ results: [] }, 10000));

    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents' }),
      res
    );

    // totalResults must not credit a category that returned nothing.
    expect(res.body.totalResults).toBe(res.body.results.stakeholders.length);
  }, 20000);

  it('still starts every requested category concurrently', async () => {
    // The fix is to the WAITING, not the issuing. If the categories were
    // accidentally serialised, a slow one would delay the rest to the point
    // of pushing them over their own budgets — reintroducing the bug by
    // another route.
    SemanticSearchService.search = jest.fn().mockImplementation(() => slowResolve({ results: [] }, 10000));

    const res = mkRes();
    await searchController.globalSearch(
      mkReq({ q: 'Toby', types: 'stakeholders,documents,companies,share_classes' }),
      res
    );

    expect(Stakeholder.find).toHaveBeenCalled();
    expect(SemanticSearchService.search).toHaveBeenCalled();
    expect(Company.find).toHaveBeenCalled();
    expect(ShareClass.find).toHaveBeenCalled();
    // Three fast categories all survived the one slow sibling.
    expect(res.body.metadata.timedOutCategories).toEqual(['documents']);
  }, 20000);

  it('keeps the metadata shape identical on the no-company-scope path', async () => {
    // That early return builds its own metadata object; a caller reading
    // `timedOutCategories` must not find it undefined on one path only.
    const res = mkRes();
    await searchController.globalSearch(
      { query: { q: 'Toby' }, user: { userId: 'u1', role: 'founder', companyId: null } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(res.body.metadata).toHaveProperty('timedOut', false);
    expect(res.body.metadata).toHaveProperty('timedOutCategories');
    expect(res.body.metadata.timedOutCategories).toEqual([]);
  });
});

describe('#1106 the budget is wired, and under the overall one', () => {
  it('a per-category budget exists and leaves room for the overall timer', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../controllers/searchController.js'),
      'utf8'
    );

    expect(src).toMatch(/CATEGORY_TIMEOUT_MS:\s*(\d+)/);
    const category = Number(src.match(/CATEGORY_TIMEOUT_MS:\s*(\d+)/)[1]);
    const overall = Number(src.match(/SEARCH_TIMEOUT_MS:\s*(\d+)/)[1]);

    // A per-category budget at or above the overall one would let a single
    // category consume the whole request again.
    expect(category).toBeLessThan(overall);
    expect(category).toBeGreaterThan(0);
  });

  it('every requested category goes through settleWithinBudget', () => {
    // The seven near-identical if/push blocks became one table precisely so
    // the budget could not be applied to six categories and forgotten on the
    // seventh. If someone adds an eighth outside the table, this fails.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../../controllers/searchController.js'),
      'utf8'
    );

    // No category may still be pushed onto a bare promise array.
    expect(src).not.toMatch(/searchPromises\.push/);
    expect(src).toMatch(/settleWithinBudget\(\s*name,/);
    // The table covers all seven valid entity types.
    const table = src.slice(src.indexOf('const CATEGORY_SEARCHES'));
    for (const t of [
      'stakeholders', 'documents', 'tasks',
      'companies', 'share_classes', 'valuations', 'messages'
    ]) {
      expect(table).toContain(`${t}:`);
    }
  });
});
