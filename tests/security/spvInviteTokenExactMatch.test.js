'use strict';

/**
 * Issue #2099 — `SPVInvestor.findByInviteToken` had no exact re-comparison, so
 * a short token PREFIX matched a real SPV invite and the public, pre-auth
 * `GET /spv/join/:token` disclosed the SPV's name, purpose and target size.
 *
 * `models/SPVInvestor.js:136-138`:
 *
 *     async findByInviteToken(token) {
 *       return baseModel.findOne.call(baseModel, { inviteToken: token });
 *     },
 *
 * #979 established that ZeroDB substring-matches string fields on reads, and
 * `ZeroDBModel.find` applies no client-side exact-match post-filter — it
 * passes the filter to the store and unwraps the rows. So a value that is
 * merely a SUBSTRING of a real token returns that token's row.
 *
 * THIS IS #1546, UNFIXED ON THE SPV COPY. That issue fixed the identical
 * defect on `User.inviteToken`, and `services/inviteRedemptionService.js:126`
 * carries the reasoning and the remedy:
 *
 *     if (!found || String(found.inviteToken ?? '') !== String(inviteToken)) {
 *
 * pinned by tests/security/inviteRedemptionSingleUse.test.js:263. The SPV copy
 * is the same field name, generated the same way
 * (`crypto.randomBytes(32).toString('hex')`, a 64-char hex string), reached by
 * the same `findOne({ inviteToken })` shape — and had no re-comparison.
 * #1546's sweep did not reach it.
 *
 * REACHABILITY. `GET /api/v1/spv/join/:token` is declared at
 * routes/v1/spvRoutes.js:71, BEFORE `router.use(authenticateToken)` at :74,
 * and documented "Public — intentionally unauthenticated ... The 32-byte token
 * is the credential." Walked in-process rather than inferred from a curl
 * status, and live under two mounts:
 *
 *     GET /api/v1/spvs/join/:token
 *     GET /api/v1/spv/join/:token
 *
 * WHAT A GUESSED PREFIX DISCLOSED. `validateInviteToken` returns the SPV's
 * SPVID, Name, Purpose and Status, its targetSize/allocation and
 * lpMinimumInvestment, and the invite's status and dates — for any SPV on the
 * platform, with no tenancy involved, since the token is the only scope. The
 * route's own docblock claims a property it did not hold: "answers 404
 * identically for an unknown and a revoked token so the endpoint cannot be
 * used to probe which tokens exist." Short prefixes were precisely that probe,
 * and a successful probe returned data rather than a 404.
 *
 * Read-side only: `findByInviteToken` has one caller and it does not write, so
 * a matched prefix never let anyone join an SPV or alter a record. Disclosure
 * and enumeration, not redemption — which is why this is a bug rather than an
 * escalation.
 *
 * WHAT THESE TESTS DO AND DO NOT MEASURE, stated because the issue was careful
 * about it. The store below REPRODUCES ZeroDB's substring semantics
 * deliberately — the same technique #1546's own security test uses — so the
 * assertion is about the model's re-comparison rather than about a mock
 * happening to be strict. They do NOT re-measure live ZeroDB behaviour; that
 * is the repo's own documented #979 finding, which #1546's shipped fix already
 * relies on. The defect under test is the missing re-comparison, which is
 * unambiguous from source either way.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const SPVInvestor = require('../../models/SPVInvestor');

/** A real token, the shape generateInviteToken() produces: 64 hex chars. */
const REAL_TOKEN = 'a3f9c1'.padEnd(64, '0');

const investorRow = () => ({
  spvId: 'SPV_X',
  email: 'lp@example.com',
  investorName: 'LP One',
  status: 'invited',
  inviteToken: REAL_TOKEN,
  inviteTokenExpiry: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
});

