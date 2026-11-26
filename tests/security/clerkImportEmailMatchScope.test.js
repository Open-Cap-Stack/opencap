/**
 * Issue #1561: upsertClerkUser's email-match fallback had no companyId scope,
 * so a Clerk import could silently overwrite another company's user.
 *
 *   let existing = unwrap(
 *     await zerodbService.queryTable(USERS_TABLE, { filter: { clerkId: clerkUser.id } })
 *   );
 *
 *   if (existing.length === 0 && primaryEmail) {
 *     existing = unwrap(
 *       await zerodbService.queryTable(USERS_TABLE, { filter: { email: primaryEmail } })
 *     );                                            // ^ platform-wide
 *   }
 *
 * The clerkId match is fine — a Clerk instance's user ids are its own, so a
 * cross-tenant collision there is not a realistic concern. The EMAIL fallback
 * is the gap: filtered on email alone, it searches every tenant. When a user at
 * company B shares an email with someone in company A's connected Clerk
 * instance (a contractor working for two OpenCap customers, a reused personal
 * address, or coincidence as the platform grows), company A's admin importing
 * their own legitimate Clerk users writes to company B's row.
 *
 * SEVERITY, stated precisely so the fix is not oversold. The pre-existing guard
 *
 *   if (existing[0].companyId) delete safe.companyId;
 *   if (existing[0].role && existing[0].role !== 'employee') delete safe.role;
 *
 * does prevent tenancy reassignment and role escalation. So this is NOT account
 * takeover. What it is: an unauthorized cross-tenant write to PII —
 * firstName/lastName/imageUrl/clerkMetadata replaced with a stranger's data
 * from an unrelated company, plus clerkSynced: true stamped on an account that
 * was never synced — triggered by a routine action, silently, with no signal to
 * either party. Two tests here pin that guard too, so the fix cannot be
 * mistaken for what already worked.
 *
 * TWO TRAPS the obvious one-line fix falls into, both covered below:
 *
 *   1. `{ companyId, email }` is NOT a safe narrowing when companyId is null.
 *      importUsers supports a pre-company caller (getScope's userId fallback,
 *      and `const companyId = req.user?.companyId || null`), and a null filter
 *      value serialises away / is skipped by the post-filter — it means "skip
 *      this field", not "require it absent" (#1033, and #1177 in this very
 *      file). So adding the term would leave the platform-wide search intact
 *      while LOOKING scoped, which is worse than the original bug.
 *
 *   2. ZeroDB substring-matches string fields on reads (#979), so even a
 *      correctly-scoped filter can return a row whose email merely CONTAINS
 *      the value — `a@b.co` matching `a@b.com`. For an identity check whose
 *      entire purpose is "this is the same person", matching the wrong row is
 *      the failure being fixed, so an exact in-memory re-comparison is required
 *      rather than trusting the filter.
 */
process.env.SKIP_DB_SETUP = 'true';
// A real 32-byte key so the fixture is genuinely encrypted and the controller's
// own decryptKey path runs — stubbing it would skip the span under test.
process.env.ENCRYPTION_KEY = 'a'.repeat(64);

jest.mock('../../services/zerodbService');

// zerodbService builds its axios client at module load and attaches
// interceptors, so a bare jest.mock('axios') makes requiring this controller's
// dependency graph throw before any test runs. Same factory as
// tests/security/clerkImportStatsScope.test.js, for the same reason.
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

const IMPORTING_COMPANY = 'COMP-IMPORTER';
const VICTIM_COMPANY = 'COMP-VICTIM';
const SHARED_EMAIL = 'contractor@example.com';

const INTEGRATIONS_TABLE = 'integrations';
const USERS_TABLE = 'users';

/** The Clerk user company A legitimately owns and is importing. */
const clerkUser = {
  id: 'clerk_user_aaa',
  primary_email_address_id: 'idn_1',
  email_addresses: [{ id: 'idn_1', email_address: SHARED_EMAIL }],
  first_name: 'Imported',
  last_name: 'FromCompanyA',
  image_url: 'https://img.example/a.png',
  public_metadata: { source: 'companyA' },
};

