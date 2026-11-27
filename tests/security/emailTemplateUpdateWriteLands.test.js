/**
 * Issue #1623 — `PUT /api/v1/email-templates/:id` never wrote, and answered 200.
 *
 * ## The failure
 *
 * `controllers/emailTemplateController.js` filtered the write on TWO keys:
 *
 *     filter: { row_id: existing.row_id || req.params.id, companyId }
 *
 * `row_id` is a top-level ZeroDB column, NOT a `row_data` key, so `queryTable`
 * cannot match on it. `zerodbService.updateRows` knows that and handles it with
 * a fast path — but the fast path is gated on the filter's ARITY
 * (`services/zerodbService.js:1327`):
 *
 *     if (filter && filter.row_id && Object.keys(filter).length === 1) {
 *       return await this._readModifyWriteRow(filter.row_id, update, tableName);
 *     }
 *
 * Adding `companyId` makes it two keys, so the call fell off the fast path into
 * a `row_data` query that can never match `row_id`. Zero rows found, zero PUTs
 * issued, `{ modified_count: 0 }` returned — and the handler answered `200`
 * with the submitted fields echoed back, so the UI showed the edit as saved
 * while the template was unchanged.
 *
 * ## Why the second key was added, and why removing it is safe
 *
 * #1055 fixed a genuine tenancy bug here (the write had no company term at all)
 * and added `companyId` as "belt and braces". The instinct was right; the
 * effect was to take the whole write offline, because it changed the one
 * property the fast path keys off.
 *
 * Dropping it is safe because `findOwnTemplate` runs immediately above and is
 * strictly stronger than a filter term: it 404s a foreign template AND asserts
 * `String(template.companyId) === String(companyId)` explicitly (`:65`),
 * precisely because ZeroDB substring-matches string fields (#979). A filter
 * term would have been the weaker of the two checks even if it had worked.
 *
 * ## Why this suite asserts the EFFECT, not the status code
 *
 * #1550's lesson, and the reason this survived #1055's own test pass: the
 * failure is success-shaped. `{ modified_count: 0 }` plus `200` is
 * indistinguishable from a successful save if you only look at the response. A
 * test asserting `res.statusCode === 200` PASSES against the broken code.
 *
 * So the tests here assert:
 *   - the filter handed to `updateRows` has `row_id` as its ONLY key, and
 *   - a handler told `modified_count: 0` no longer reports success.
 *
 * The second is the half that matters more. Removing today's extra key fixes
 * today's bug; refusing to report success on a write that did not land is what
 * stops the next person reintroducing it by adding another sensible-looking
 * constraint.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryRows: jest.fn(),
  queryTable: jest.fn(),
  updateRows: jest.fn(),
  insertRow: jest.fn(),
  deleteRows: jest.fn(),
  initialize: jest.fn().mockResolvedValue(true),
  projectId: 'test-project',
}));

const httpMocks = require('node-mocks-http');
const zerodbService = require('../../services/zerodbService');
const controller = require('../../controllers/emailTemplateController');

const COMPANY = 'ainative-studio';
const ROW_ID = 'row-abc';
const TPL_ID = 'tpl-1';

/** The row shape `findOwnTemplate` reads, wrapped the way ZeroDB returns it. */
const templateRow = (over = {}) => ({
  row_id: ROW_ID,
  row_data: {
    id: TPL_ID,
    companyId: COMPANY,
    type: 'email_template',
    name: 'Welcome',
    subject: 'Hello',
    body: 'Body',
    ...over,
  },
});

// `flattenRow` (controller:18) OVERWRITES `id` with `row_id`, so
// `findOwnTemplate` matches on the row_id — which is therefore what a client
// actually holds and sends in the URL. The fixture reflects the real shape
// rather than an invented business id, or the lookup 404s and nothing below is
// exercised.
const reqFor = (body, over = {}) => httpMocks.createRequest({
  method: 'PUT',
  params: { id: ROW_ID },
  body,
  user: { userId: 'u1', _id: 'u1', role: 'admin', companyId: COMPANY },
  ...over,
});

const callUpdate = async (body, over) => {
  const req = reqFor(body, over);
  const res = httpMocks.createResponse();
  await controller.updateTemplate(req, res);
  return res;
};

