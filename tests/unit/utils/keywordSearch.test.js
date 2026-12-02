/**
 * Issue #2017 / #1979 (defect 2): keyword search without `$or`.
 *
 * ZeroDB implements neither `$or` nor `$regex`, so the remaining keyword-search
 * sites fetch the scoped row set and match in JS. These are the shared pieces:
 * the matcher and the post-filter pager.
 */
const {
  KEYWORD_SEARCH_SCAN_LIMIT,
  rowMatchesKeyword,
  paginateMatches
} = require('../../../utils/keywordSearch');

describe('keywordSearch.rowMatchesKeyword', () => {
  const row = {
    name: 'Balance Sheet',
    description: 'Quarterly position',
    actor: { email: 'Alice@Example.com', name: 'Alice' },
    metadata: { reason: 'Board review' },
    tags: ['finance', 'Audit']
  };

  it('matches case-insensitively on a top-level field', () => {
    expect(rowMatchesKeyword(row, 'balance', ['name'])).toBe(true);
    expect(rowMatchesKeyword(row, 'SHEET', ['name'])).toBe(true);
  });

  it('matches any of the listed fields (the old $or branches)', () => {
    expect(rowMatchesKeyword(row, 'quarterly', ['name', 'description'])).toBe(true);
  });

  it('does not match a field that was not listed', () => {
    expect(rowMatchesKeyword(row, 'quarterly', ['name'])).toBe(false);
  });

  it('resolves dotted paths into nested objects', () => {
    expect(rowMatchesKeyword(row, 'example.com', ['actor.email'])).toBe(true);
    expect(rowMatchesKeyword(row, 'board', ['metadata.reason'])).toBe(true);
    expect(rowMatchesKeyword(row, 'board', ['actor.name'])).toBe(false);
  });

  it('matches array fields per element', () => {
    expect(rowMatchesKeyword(row, 'audit', ['tags'])).toBe(true);
    expect(rowMatchesKeyword(row, 'legal', ['tags'])).toBe(false);
  });

  it('treats regex metacharacters literally (no RegExp built from user input)', () => {
    const r = { reportingPeriod: 'Q1 (2026)', notes: 'C++ rollout' };
    expect(rowMatchesKeyword(r, 'Q1 (2026)', ['reportingPeriod'])).toBe(true);
    expect(rowMatchesKeyword(r, 'c++', ['notes'])).toBe(true);
    // `.*` would match everything as a pattern; literally it matches nothing here.
    expect(rowMatchesKeyword(r, '.*', ['reportingPeriod', 'notes'])).toBe(false);
  });

  it('matches nothing for an empty or blank term rather than everything', () => {
    expect(rowMatchesKeyword(row, '', ['name'])).toBe(false);
    expect(rowMatchesKeyword(row, '   ', ['name'])).toBe(false);
    expect(rowMatchesKeyword(row, null, ['name'])).toBe(false);
  });

  it('ignores missing and non-string values, and non-object rows', () => {
    expect(rowMatchesKeyword({ name: 42 }, '42', ['name'])).toBe(false);
    expect(rowMatchesKeyword({}, 'x', ['actor.email'])).toBe(false);
    expect(rowMatchesKeyword(null, 'x', ['name'])).toBe(false);
  });
});

describe('keywordSearch.paginateMatches', () => {
  const matched = ['a', 'b', 'c', 'd', 'e'];

  it('slices the MATCHED set and reports its true total', () => {
    expect(paginateMatches(matched, { skip: 2, limit: 2 })).toEqual({
      page: ['c', 'd'], total: 5, skip: 2, limit: 2, hasMore: true
    });
  });

  it('reports hasMore=false on the last page', () => {
    expect(paginateMatches(matched, { skip: 4, limit: 2 })).toEqual({
      page: ['e'], total: 5, skip: 4, limit: 2, hasMore: false
    });
  });

  it('falls back to defaults on invalid skip/limit', () => {
    const out = paginateMatches(matched, { skip: -3, limit: 0 }, 3);
    expect(out.page).toEqual(['a', 'b', 'c']);
    expect(out.skip).toBe(0);
    expect(out.limit).toBe(3);
  });
});

describe('keywordSearch.KEYWORD_SEARCH_SCAN_LIMIT', () => {
  it('is a finite positive bound on rows scanned per search', () => {
    expect(Number.isInteger(KEYWORD_SEARCH_SCAN_LIMIT)).toBe(true);
    expect(KEYWORD_SEARCH_SCAN_LIMIT).toBeGreaterThan(100);
  });
});
