/**
 * Issue #905: the SAFE detail view renders blank fields despite a 200.
 *
 * WHAT I COULD AND COULD NOT CONFIRM, stated up front because the issue's
 * headline is a FRONTEND diagnosis and this file only fixes the backend half.
 *
 * I probed the real `getSAFE` handler with the issue's own repro id (a bare
 * uuid, `43250fe9-...`) against a row shaped like the one it describes. The
 * handler returns `investorName`, `investmentAmount` and `status` correctly —
 * so "every field renders as a dash" is NOT the backend dropping them, and the
 * issue is right that the frontend's field mapping on that view is the cause of
 * most of it. That part is not fixable here.
 *
 * THE ONE FIELD THAT IS GENUINELY THE BACKEND'S FAULT
 *
 * `getCompanySAFEs` (the list) backfills `issueDate` from `createdAt`:
 *
 *     if (!normalized.issueDate && normalized.createdAt) {
 *       normalized.issueDate = normalized.createdAt;
 *     }
 *
 * `getSAFE` (the detail) does not. So for any SAFE created without an explicit
 * issueDate — which is every SAFE created through the "New SAFE" form the issue
 * used — the list shows a date and the detail serves `issueDate: undefined`.
 * The detail view's `Date -` is therefore a REAL backend inconsistency, not a
 * mapping bug: there is nothing for the frontend to map.
 *
 * That is the #905-adjacent class the issue itself names — "the frontend's
 * field mapping on this detail view does not match the response shape". Two
 * endpoints serving the same record with different shapes is how that happens,
 * and the fix is to make them agree rather than to ask every consumer to know
 * which endpoint it called.
 *
 * ALSO CHECKED AND FOUND SOUND, so it is not changed:
 *   - `resolveSafe` tries `findOne({ safeId })` then `findById`, so a bare
 *     row_id resolves (real safeIds are `safe_<uuid>`, so the issue's bare-uuid
 *     URL only ever matched via the row_id path).
 *   - `normalizeSafeType` maps post_money -> post-money identically on both.
 *   - Bug 2 (delete appears to succeed but no DELETE request is sent) is
 *     frontend: the issue's own capture shows no request reaching the server,
 *     and `DELETE /safes/:safeId` exists and is role-gated correctly.
 */

jest.mock('../../../models/SAFE', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
  VALID_STATUSES: ['draft', 'issued', 'funded', 'converted', 'cancelled'],
  VALID_SAFE_TYPES: ['post-money', 'pre-money'],
}));

jest.mock('../../../middleware/companyScope', () => {
  const actual = jest.requireActual('../../../middleware/companyScope');
  return { ...actual, assertCompanyOwnership: jest.fn(() => true) };
});

const SAFE = require('../../../models/SAFE');
const controller = require('../../../controllers/safeController');

const COMPANY = 'ainative-studio';
const ROW_ID = '43250fe9-8eff-477d-aed0-6d6b805a30a6';

const USER = { userId: 'u_1', id: 'u_1', role: 'super_admin', companyId: COMPANY, email: 'a@b.c' };

/**
 * A SAFE as the "New SAFE" form actually creates one: no explicit issueDate,
 * so `createdAt` is the only date on the row. This is the shape #905's repro
 * produced.
 */
function safeRow(overrides = {}) {
  return {
    row_id: ROW_ID,
    safeId: `safe_${ROW_ID}`,
    companyId: COMPANY,
    investorName: 'QA Lifecycle Test Investor',
    investorEmail: 'qa-test@example.com',
    investmentAmount: 1000,
    status: 'draft',
    safeType: 'post_money',
    createdAt: '2026-11-26T12:00:00.000Z',
    ...overrides,
  };
}

function mockReqRes(safeId = ROW_ID) {
  return {
    req: { params: { safeId, companyId: COMPANY }, query: {}, body: {}, user: USER },
    res: { json: jest.fn(), status: jest.fn().mockReturnThis() },
  };
}

