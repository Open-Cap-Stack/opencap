'use strict';

/**
 * Issue #1173 — /api/v1/me/* leaked another company's equity and documents
 * through the stakeholder-email join, on the COMMON path.
 *
 * Commit 6195059 added that join to fix a real problem (#687: grants are keyed
 * by `employeeId`/`stakeholderId`, not `userId`) and introduced a cross-tenant
 * leak doing it:
 *
 *     const stakeholders = await databaseAdapter.find('Stakeholder', { email });
 *     //                                                             ^^^^^^^ no company term
 *     const stkGrants = await databaseAdapter.find('EquityGrant', { employeeId: stkId });
 *     //                                                          ^^^^^^^^^^^^^^^^^^^ nor here
 *
 * WHY THIS IS NOT AN EDGE CASE
 *
 * The join runs whenever the primary `userId` lookup returns zero rows, which
 * the #687 commit message itself describes as the normal case ("equity grants
 * use employeeId... documents use stakeholderId"). So it is the majority path
 * for this endpoint, not a degraded-auth fallback — unlike the #834 family,
 * which only fires when `req.user.companyId` is falsy.
 *
 * FOUR DEFECTS, NOT THE ONE FILED
 *
 *   1. The email join had no company term (what #1173 reported), in all three
 *      of getMyEquity / getMyDocuments / getMyValuation.
 *   2. getMyDocuments did not even DESTRUCTURE companyId, so its PRIMARY
 *      lookup `find('Document', { userId })` was unscoped as well — no second
 *      lookup required to trigger the leak.
 *   3. ZeroDB substring-matches string fields and `find()` has no exact-match
 *      post-filter (#979 — only findById has one). So the leak did not require
 *      a SHARED email: `bo@acme.com` also matched `turbo@acme.com.au`. Much
 *      wider than "advisors on two cap tables".
 *   4. getMyValuation's `Valuation409A.findOne({ companyId })` serialises an
 *      undefined companyId away, making it `findOne({})` — an arbitrary
 *      company's price per share, used to price the caller's own shares
 *      (#1033's no-greppable-signature shape).
 *
 * THE VALUATION CASE IS A CORRUPTION, NOT A LISTING
 *
 * A foreign grant did not merely appear in a list there — it was SUMMED into
 * totalVestedShares and multiplied by this company's price per share. The
 * employee's own reported share value came back silently wrong with no foreign
 * row in the response to explain it. Asserted on the computed NUMBER, because
 * a response-shape assertion cannot see this.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../../models/Valuation409A', () => ({ findOne: jest.fn() }));
jest.mock('../../services/equityGrantService', () => ({ calculateVestedShares: jest.fn() }));

const databaseAdapter = require('../../services/databaseAdapter');
const Valuation409A = require('../../models/Valuation409A');
const equityGrantService = require('../../services/equityGrantService');

const controller = require('../../controllers/employeeSelfServiceController');

const MY_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';
const MY_EMAIL = 'bo@acme.com';

// An employee: the lowest-privilege role the /me/* routes admit, so this is
// reachable by the least-trusted caller the platform has.
const EMPLOYEE = {
  userId: 'user-1', role: 'employee', companyId: MY_CO, email: MY_EMAIL,
};
// A caller whose token carries no company. The platform really issues these
// (#996, #1033), and every handler here used to treat it as a wildcard.
const SCOPELESS = { userId: 'user-1', role: 'employee', companyId: undefined, email: MY_EMAIL };

// My own stakeholder record, and a foreign one sharing my exact email — the
// advisor/scout/investor case #1173 describes.
const MY_STAKEHOLDER = { stakeholderId: 'STK-MINE', email: MY_EMAIL, companyId: MY_CO };
const THEIR_STAKEHOLDER = { stakeholderId: 'STK-THEIRS', email: MY_EMAIL, companyId: OTHER_CO };
// A foreign stakeholder whose email merely SUBSTRING-matches mine. Nobody
// shares an address with me here, yet ZeroDB's matching returns this row.
const SUBSTRING_STAKEHOLDER = {
  stakeholderId: 'STK-SUBSTR', email: 'turbo@acme.com.au', companyId: OTHER_CO,
};

const MY_GRANT = {
  grantId: 'GRANT-MINE', employeeId: 'STK-MINE', companyId: MY_CO, numberOfShares: 1000,
};
const THEIR_GRANT = {
  grantId: 'GRANT-THEIRS', employeeId: 'STK-THEIRS', companyId: OTHER_CO, numberOfShares: 9000,
};

// Issue #1380: these document fixtures were keyed by `stakeholderId`, which
// `models/Document.js` DOES NOT DECLARE (26 fields: `uploadedBy`, no
// `stakeholderId`, no `userId`). The rows fed in here could therefore never
// exist, and the handler's real query matched nothing in production — so the
// tenancy assertions below were validated against impossible data, and would
// have passed equally well against a handler that always returned `[]`.
//
// Re-keyed onto `uploadedBy`: the field the handler now queries, and the one
// documentController itself uses as "this is your document"
// (controllers/documentController.js:397 and :1103). Every tenancy assertion
// is preserved verbatim — only the identity field is corrected — so these keep
// testing exactly what #1173 intended, now against data the schema can hold.
const MY_DOC = { id: 'DOC-MINE', uploadedBy: 'user-1', companyId: MY_CO, title: 'My Offer' };
// Still `uploadedBy: 'user-1'`, so this row passes the IDENTITY term and can
// only be excluded by the tenancy check — which is the point of the test.
const THEIR_DOC = {
  id: 'DOC-THEIRS', uploadedBy: 'user-1', companyId: OTHER_CO, title: 'Their Offer',
};
// Documents are the one model here whose tenancy is NOT reliably on
// `companyId` — documentController writes `ownerCompany` on some paths. A fix
// that read a bare `row.companyId` would silently DROP this, turning a leak fix
// into an availability bug on the same endpoint.
const MY_DOC_ALIAS_TENANCY = {
  id: 'DOC-MINE-ALIAS', uploadedBy: 'user-1', ownerCompany: MY_CO, title: 'My Grant Agreement',
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user) => {
  const res = mkRes();
  await handler({ params: {}, body: {}, query: {}, user }, res);
  return res;
};

/**
 * Stand in for ZeroDB's actual matching semantics rather than an exact-match
 * mock, so these tests exercise the behaviour the fix has to survive.
 *
 * Two properties are modelled deliberately:
 *   - string fields SUBSTRING-match (#979), which is what makes defect 3 real;
 *   - an `undefined` value in the filter serialises away and constrains
 *     nothing (#1033), which is what makes defect 4 real.
 * A mock that compared with === would make the vulnerable code look safe, and
 * the tests would pass against it.
 */