/**
 * Install a store with ZeroDB's documented substring semantics (#979).
 *
 * Intercepted at the TRANSPORT (`zerodbService.queryTable`), not at
 * `SPVInvestor.findOne`. That matters and was found the hard way: this model's
 * `findByInviteToken` calls `baseModel.findOne`, the closed-over base method,
 * so a `jest.spyOn(SPVInvestor, 'findOne')` is never consulted. With that
 * spy the prefix cases below passed BEFORE the fix — against a lookup that
 * returned undefined for everything — i.e. they proved nothing. The
 * "exact token still works" case is what exposed it.
 *
 * Stubbing the transport also means the real `ZeroDBModel.findOne` runs,
 * including its paging and unwrap, so the assertions are about the model's
 * re-comparison rather than about a convenient stub.
 *
 * Deliberately NOT strict equality: a strict store would make every assertion
 * pass whether or not the model re-compares, which is the vacuity this file
 * exists to avoid.
 */
const installSubstringStore = (row = investorRow()) => {
  zerodbService.queryTable = jest.fn(async (table, opts = {}) => {
    const filter = opts.filter || {};
    const wrapped = { row_id: 'spv-investor-2099', row_data: { ...row } };

    const matches = Object.entries(filter).every(([key, value]) => {
      const stored = row[key];
      if (stored === undefined || stored === null) return false;
      // ZeroDB's documented substring semantics for string fields (#979).
      if (typeof stored === 'string' && typeof value === 'string') {
        return stored.includes(value);
      }
      return stored === value;
    });

    return { data: matches ? [wrapped] : [], total: matches ? 1 : 0 };
  });
  return row;
};

beforeEach(() => {
  jest.resetAllMocks();
});

describe('#2099 a token prefix must not match a real SPV invite', () => {
  it('ANTI-VACUITY: the store really does substring-match, as ZeroDB does', async () => {
    // If a later edit made this store strict, every case below would pass
    // whether or not the model re-compares — proving nothing. So the premise
    // is asserted against the store directly, bypassing the model.
    const row = installSubstringStore();

    // The BASE lookup, bypassing findByInviteToken's re-comparison, so this
    // measures the store rather than the fix.
    const raw = await SPVInvestor.findOne({ inviteToken: 'a3f9c1' });

    expect(raw).not.toBeNull();
    expect(raw.inviteToken).toBe(row.inviteToken);
  });

  it('refuses a 6-character prefix of a real 64-character token', async () => {
    // THE DEFECT, as reported: a 6-hex-character guess returned the row for a
    // real 64-character token, disclosing the SPV behind it.
    installSubstringStore();

    const found = await SPVInvestor.findByInviteToken('a3f9c1');

    expect(found).toBeNull();
  });

  it('refuses a single-character prefix', async () => {
    // The cheapest possible probe. With substring matching, one hex character
    // has a high chance of appearing in some real token, which is what made
    // this an enumeration oracle rather than a lucky guess.
    installSubstringStore();

    await expect(SPVInvestor.findByInviteToken('a')).resolves.toBeNull();
  });

  it('refuses a substring taken from the MIDDLE of a real token', async () => {
    // Not only prefixes: ZeroDB's match is a substring match, so an interior
    // fragment matches too. A fix that compared only the leading characters
    // would pass the prefix cases and fail here.
    const row = installSubstringStore();
    const middle = String(row.inviteToken).slice(10, 20);

    await expect(SPVInvestor.findByInviteToken(middle)).resolves.toBeNull();
  });

  it('refuses the empty string, which substring-matches EVERY token', async () => {
    // `''.includes` is true for every string, so an empty token would match
    // the first row in the table — the worst case, and the one a caller gets
    // by requesting /spv/join/ with nothing after it.
    installSubstringStore();

    await expect(SPVInvestor.findByInviteToken('')).resolves.toBeNull();
  });

  it('still returns the row for the EXACT token', async () => {
    // Proves the refusals above are the re-comparison working, not the fixture
    // breaking invites outright — #1546's own suite pairs its prefix case with
    // exactly this check, for the same reason.
    const row = installSubstringStore();

    const found = await SPVInvestor.findByInviteToken(row.inviteToken);

    expect(found).not.toBeNull();
    expect(found.email).toBe('lp@example.com');
    expect(found.spvId).toBe('SPV_X');
  });

  it('refuses a SUPERSTRING of a real token', async () => {
    // The other direction: a value the real token is a substring OF. The
    // store returns null for it, so this is mostly a contract check — but a
    // re-comparison implemented as `a.includes(b) || b.includes(a)` would
    // accept it, and that is a plausible wrong fix.
    const row = installSubstringStore();

    await expect(
      SPVInvestor.findByInviteToken(`${row.inviteToken}extra`)
    ).resolves.toBeNull();
  });

  it('refuses a non-string token without throwing', async () => {
    // A path param is always a string, but findByInviteToken is a model method
    // and nothing stops another caller passing an object. An object in the
    // filter is the Mongo-operator injection shape #999/#1001 closed on the
    // write side, so refusing is the right answer rather than coercing.
    installSubstringStore();

    await expect(SPVInvestor.findByInviteToken(null)).resolves.toBeNull();
    await expect(SPVInvestor.findByInviteToken(undefined)).resolves.toBeNull();
    await expect(SPVInvestor.findByInviteToken({ $ne: null })).resolves.toBeNull();
  });

  it('does not disclose a row whose stored token is absent', async () => {
    // A row with no inviteToken must not be matchable at all. Before the fix
    // `String(undefined ?? '')` reasoning is what makes this safe; asserted so
    // a later edit cannot make `''` compare equal to a missing value.
    const row = investorRow();
    delete row.inviteToken;
    installSubstringStore(row);

    await expect(SPVInvestor.findByInviteToken('')).resolves.toBeNull();
    await expect(SPVInvestor.findByInviteToken('anything')).resolves.toBeNull();
  });
});