/** Company B's pre-existing user, who merely shares the email address. */
function victimRow() {
  return {
    userId: 'user-victim',
    email: SHARED_EMAIL,
    companyId: VICTIM_COMPANY,
    role: 'founder',
    firstName: 'Real',
    lastName: 'VictimName',
    imageUrl: 'https://img.example/victim.png',
  };
}

function build(user, body = {}) {
  const req = { user, body, params: {}, query: {} };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

/**
 * Wire queryTable so the integrations read succeeds and the USERS reads behave
 * like the real store: clerkId misses (this Clerk user is new to OpenCap), and
 * the email lookup returns whatever `usersForEmailQuery` is set to — standing
 * in for "what the platform-wide search would find".
 */
let usersForEmailQuery = [];

function wire({ callerCompanyId }) {
  usersForEmailQuery = [];

  zerodbService.queryTable = jest.fn(async (table, opts) => {
    const filter = opts?.filter || {};

    if (table === INTEGRATIONS_TABLE) {
      return {
        data: [{
          row_data: {
            companyId: callerCompanyId,
            userId: 'user-importer',
            provider: 'clerk',
            ...encryptFixture('sk_test_clerk_secret'),
          },
        }],
      };
    }

    if (table === USERS_TABLE) {
      // The clerkId probe always misses: this Clerk user has never been
      // imported, which is exactly when the email fallback runs.
      if ('clerkId' in filter) return { data: [] };
      // The email probe. Returning the configured rows regardless of any
      // companyId term in the filter is deliberate — it emulates ZeroDB's
      // null-term-skipping behaviour, so a fix that merely ADDS a null
      // companyId key does not get false credit here (trap 1).
      return { data: usersForEmailQuery.map((r) => ({ row_data: r })) };
    }

    return { data: [] };
  });

  zerodbService.queryRows = zerodbService.queryTable;
  zerodbService.updateRows = jest.fn().mockResolvedValue({});
  zerodbService.insertRow = jest.fn().mockResolvedValue({ row_id: 'r1' });
  zerodbService.createTable = jest.fn().mockResolvedValue({});

  // Clerk returns exactly our one user, then an empty page to end pagination.
  let page = 0;
  axios.create = jest.fn(() => ({
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
    get: jest.fn(async () => ({ data: page++ === 0 ? [clerkUser] : [] })),
  }));
}

/** The USERS_TABLE write the import performed, if any. */
function userUpdateCall() {
  return zerodbService.updateRows.mock.calls.find((c) => c[0] === USERS_TABLE) || null;
}

/** The USERS_TABLE insert the import performed, if any. */
function userInsertCall() {
  return zerodbService.insertRow.mock.calls.find((c) => c[0] === USERS_TABLE) || null;
}

/** The filter used for the email-match probe, if the fallback ran. */
function emailProbeFilter() {
  const call = zerodbService.queryTable.mock.calls.find(
    (c) => c[0] === USERS_TABLE && c[1]?.filter && 'email' in c[1].filter
  );
  return call ? call[1].filter : null;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#1561 Clerk import never writes to another company\'s user', () => {
  const importer = {
    userId: 'user-importer',
    _id: 'user-importer',
    role: 'admin',
    companyId: IMPORTING_COMPANY,
  };

  // THE BUG. Company B's user shares the email. The import must not touch them.
  it('does not update a same-email user belonging to another company', async () => {
    wire({ callerCompanyId: IMPORTING_COMPANY });
    usersForEmailQuery = [victimRow()];

    const { req, res } = build(importer);
    await controller.importUsers(req, res);

    const update = userUpdateCall();
    if (update) {
      const filter = update[1]?.filter || {};
      expect(filter.userId).not.toBe('user-victim');
    }

    // The right outcome is a NEW user for the importing company, not an update
    // of a stranger's row.
    const insert = userInsertCall();
    expect(insert).not.toBeNull();
    expect(insert[1].companyId).toBe(IMPORTING_COMPANY);
  });

  // Trap 1. A null companyId term constrains nothing, so a fix that adds the
  // key without handling the pre-company caller is not a fix. Here the caller
  // HAS a company, so any scoping term that appears must carry a real value.
  it('scopes the email probe with a non-null company term, or does not rely on the probe', async () => {
    wire({ callerCompanyId: IMPORTING_COMPANY });
    usersForEmailQuery = [victimRow()];

    const { req, res } = build(importer);
    await controller.importUsers(req, res);

    const filter = emailProbeFilter();
    if (filter && 'companyId' in filter) {
      expect(filter.companyId).not.toBeNull();
      expect(filter.companyId).not.toBeUndefined();
      expect(filter.companyId).toBe(IMPORTING_COMPANY);
    }
    // Whether or not a companyId term is used, the outcome above must hold:
    // no write to the victim.
    const update = userUpdateCall();
    if (update) {
      expect((update[1]?.filter || {}).userId).not.toBe('user-victim');
    }
  });

  // Trap 2. ZeroDB substring-matches, so the probe can return a row whose email
  // merely CONTAINS the value. Same company, so scoping alone cannot save it —
  // only an exact comparison can.
  it('does not treat a substring email match as the same person', async () => {
    wire({ callerCompanyId: IMPORTING_COMPANY });
    // Same company, but a DIFFERENT address that contains the imported one as
    // a prefix — what a substring match would hand back.
    usersForEmailQuery = [{
      userId: 'user-not-the-same-person',
      email: `${SHARED_EMAIL}.au`,
      companyId: IMPORTING_COMPANY,
      role: 'employee',
      firstName: 'Someone',
      lastName: 'Else',
    }];

    const { req, res } = build(importer);
    await controller.importUsers(req, res);

    const update = userUpdateCall();
    if (update) {
      expect((update[1]?.filter || {}).userId).not.toBe('user-not-the-same-person');
    }
    const insert = userInsertCall();
    expect(insert).not.toBeNull();
    expect(insert[1].email).toBe(SHARED_EMAIL);
  });

  // The legitimate behaviour must survive: an existing user in the SAME company
  // with an EXACT email match is still re-identified and updated, not duplicated.
  it('still updates a same-company user whose email matches exactly', async () => {
    wire({ callerCompanyId: IMPORTING_COMPANY });
    usersForEmailQuery = [{
      userId: 'user-own-employee',
      email: SHARED_EMAIL,
      companyId: IMPORTING_COMPANY,
      role: 'employee',
      firstName: 'Old',
      lastName: 'Name',
    }];

    const { req, res } = build(importer);
    await controller.importUsers(req, res);

    const update = userUpdateCall();
    expect(update).not.toBeNull();
    expect(update[1].filter.userId).toBe('user-own-employee');
    expect(update[1].update.clerkId).toBe(clerkUser.id);
    // And no duplicate row was created for someone already present.
    expect(userInsertCall()).toBeNull();
  });

  // The clerkId path is unaffected: it is a strong identity signal and must
  // keep working without a company term, or re-importing would duplicate every
  // user. Guards against "fix the email probe by scoping every probe".
  it('still matches on clerkId without needing a company term', async () => {
    wire({ callerCompanyId: IMPORTING_COMPANY });

    zerodbService.queryTable = jest.fn(async (table, opts) => {
      const filter = opts?.filter || {};
      if (table === INTEGRATIONS_TABLE) {
        return {
          data: [{
            row_data: {
              companyId: IMPORTING_COMPANY,
              userId: 'user-importer',
              provider: 'clerk',
              ...encryptFixture('sk_test_clerk_secret'),
            },
          }],
        };
      }
      if (table === USERS_TABLE && 'clerkId' in filter) {
        return {
          data: [{
            row_data: {
              userId: 'user-already-synced',
              clerkId: clerkUser.id,
              email: SHARED_EMAIL,
              companyId: IMPORTING_COMPANY,
              role: 'employee',
            },
          }],
        };
      }
      return { data: [] };
    });
    zerodbService.queryRows = zerodbService.queryTable;

    const { req, res } = build(importer);
    await controller.importUsers(req, res);

    const update = userUpdateCall();
    expect(update).not.toBeNull();
    expect(update[1].filter.userId).toBe('user-already-synced');
    expect(userInsertCall()).toBeNull();
  });

  /**
   * DEFENCE-IN-DEPTH, pinned separately.
   *
   * Honest note on why these exist. The three tests above drive the mock so the
   * companyId filter term is IGNORED — deliberately, to emulate ZeroDB skipping
   * a null term and substring-matching a string one, so that merely adding the
   * term earns no credit. The consequence is that those three tests are
   * satisfied by the in-memory check ALONE: I verified this by reverting the
   * scoped filter and the `&& companyId` guard while keeping the in-memory
   * comparison, and all seven still passed.
   *
   * That is a real gap, not a nitpick: it would let a later refactor delete the
   * scoping and the pre-company guard with a green suite — the "passes for the
   * wrong reason" shape. Both layers are wanted (the filter narrows the read at
   * the store, the guard avoids a meaningless match before a company exists),
   * so both get their own assertion rather than relying on the outcome tests.
   */
  describe('defence in depth (each layer pinned independently)', () => {
    it('narrows the email probe at the store with a real companyId term', async () => {
      wire({ callerCompanyId: IMPORTING_COMPANY });
      usersForEmailQuery = [victimRow()];

      const { req, res } = build(importer);
      await controller.importUsers(req, res);

      const filter = emailProbeFilter();
      expect(filter).not.toBeNull();
      // The read itself must be scoped, not just the post-filtering. Without
      // this, the fix relies entirely on the in-memory comparison and a
      // platform-wide read still happens.
      expect(filter.companyId).toBe(IMPORTING_COMPANY);
    });

    it('does not email-match at all for a pre-company caller', async () => {
      // getScope's userId fallback: Clerk can be connected before a company
      // exists, so `req.user?.companyId || null` is legitimately null here.
      wire({ callerCompanyId: null });
      usersForEmailQuery = [victimRow()];

      const preCompanyImporter = {
        userId: 'user-precompany',
        _id: 'user-precompany',
        role: 'admin',
        companyId: null,
      };
      const { req, res } = build(preCompanyImporter);
      await controller.importUsers(req, res);

      // With no company on either side, "same email" is too weak a signal to
      // justify writing to an existing row. Crucially, a fix that just added
      // `companyId: null` to the filter would NOT satisfy this: the term would
      // serialise away (#1033), the probe would run platform-wide, and the
      // victim would match. So no email probe may be issued at all.
      expect(emailProbeFilter()).toBeNull();

      const update = userUpdateCall();
      if (update) {
        expect((update[1]?.filter || {}).userId).not.toBe('user-victim');
      }
      // The safe outcome is a new user.
      expect(userInsertCall()).not.toBeNull();
    });
  });

  // Pre-existing guard, pinned so the fix is not credited with it. These two
  // already passed before #1561 and must keep passing: the victim's tenancy and
  // role were never at risk, which is why this is a PII write and not a
  // takeover.
  describe('pre-existing guard (passed before this fix too)', () => {
    it('never overwrites an existing user\'s companyId', async () => {
      wire({ callerCompanyId: IMPORTING_COMPANY });
      usersForEmailQuery = [{
        userId: 'user-own-employee',
        email: SHARED_EMAIL,
        companyId: IMPORTING_COMPANY,
        role: 'employee',
      }];

      const { req, res } = build(importer);
      await controller.importUsers(req, res);

      const update = userUpdateCall();
      expect(update).not.toBeNull();
      expect(update[1].update).not.toHaveProperty('companyId');
    });

    it('never demotes or escalates an existing non-employee role', async () => {
      wire({ callerCompanyId: IMPORTING_COMPANY });
      usersForEmailQuery = [{
        userId: 'user-own-founder',
        email: SHARED_EMAIL,
        companyId: IMPORTING_COMPANY,
        role: 'founder',
      }];

      const { req, res } = build(importer);
      await controller.importUsers(req, res);

      const update = userUpdateCall();
      expect(update).not.toBeNull();
      expect(update[1].update).not.toHaveProperty('role');
    });
  });
});
