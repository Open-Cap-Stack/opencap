/**
 * Issue #1177: importUsers' post-import stats update filtered on a recomputed
 * company instead of the scope already resolved twenty lines above.
 *
 *   const scope = getScope(req.user);          // line 344 — correct
 *   const integration = await getIntegration(scope.id, scope.field);
 *   const companyId = req.user?.companyId || null;   // line 351 — recomputed
 *   ...
 *   await zerodbService.updateRows(INTEGRATIONS_TABLE, {
 *     filter: { companyId, provider: 'clerk' },      // null for a pre-company user
 *     update: { lastImportAt, lastImportCount, updatedAt },
 *   }).catch(() => {});
 *
 * THIS IS A CROSS-TENANT WRITE, NOT A NO-OP — the issue's own severity
 * correction, which I re-traced independently because the original filing
 * concluded the opposite ("not a security issue... functional only") and the
 * two cannot both be acted on:
 *
 *   - zerodbService.updateRows' unconstrained-update guard (the #818 defence)
 *     asks `Object.values(filter).some(v => v !== null && v !== undefined)`.
 *     `provider: 'clerk'` is non-null, so hasAnyConstraint is TRUE and the
 *     call is NOT refused.
 *   - The client-side post-filter then does
 *     `if (val === null || val === undefined) return true` — a null-valued
 *     filter entry is explicitly "skip this field", not "require it absent".
 *
 * So `companyId: null` contributes NO constraint, the only enforced term is
 * `provider: 'clerk'`, and the update lands on every Clerk integration row —
 * overwriting every other user's and company's lastImportAt/lastImportCount
 * with this caller's numbers. The trailing `.catch(() => {})` makes it silent.
 *
 * Worth naming precisely: the #818 guard works as designed. It refuses a
 * filter with NO non-null constraint. This call slips past because it has
 * exactly one, which satisfies the guard while being nowhere near enough to
 * identify a single row. A guard-shaped gap rather than a missing guard — which
 * is why the fix is at the call site and not in the guard.
 *
 * The pre-company user is not a hypothetical: getScope's userId fallback exists
 * specifically so Clerk can be connected before a company exists, per its own
 * comment.
 *
 * NOTE the local `companyId` is NOT removed — it is legitimately used to stamp
 * imported users via upsertClerkUser. Only the filter was wrong.
 */
process.env.SKIP_DB_SETUP = 'true';
// A real 32-byte key, so the fixture below can be genuinely encrypted and the
// controller's actual decryptKey path runs. Stubbing decryption instead would
// skip the code between the integration read and the stats update, which is
// precisely the span under test.
process.env.ENCRYPTION_KEY = 'a'.repeat(64);

jest.mock('../../services/zerodbService');

// zerodbService builds its own axios client at MODULE LOAD and attaches
// interceptors, so a bare jest.mock('axios') makes the require of this
// controller's dependency graph throw before any test runs. The factory
// therefore returns a client shaped enough for that constructor; individual
// tests override axios.create for the Clerk client they care about.
jest.mock('axios', () => {
  const client = () => ({
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
    get: jest.fn().mockResolvedValue({ data: [] }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn().mockResolvedValue({ data: {} }),
    delete: jest.fn().mockResolvedValue({ data: {} }),
  });
  return { create: jest.fn(client), ...client() };
});

const crypto = require('crypto');
const zerodbService = require('../../services/zerodbService');
const axios = require('axios');
const controller = require('../../controllers/clerkIntegrationController');

/** Encrypt a Clerk secret the same way the controller's encryptKey does. */
function encryptFixture(plaintext) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    encryptedKey: enc.toString('hex'),
    iv: iv.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
  };
}

const OWN_COMPANY = 'COMP-OWN';
const USER_ID = 'user-precompany';

/** A caller who has connected Clerk but has no company yet — getScope's fallback case. */
const preCompanyUser = { userId: USER_ID, _id: USER_ID, role: 'admin', companyId: null };
/** A caller who does have a company. */
const companyUser = { userId: 'user-with-co', _id: 'user-with-co', role: 'admin', companyId: OWN_COMPANY };

