'use strict';

/**
 * Issue #1442 — Express-parsed operator objects reached the database filter.
 *
 *     // ?role[$ne]=user  =>  req.query.role === { $ne: 'user' }
 *     if (req.query.role) { filter.role = req.query.role; }
 *
 * Query parameters are strings by contract, but Express parses bracket syntax
 * into objects, so any field a caller could name became operator-queryable.
 *
 * WHAT THIS IS NOT, per the issue's own framing
 *
 * Tenancy is NOT bypassable. `companyId` is pinned server-side by
 * `resolveTargetCompanyId`, and every attempt to tamper with it — directly, via
 * an operator object, or alongside another injected field — is refused before
 * any query runs. The #988 scoping work holds. This is hardening, not a live
 * confidentiality bug, and the last describe block pins that so the fix cannot
 * be misread as a scoping repair.
 *
 * It is also not classic injection: ZeroDB receives a structured filter, not a
 * concatenated string, so there is no query-syntax escape.
 *
 * WHAT IT IS
 *
 *   1. An operator query surface the API never offered, inside the caller's own
 *      tenant — so the effective contract silently depends on whatever the data
 *      layer does with an unexpected operator.
 *   2. `$regex` is a ReDoS primitive. `.*` is harmless; a catastrophic pattern
 *      on the same path is not.
 *
 * WHY REJECT RATHER THAN STRIP — the load-bearing decision
 *
 * The codebase already has `sanitizeMongoQuery`, which strips operator keys. I
 * measured what it actually produces:
 *
 *     sanitizeMongoQuery({ role: { $ne: 'user' } })  =>  { role: {} }
 *
 * An EMPTY OBJECT. Forwarded into a filter, that constrains nothing and WIDENS
 * the query to every row in the tenant — the caller asked for a narrower set
 * and would be handed a broader one. That is #1033's evaporating-filter shape
 * reached from a different direction, so mounting the existing sanitiser would
 * have traded an unintended result set for an unintended larger one. A test
 * below pins that measurement, because it is the reason this fix looks the way
 * it does.
 *
 * WHY REJECT RATHER THAN ALLOWLIST
 *
 * An allowlist enumerates what is dangerous and stays correct only while nobody
 * adds an operator. "A query parameter is a string" enumerates what is
 * legitimate — a smaller, fixed set.
 *
 * SCOPE: #1442 names getAllUsers. Sweeping for the pattern found 14 forwarding
 * sites across SIX controllers, all fixed through one shared helper rather than
 * six hand-rolled type checks (#984).
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const {
  firstNonScalarQueryParam,
  refuseNonScalarQueryParams,
} = require('../../utils/queryScalars');
const { sanitizeMongoQuery } = require('../../utils/inputSanitizer');

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

// ---------------------------------------------------------------------------
// The helper's contract
// ---------------------------------------------------------------------------

describe('#1442 non-scalar query parameters are refused', () => {
  test('the operator objects from the issue are caught', () => {
    // These are the exact two the issue measured reaching ZeroDB with a 200.
    expect(firstNonScalarQueryParam({ role: { $ne: 'user' } }, ['role'])).toBe('role');
    expect(firstNonScalarQueryParam({ role: { $regex: '.*' } }, ['role'])).toBe('role');
  });

  test('a repeated parameter is caught too', () => {
    // `?role=a&role=b` yields ['a','b'], which these filters never meant to
    // accept either — and which would reach the filter as an array.
    expect(firstNonScalarQueryParam({ role: ['admin', 'user'] }, ['role'])).toBe('role');
  });

  test('a nested object with no operator is still refused', () => {
    // The rule is "must be a string", not "must contain no $". A plain nested
    // object is equally a filter shape the API never offered.
    expect(firstNonScalarQueryParam({ role: { x: 'y' } }, ['role'])).toBe('role');
  });

  test('legitimate string values pass', () => {
    expect(firstNonScalarQueryParam({ role: 'admin' }, ['role'])).toBeNull();
    expect(firstNonScalarQueryParam({ role: '' }, ['role'])).toBeNull();
    expect(firstNonScalarQueryParam({}, ['role'])).toBeNull();
    expect(firstNonScalarQueryParam({ role: undefined }, ['role'])).toBeNull();
  });

  test('only the NAMED parameters are checked', () => {
    // A handler declares which params it forwards into a filter. An operator
    // object on some unrelated param it never reads is not this guard's
    // business, and flagging it would fire on harmless requests.
    expect(firstNonScalarQueryParam({ unrelated: { $ne: 'x' } }, ['role'])).toBeNull();
  });

  test('it reports the FIRST offending key, so the 400 is actionable', () => {
    const offending = firstNonScalarQueryParam(
      { role: 'admin', status: { $ne: 'active' } }, ['role', 'status']);
    expect(offending).toBe('status');
  });

  test('a malformed query object does not throw', () => {
    for (const bad of [undefined, null, 'string', 42]) {
      expect(() => firstNonScalarQueryParam(bad, ['role'])).not.toThrow();
      expect(firstNonScalarQueryParam(bad, ['role'])).toBeNull();
    }
  });

  test('the express guard answers 400 and names the parameter', () => {
    const res = mkRes();
    const refused = refuseNonScalarQueryParams(
      { query: { role: { $ne: 'user' } } }, res, ['role']);

    expect(refused).toBe(true);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/role/);
  });

  test('the guard is silent on a clean request', () => {
    const res = mkRes();
    const refused = refuseNonScalarQueryParams(
      { query: { role: 'admin' } }, res, ['role']);

    expect(refused).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Why stripping was rejected — the measurement, pinned
// ---------------------------------------------------------------------------

describe('#1442 stripping the operator is NOT sufficient', () => {
  test('sanitizeMongoQuery leaves an empty object that constrains nothing', () => {
    // This is the whole reason the fix rejects rather than strips. If this
    // behaviour ever changes, the choice should be revisited — hence a test
    // rather than a comment.
    const stripped = sanitizeMongoQuery({ role: { $ne: 'user' } }, { allowOperators: false });

    expect(stripped).toEqual({ role: {} });
    // An empty object serialises as a term that cannot constrain the query...
    expect(JSON.stringify(stripped)).toBe('{"role":{}}');
    // ...so the filter WIDENS rather than narrows: #1033's shape, arrived at
    // from the opposite direction.
    expect(Object.keys(stripped.role)).toHaveLength(0);
  });

  test('the same is true for $regex', () => {
    const stripped = sanitizeMongoQuery({ role: { $regex: '.*' } }, { allowOperators: false });
    expect(stripped).toEqual({ role: {} });
  });
});

// ---------------------------------------------------------------------------
// The real handler
// ---------------------------------------------------------------------------

jest.mock('../../models/User', () => ({ find: jest.fn(), findOne: jest.fn(), countDocuments: jest.fn() }));

describe('#1442 getAllUsers refuses an operator object', () => {
  const User = require('../../models/User');
  const userController = require('../../controllers/userController');

  const ADMIN = { userId: 'u-a', role: 'admin', companyId: 'co-A' };

  beforeEach(() => {
    jest.clearAllMocks();
    User.find.mockResolvedValue([]);
  });

  const callList = async (query) => {
    const res = mkRes();
    await userController.getAllUsers({ user: ADMIN, query, params: {}, body: {} }, res);
    return res;
  };

  test('?role[$ne]=user is a 400, and no query runs', async () => {
    const res = await callList({ role: { $ne: 'user' } });

    // The issue measured a 200 here, with the operator reaching ZeroDB.
    expect(res.statusCode).toBe(400);
    expect(User.find).not.toHaveBeenCalled();
  });

  test('?role[$regex]=.* is a 400 — the ReDoS primitive never reaches the data layer', async () => {
    const res = await callList({ role: { $regex: '.*' } });

    expect(res.statusCode).toBe(400);
    expect(User.find).not.toHaveBeenCalled();
  });

  test('?status[$ne]=active is a 400 too', async () => {
    const res = await callList({ status: { $ne: 'active' } });

    expect(res.statusCode).toBe(400);
    expect(User.find).not.toHaveBeenCalled();
  });

  test('a legitimate ?role=admin still works, and still filters', async () => {
    const res = await callList({ role: 'admin' });

    expect(res.statusCode).toBe(200);
    // The filter must still carry both the pinned company AND the role —
    // rejecting non-scalars must not have cost the real filtering.
    expect(User.find).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: 'co-A', role: 'admin' }));
  });

  test('no filter params at all still lists the caller\'s own company', async () => {
    const res = await callList({});

    expect(res.statusCode).toBe(200);
    expect(User.find).toHaveBeenCalledWith({ companyId: 'co-A' });
  });
});

// ---------------------------------------------------------------------------
// Tenancy was never the gap — pinned so this is not misread
// ---------------------------------------------------------------------------

describe('#1442 tenancy remains pinned server-side, as the issue states', () => {
  const User = require('../../models/User');
  const userController = require('../../controllers/userController');

  beforeEach(() => {
    jest.clearAllMocks();
    User.find.mockResolvedValue([]);
  });

  test('a non-platform caller cannot name another company, operator or not', async () => {
    for (const query of [{ companyId: 'co-B' }, { companyId: { $ne: 'co-A' } }]) {
      jest.clearAllMocks();
      const res = mkRes();
      await userController.getAllUsers(
        { user: { userId: 'u-a', role: 'admin', companyId: 'co-A' }, query, params: {}, body: {} },
        res,
      );

      // Whatever the status, the query must never run against another company.
      if (User.find.mock.calls.length > 0) {
        expect(User.find.mock.calls[0][0].companyId).toBe('co-A');
      }
    }
  });

  test('the six swept controllers all route through the shared helper', () => {
    // #1442 names getAllUsers; the pattern was in six files. One helper, not
    // six hand-rolled type checks (#984) — so a future filter param is covered
    // by adding a key to a list.
    const fs = require('fs');
    const path = require('path');
    const files = [
      'userController.js',
      'equityGrantController.js',
      'stakeholderController.js',
      'SPVInvestor.js',
      'taskController.js',
      'customReportController.js',
    ];
    for (const file of files) {
      const src = fs.readFileSync(path.join(__dirname, '../../controllers', file), 'utf8');
      expect(src).toMatch(/refuseNonScalarQueryParams/);
    }
  });
});