describe('#1623 the write must actually target the row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryRows.mockResolvedValue({ data: [templateRow()] });
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1, matched_count: 1 });
  });

  it('filters updateRows on row_id as the ONLY key', async () => {
    // THE CORE ASSERTION. A second key pushes the call off zerodbService's
    // row_id fast path (:1327, gated on Object.keys(filter).length === 1) and
    // into a row_data query that cannot match a top-level column.
    await callUpdate({ name: 'Renamed' });

    expect(zerodbService.updateRows).toHaveBeenCalledTimes(1);
    const [, options] = zerodbService.updateRows.mock.calls[0];
    expect(Object.keys(options.filter)).toEqual(['row_id']);
    expect(options.filter.row_id).toBe(ROW_ID);
  });

  it('writes by the RESOLVED row\'s row_id, not the raw URL parameter', async () => {
    // The handler must address the row it actually resolved. Pinned by making
    // the resolved row's row_id DIFFER from the URL id, which is the case a
    // pass-through of req.params.id would get wrong (#1560's lesson).
    zerodbService.queryRows.mockResolvedValue({
      data: [{ row_id: 'row-real', row_data: { ...templateRow().row_data } }],
    });

    const req = reqFor({ subject: 'New subject' });
    req.params.id = 'row-real';
    const res = httpMocks.createResponse();
    await controller.updateTemplate(req, res);

    const [, options] = zerodbService.updateRows.mock.calls[0];
    expect(options.filter.row_id).toBe('row-real');
  });

  it('still updates the fields the caller sent', async () => {
    const res = await callUpdate({ name: ' Renamed ', subject: ' S ', body: ' B ' });

    const [, options] = zerodbService.updateRows.mock.calls[0];
    expect(options.update).toMatchObject({ name: 'Renamed', subject: 'S', body: 'B' });
    expect(res.statusCode).toBe(200);
  });
});

describe('#1623 a write that did not land must not report success', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    zerodbService.queryRows.mockResolvedValue({ data: [templateRow()] });
  });

  it.each([
    ['modified_count 0', { modified_count: 0, matched_count: 0 }],
    ['an empty result', {}],
    ['null', null],
  ])('does not answer 200 when updateRows reports %s', async (_label, result) => {
    // THE HALF THAT KEEPS THIS FIXED. The row was resolved and ownership was
    // confirmed, so zero modifications means the write failed — not that there
    // was nothing to do. Answering 200 here is what made #1623 invisible for a
    // whole release, and it is what would make the NEXT arity mistake invisible
    // too.
    zerodbService.updateRows.mockResolvedValue(result);

    const res = await callUpdate({ name: 'Renamed' });

    expect(res.statusCode).not.toBe(200);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });

  it('reports success when the write genuinely landed', async () => {
    // The guard must not fail closed on a real write — that would convert a
    // silent-no-op bug into an availability bug, the #1007 shape.
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1, matched_count: 1 });

    const res = await callUpdate({ name: 'Renamed' });

    expect(res.statusCode).toBe(200);
    expect(res._getJSONData().template).toMatchObject({ name: 'Renamed' });
  });

  it('404s a template the caller does not own, before any write', async () => {
    // Confirms the ownership check that justifies dropping `companyId` from the
    // filter is doing the work. findOwnTemplate asserts an exact company match
    // (:65) because ZeroDB substring-matches (#979), so it is strictly stronger
    // than the filter term it replaces.
    zerodbService.queryRows.mockResolvedValue({
      data: [templateRow({ companyId: 'spacetime-industries' })],
    });

    const res = await callUpdate({ name: 'Renamed' });

    expect(res.statusCode).toBe(404);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });
});

describe('#1623 the ratchet: no row_id write may carry a second filter key', () => {
  const fs = require('fs');
  const path = require('path');

  // Audited repo-wide while fixing this: emailTemplateController was the ONLY
  // two-key row_id write. The siblings (apiKeyController:246,
  // securityIssuanceController:532/796/870) all correctly pass row_id alone.
  // Pinning the invariant across all of them, since the trap is the fast path's
  // arity gate and any of these could acquire a "belt and braces" term.
  const FILES = [
    'controllers/emailTemplateController.js',
    'controllers/apiKeyController.js',
    'controllers/securityIssuanceController.js',
  ];

  it.each(FILES)('%s passes row_id alone in every write filter', (rel) => {
    const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    // `filter: { row_id: <anything>, <something else>` — a second key on the
    // same object literal.
    const offenders = [...code.matchAll(/filter:\s*\{\s*row_id\s*:[^}]*,[^}]*\}/g)]
      .map((m) => m[0]);

    expect(offenders).toEqual([]);
  });

  it('the ratchet regex matches the shape it is meant to catch', () => {
    // A silently non-matching pattern would make the assertion above pass
    // forever — the failure mode that let this bug ship.
    const probe = "filter: { row_id: existing.row_id || req.params.id, companyId },";
    expect([...probe.matchAll(/filter:\s*\{\s*row_id\s*:[^}]*,[^}]*\}/g)]).toHaveLength(1);

    const ok = "filter: { row_id: resolved.row_id }";
    expect([...ok.matchAll(/filter:\s*\{\s*row_id\s*:[^}]*,[^}]*\}/g)]).toHaveLength(0);
  });

  it("zerodbService's fast path is still arity-gated, so this invariant still matters", () => {
    // If the fast path is ever made arity-independent (recommended as a
    // follow-up on #1623, deliberately not done here because it changes
    // behaviour for every updateRows caller), this whole ratchet becomes
    // unnecessary — and this assertion is what will say so instead of leaving
    // a stale guard in place.
    const src = fs.readFileSync(
      path.join(__dirname, '../..', 'services/zerodbService.js'), 'utf8'
    );
    expect(src).toMatch(/Object\.keys\(filter\)\.length === 1/);
  });
});