const detailOf = (res) => res.json.mock.calls[0][0].data;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#905 the detail endpoint must serve the same shape as the list', () => {
  it('backfills issueDate from createdAt, as the list already does', async () => {
    // THE BUG. The list showed a date one click earlier; the detail served
    // `issueDate: undefined`, so the view had nothing to render.
    SAFE.findOne.mockResolvedValue(safeRow());
    const { req, res } = mockReqRes();
    await controller.getSAFE(req, res);

    expect(detailOf(res).issueDate).toBe('2026-11-26T12:00:00.000Z');
  });

  it('does not overwrite an explicit issueDate', async () => {
    SAFE.findOne.mockResolvedValue(safeRow({ issueDate: '2026-01-15T00:00:00.000Z' }));
    const { req, res } = mockReqRes();
    await controller.getSAFE(req, res);

    expect(detailOf(res).issueDate).toBe('2026-01-15T00:00:00.000Z');
  });

  it('leaves issueDate absent when there is no date at all to derive it from', async () => {
    // Inventing `new Date()` here would date a legal instrument to whenever
    // someone happened to open the page — worse than showing a dash.
    SAFE.findOne.mockResolvedValue(safeRow({ createdAt: undefined }));
    const { req, res } = mockReqRes();
    await controller.getSAFE(req, res);

    expect(detailOf(res).issueDate).toBeUndefined();
  });

  it('serves the SAME issueDate the list serves for the same row', async () => {
    // The actual property under test: parity. Asserting the detail in
    // isolation would not catch the two drifting apart again.
    const row = safeRow();

    SAFE.findOne.mockResolvedValue({ ...row });
    const detail = mockReqRes();
    await controller.getSAFE(detail.req, detail.res);

    SAFE.find.mockResolvedValue([{ ...row }]);
    SAFE.countDocuments.mockResolvedValue(1);
    const list = mockReqRes();
    await controller.getCompanySAFEs(list.req, list.res);

    const listRow = list.res.json.mock.calls[0][0].data[0];
    expect(detailOf(detail.res).issueDate).toBe(listRow.issueDate);
  });

  it('normalizes safeType identically on both endpoints', async () => {
    const row = safeRow({ safeType: 'post_money' });

    SAFE.findOne.mockResolvedValue({ ...row });
    const detail = mockReqRes();
    await controller.getSAFE(detail.req, detail.res);

    SAFE.find.mockResolvedValue([{ ...row }]);
    SAFE.countDocuments.mockResolvedValue(1);
    const list = mockReqRes();
    await controller.getCompanySAFEs(list.req, list.res);

    expect(detailOf(detail.res).safeType).toBe('post-money');
    expect(list.res.json.mock.calls[0][0].data[0].safeType).toBe('post-money');
  });
});

describe('#905 the fields the issue reported as blank ARE returned', () => {
  // Recorded so the frontend half of #905 is not mis-triaged back to the
  // backend. These all come through; the dashes are a mapping bug on that view.
  it('returns investorName, investmentAmount and status', async () => {
    SAFE.findOne.mockResolvedValue(safeRow());
    const { req, res } = mockReqRes();
    await controller.getSAFE(req, res);

    const d = detailOf(res);
    expect(d.investorName).toBe('QA Lifecycle Test Investor');
    expect(d.investmentAmount).toBe(1000);
    expect(d.status).toBe('draft');
  });

  it('resolves a bare row_id, which is what the repro URL used', async () => {
    // Real safeIds are `safe_<uuid>`, so the issue's `43250fe9-...` URL could
    // only ever have matched via the row_id fallback. Confirming it does.
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(safeRow({ safeId: undefined }));

    const { req, res } = mockReqRes(ROW_ID);
    await controller.getSAFE(req, res);

    expect(detailOf(res).investorName).toBe('QA Lifecycle Test Investor');
  });

  it('still 404s a genuinely missing SAFE', async () => {
    SAFE.findOne.mockResolvedValue(null);
    SAFE.findById.mockResolvedValue(null);

    const { req, res } = mockReqRes('nope');
    await controller.getSAFE(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });
});