describe('#2099 the fix is in the model, not only in these tests', () => {
  it('findByInviteToken re-compares the token exactly', () => {
    // A source-level backstop for the shape, mirroring #1546's. Comment lines
    // are stripped: the docblock quotes the defect to explain it, and a
    // scanner that reads its own explanation as the bug makes the fix
    // undocumentable.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../models/SPVInvestor.js'), 'utf8'
    );
    const code = src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');

    // The bare, unguarded lookup must be gone.
    expect(code).not.toMatch(
      /async findByInviteToken\(token\)\s*\{\s*return baseModel\.findOne/
    );
    // And an exact (!==) comparison of the STORED value against the argument
    // must be present. Matched loosely on both operands rather than on an
    // exact spelling: the nullish-coalescing guards are part of the fix, so a
    // regex pinned to `String(token)` would fail on the correct code —
    // which is what happened writing this.
    expect(code).toMatch(/String\(found\.inviteToken[^)]*\)\s*!==\s*String\(token/);
  });

  it('the hash-based token lookups elsewhere are safe for a DIFFERENT reason', () => {
    // Recorded so this is not re-swept as a missed site. `companyClaimService`
    // (`claimTokenHash`) and `partnerApiService` (`keyHash`) also look a row up
    // by a token-ish field with no re-comparison, and both are structurally
    // safe: the searched value is a server-computed SHA-256 of a token the
    // service has already length-validated
    // (CLAIM_TOKEN_PATTERN = /^[0-9a-f]{64}$/), so a caller cannot submit a
    // PARTIAL hash. Matching a substring would require a token whose digest is
    // a substring of another's. partnerApiService additionally compares
    // `secretHash` exactly, a second factor.
    //
    // Asserted rather than written in prose so the premise is checked: if the
    // length pattern is ever loosened, this fails and the conclusion gets
    // revisited.
    const fs = require('fs');
    const path = require('path');
    const claim = fs.readFileSync(
      path.join(__dirname, '../../services/companyClaimService.js'), 'utf8'
    );

    expect(claim).toContain('/^[0-9a-f]{64}$/');
    expect(claim).toMatch(/isWellFormedClaimToken\(token\)/);
    expect(claim).toMatch(/createHash\('sha256'\)/);
  });
});