const zeroDbLike = (rows) => (_model, filter = {}) => {
  const matched = rows.filter((row) =>
    Object.entries(filter).every(([k, v]) => {
      if (v === undefined || v === null) return true;          // serialises away
      const rowVal = row[k];
      if (rowVal === undefined || rowVal === null) return false;
      return String(rowVal).includes(String(v));               // substring match
    })
  );
  return Promise.resolve(matched);
};

beforeEach(() => {
  jest.resetAllMocks();
  equityGrantService.calculateVestedShares.mockImplementation((grant) => ({
    vestedShares: grant.numberOfShares,
    unvestedShares: 0,
  }));
});

const grantIds = (res) => (res.body || []).map((g) => g.grantId).sort();
const docIds = (res) => (res.body || []).map((d) => d.id).sort();

// ────────────────────────────── GET /me/equity ───────────────────────────────

describe('#1173 GET /me/equity must not return another company\'s grants', () => {
  test('a foreign stakeholder sharing my email does not bring its grants with it', async () => {
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, THEIR_STAKEHOLDER, MY_GRANT, THEIR_GRANT])
    );

    const res = await call(controller.getMyEquity, EMPLOYEE);

    expect(res.statusCode).toBe(200);
    expect(grantIds(res)).toEqual(['GRANT-MINE']);
  });

  test('a foreign stakeholder whose email merely SUBSTRING-matches mine is excluded (#979)', async () => {
    // Nobody shares my address here. The old code still reached this row,
    // because ZeroDB substring-matches and find() has no exact-match filter.
    const theirSubstringGrant = {
      grantId: 'GRANT-SUBSTR', employeeId: 'STK-SUBSTR', companyId: OTHER_CO, numberOfShares: 500,
    };
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, SUBSTRING_STAKEHOLDER, MY_GRANT, theirSubstringGrant])
    );

    const res = await call(controller.getMyEquity, EMPLOYEE);

    expect(grantIds(res)).toEqual(['GRANT-MINE']);
  });

  test('my own grants still come back through the email join (the #687 fix is preserved)', async () => {
    // No grant carries my userId — the whole reason 6195059 added the join.
    databaseAdapter.find.mockImplementation(zeroDbLike([MY_STAKEHOLDER, MY_GRANT]));

    const res = await call(controller.getMyEquity, EMPLOYEE);

    expect(grantIds(res)).toEqual(['GRANT-MINE']);
    expect(res.body[0].vestedShares).toBe(1000);
  });

  test('a caller with no company scope is refused, not handed every tenant', async () => {
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, THEIR_STAKEHOLDER, MY_GRANT, THEIR_GRANT])
    );

    const res = await call(controller.getMyEquity, SCOPELESS);

    expect(res.statusCode).toBe(403);
  });
});

// ───────────────────────────── GET /me/documents ─────────────────────────────