function build(user) {
  const req = { user, body: {}, params: {}, query: {} };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/** The filter passed to the stats updateRows call, if any. */
function statsFilter() {
  const call = zerodbService.updateRows.mock.calls.find(
    (c) => c[1]?.update && 'lastImportCount' in c[1].update
  );
  return call ? call[1].filter : null;
}

beforeEach(() => {
  jest.clearAllMocks();

  // A connected Clerk integration row, as `connect` writes it for a
  // pre-company user: keyed on userId, not companyId.
  zerodbService.queryTable = jest.fn().mockResolvedValue({
    data: [{
      row_data: {
        userId: USER_ID,
        provider: 'clerk',
        ...encryptFixture('sk_test_clerk_secret'),
      },
    }],
  });
  zerodbService.queryRows = zerodbService.queryTable;
  zerodbService.updateRows = jest.fn().mockResolvedValue({});
  zerodbService.insertRow = jest.fn().mockResolvedValue({ row_id: 'r1' });
  zerodbService.createTable = jest.fn().mockResolvedValue({});

  // Clerk returns no users, so the import completes immediately and reaches the
  // stats update — which is the code under test, not the import loop.
  axios.create = jest.fn(() => ({
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
    get: jest.fn().mockResolvedValue({ data: [] }),
  }));
});

describe('#1177 the stats update is scoped to the row it belongs to', () => {
  it('never filters on a null companyId', async () => {
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    const filter = statsFilter();
    if (filter) {
      // The whole bug: a null-valued key is skipped by the post-filter, so this
      // term constrains nothing and the update reaches every provider:'clerk'
      // row. A filter that cannot identify one row must not be used for a
      // write.
      expect(filter.companyId).not.toBeNull();
      expect('companyId' in filter ? filter.companyId : 'absent').not.toBeNull();
    }
  });

  it('uses the same scope field the integration was read under', async () => {
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    const filter = statsFilter();
    expect(filter).not.toBeNull();
    // connect/disconnect/getStatus all key on { [scope.field]: scope.id }. The
    // stats update now matches them, so the row it updates is the row it read.
    expect(filter.userId).toBe(USER_ID);
    expect(filter.provider).toBe('clerk');
  });

  it('the filter has at least one constraint that actually identifies a row', async () => {
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    const filter = statsFilter();
    const effective = Object.entries(filter).filter(
      ([, v]) => v !== null && v !== undefined
    );
    // `provider: 'clerk'` alone satisfies the #818 guard while matching every
    // tenant's row — so the test requires a second, identifying term rather
    // than merely "some non-null key".
    const identifying = effective.filter(([k]) => k !== 'provider');
    expect(identifying.length).toBeGreaterThan(0);
  });

  it('still scopes by companyId when the caller has one', async () => {
    zerodbService.queryTable.mockResolvedValue({
      data: [{
        row_data: {
          companyId: OWN_COMPANY,
          provider: 'clerk',
          ...encryptFixture('sk_test_clerk_secret'),
        },
      }],
    });
    const { req, res } = build(companyUser);

    await controller.importUsers(req, res);

    const filter = statsFilter();
    expect(filter.companyId).toBe(OWN_COMPANY);
  });

  it('does not write the stats update with a provider-only filter', async () => {
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    const filter = statsFilter();
    expect(Object.keys(filter).sort()).not.toEqual(['provider']);
  });
});

describe('#1177 the import itself is unaffected', () => {
  it('still refuses a caller it cannot identify', async () => {
    const { req, res } = build({ userId: null, companyId: null, role: 'admin' });

    await controller.importUsers(req, res);

    expect(res.statusCode).toBe(401);
  });

  it('still refuses when no integration is connected', async () => {
    zerodbService.queryTable.mockResolvedValue({ data: [] });
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    expect(res.statusCode).toBe(400);
  });

  it('still returns the import counts', async () => {
    const { req, res } = build(preCompanyUser);

    await controller.importUsers(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.payload).toHaveProperty('created');
    expect(res.payload).toHaveProperty('updated');
  });
});

/*
 * DELIBERATELY NOT TESTED HERE: the two zerodbService facts this fix's
 * reasoning turns on —
 *
 *   updateRows' #818 guard:  Object.values(filter).some(v => v !== null && ...)
 *   queryTable's post-filter: if (val === null || val === undefined) return true;
 *
 * I wrote source-text assertions pinning both, then removed them. #1355's guard
 * (tests/security/globalMockUnmockGuard.test.js) scans every suite for
 * `path.join/resolve(__dirname, ...<globally-mocked module>...)`, to catch a
 * module loaded by an absolute specifier that a relative jest.unmock cannot
 * match. Its character class spans newlines, so any construction that reads
 * zerodbService.js by path from this file trips it — even though these
 * assertions read the file as TEXT and never load the module, so there is no
 * unmock that would make them legitimate.
 *
 * Suppressing a real guard to keep two low-value assertions is the wrong trade:
 * the guard exists precisely so that a suite silently running against the
 * global fake gets noticed, and adding the first exception to it makes the next
 * one easier. The behavioural coverage above is what actually protects this
 * fix — it asserts the FILTER the handler passes, which is the thing that was
 * wrong — and those two facts are documented at the call site in
 * controllers/clerkIntegrationController.js with the trace that establishes
 * them.
 */