describe('#1173 GET /me/documents must not return another company\'s documents', () => {
  test('the PRIMARY identity lookup is scoped too, not just the email join', async () => {
    // Defect 2: this handler never destructured companyId, so this path alone
    // leaked — a foreign document carrying a substring-matching identity came
    // back with no stakeholder join involved at all.
    //
    // Issue #1380: re-keyed from `userId` to `uploadedBy` and retitled. The
    // property under test is unchanged and still the one #1173 cares about —
    // the primary lookup must be company-scoped, and a substring-matching
    // identity from another tenant must not survive it. Only the field name is
    // corrected: `Document` never declared `userId`, so the old fixture rows
    // could not exist and the real query matched nothing.
    //
    // `user-10` substring-contains `user-1`, which is how ZeroDB's matching
    // (#979) returns the foreign row in the first place — so this also covers
    // the exact-match re-assertion the handler now makes on `uploadedBy`.
    const myDocByUser = { id: 'DOC-U-MINE', uploadedBy: 'user-1', companyId: MY_CO };
    const theirDocByUser = { id: 'DOC-U-THEIRS', uploadedBy: 'user-10', companyId: OTHER_CO };
    databaseAdapter.find.mockImplementation(zeroDbLike([myDocByUser, theirDocByUser]));

    const res = await call(controller.getMyDocuments, EMPLOYEE);

    expect(res.statusCode).toBe(200);
    expect(docIds(res)).toEqual(['DOC-U-MINE']);
  });

  test('a foreign stakeholder sharing my email does not bring its documents', async () => {
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, THEIR_STAKEHOLDER, MY_DOC, THEIR_DOC])
    );

    const res = await call(controller.getMyDocuments, EMPLOYEE);

    expect(docIds(res)).toEqual(['DOC-MINE']);
  });

  test('my own document whose tenancy is on `ownerCompany` is still returned (#970 aliases)', async () => {
    // The regression a bare `row.companyId` check would have introduced:
    // documentController writes tenancy to ownerCompany on some paths, so this
    // is one of the caller's real documents and must survive the filter.
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, THEIR_STAKEHOLDER, MY_DOC_ALIAS_TENANCY, THEIR_DOC])
    );

    const res = await call(controller.getMyDocuments, EMPLOYEE);

    expect(docIds(res)).toEqual(['DOC-MINE-ALIAS']);
  });

  test('a document with no resolvable tenancy under any alias is dropped, not kept (#970)', async () => {
    const untenanted = { id: 'DOC-NO-CO', stakeholderId: 'STK-MINE', title: 'orphan' };
    databaseAdapter.find.mockImplementation(zeroDbLike([MY_STAKEHOLDER, untenanted]));

    const res = await call(controller.getMyDocuments, EMPLOYEE);

    expect(docIds(res)).toEqual([]);
  });

  test('a caller with no company scope is refused', async () => {
    databaseAdapter.find.mockImplementation(zeroDbLike([MY_DOC, THEIR_DOC]));

    const res = await call(controller.getMyDocuments, SCOPELESS);

    expect(res.statusCode).toBe(403);
  });
});

// ───────────────────────────── GET /me/valuation ─────────────────────────────

describe('#1173 GET /me/valuation must not price my shares with another company\'s grants', () => {
  const MY_VALUATION = { pricePerShare: 10, effectiveDate: '2026-01-01', totalShares: 100000 };

  test('a foreign grant is not summed into my own share value', async () => {
    Valuation409A.findOne.mockResolvedValue(MY_VALUATION);
    databaseAdapter.find.mockImplementation(
      zeroDbLike([MY_STAKEHOLDER, THEIR_STAKEHOLDER, MY_GRANT, THEIR_GRANT])
    );

    const res = await call(controller.getMyValuation, EMPLOYEE);

    expect(res.statusCode).toBe(200);
    // 1000 of my vested shares x $10. Pre-fix this was (1000 + 9000) x $10 =
    // 100000 — a corrupted NUMBER with no foreign row in the response to
    // explain it, which is why this asserts the value and not the shape.
    expect(res.body.employeeShareValue).toBe(10000);
  });

  test('a scopeless caller is refused rather than priced off an arbitrary company\'s 409A', async () => {
    // Defect 4: `findOne({ companyId: undefined })` is `findOne({})`, so the
    // mock returns a valuation here exactly as the real adapter would.
    Valuation409A.findOne.mockResolvedValue(MY_VALUATION);
    databaseAdapter.find.mockImplementation(zeroDbLike([MY_STAKEHOLDER, MY_GRANT]));

    const res = await call(controller.getMyValuation, SCOPELESS);

    expect(res.statusCode).toBe(403);
    expect(Valuation409A.findOne).not.toHaveBeenCalled();
  });

  test('my own valuation and share value still compute normally', async () => {
    Valuation409A.findOne.mockResolvedValue(MY_VALUATION);
    databaseAdapter.find.mockImplementation(zeroDbLike([MY_STAKEHOLDER, MY_GRANT]));

    const res = await call(controller.getMyValuation, EMPLOYEE);

    expect(res.statusCode).toBe(200);
    expect(res.body.pricePerShare).toBe(10);
    expect(res.body.employeeShareValue).toBe(10000);
  });
});
