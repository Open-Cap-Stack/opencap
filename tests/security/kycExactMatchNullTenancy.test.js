/**
 * Issue #984, final remaining controller: controllers/kycController.js.
 *
 * PR #1029 fixed 5 of the 6 controllers this issue named by delegating to the
 * shared isCompanyScopeSatisfied. kycController.js never appeared in that PR's
 * changed-file list, and its `exactMatch()` helper still carries the exact
 * conditional #984 flagged:
 *
 *     if (row?.[k] === undefined || row?.[k] === null) return true;
 *
 * THE EXPLOIT SHAPE, WHICH IS NARROWER THAN THE OTHER FIVE BUT REAL
 *
 * Both call sites scope their query correctly — listPendingVerifications
 * (companyId from resolveTargetCompanyId, refusing when falsy) and getAuditLog
 * — and then pass the results through exactMatch, which KEEPS any row whose
 * companyId is null. So a KYCVerification or KYCAuditLog row with absent
 * tenancy is returned to EVERY company rather than withheld from all of them.
 *
 * That is #970's "null matches everything" bug surviving inside a helper
 * written to fix the SUBSTRING half of the same problem (#875). The helper is
 * right about substrings and wrong about absence.
 *
 * The data matters: KYCVerification carries identity-document review state and
 * KYCAuditLog carries who reviewed whose identity documents and when. An
 * unattributable row in either is not a harmless orphan.
 *
 * ON THE "TEST ARTIFACTS ONLY" DEFENCE IN THE EXISTING COMMENT
 *
 * The code comment claims the keep-on-absent behaviour is safe because such
 * rows are test artifacts in production. A QA comment on #984 rightly flagged
 * that as unbacked — #970's equivalent claim was backed by an actual
 * production row audit (710 rows sampled, 44/48 resolved via aliases), and no
 * such audit exists for the KYC tables. This fix does not attempt to settle
 * that question: it denies, so the answer stops mattering. Establishing that
 * denying costs nothing is the weaker move compared with denying.
 *
 * WHY THE FIX IS LOCAL AND NOT A CALL TO isCompanyScopeSatisfied
 *
 * The other five sites were single-record ownership gates, so delegating the
 * DECISION to the shared helper was exactly right. exactMatch is a generic
 * list post-filter over arbitrary filter keys — investorId as well as
 * companyId — so it has no single resource to hand the helper and no company
 * to compare against for non-tenancy keys. The rule it needs is narrower:
 * an absent value never satisfies an explicitly requested filter value.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/KYCVerification');
jest.mock('../../models/KYCAuditLog');

const KYCVerification = require('../../models/KYCVerification');
const KYCAuditLog = require('../../models/KYCAuditLog');
const controller = require('../../controllers/kycController');

const OWN = 'ainative-studio';
/** A real neighbouring tenant id that OWN is a substring of — the #875 shape. */
const NEIGHBOUR = 'ainative-studio-team';
const OTHER = 'spacetime-industries';

const admin = { userId: 'u1', _id: 'u1', role: 'admin', companyId: OWN };
const platform = { userId: 'u2', _id: 'u2', role: 'super_admin', companyId: OWN };

const verification = (id, companyId, extra = {}) => ({
  verificationId: id,
  investorId: `inv-${id}`,
  companyId,
  status: 'submitted',
  documents: [{ type: 'passport', url: 'https://x/doc.pdf' }],
  ...extra,
});

const auditEntry = (id, companyId, extra = {}) => ({
  logId: id,
  investorId: `inv-${id}`,
  companyId,
  action: 'reviewed',
  reviewerId: 'reviewer-1',
  ...extra,
});

function build(user, { query = {}, params = {}, body = {} } = {}) {
  const req = { user, query, params, body };
  const res = {
    statusCode: null,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  return { req, res };
}

const returned = (res) => (res.payload && res.payload.data) || [];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#984 a KYC verification with no companyId is withheld, not shared', () => {
  it('does not return an untenanted verification to a scoped caller', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-ORPHAN', null),
      verification('V-UNDEF', undefined),
    ]);

    const { req, res } = build(admin, {});

    await controller.listPendingVerifications(req, res);

    const ids = returned(res).map((v) => v.verificationId);
    expect(ids).toContain('V-OWN');
    // The bug: keep-on-absent returned these to EVERY company. Withholding
    // from all is the correct direction for a row whose tenancy cannot be
    // established (#970).
    expect(ids).not.toContain('V-ORPHAN');
    expect(ids).not.toContain('V-UNDEF');
  });

  it('still returns the caller\'s own verifications', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([verification('V-OWN', OWN)]);

    const { req, res } = build(admin, {});

    await controller.listPendingVerifications(req, res);

    expect(res.statusCode).toBe(200);
    expect(returned(res)).toHaveLength(1);
  });

  it('still refuses a neighbouring tenant whose id OWN is a substring of (#875)', async () => {
    // The substring half of this helper's job must survive the fix: 'ainative-studio'
    // is a prefix of 'ainative-studio-team', and ZeroDB's find() substring-matches.
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-NEIGHBOUR', NEIGHBOUR),
    ]);

    const { req, res } = build(admin, {});

    await controller.listPendingVerifications(req, res);

    const ids = returned(res).map((v) => v.verificationId);
    expect(ids).toEqual(['V-OWN']);
  });

  it('still refuses an unrelated tenant', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-OTHER', OTHER),
    ]);

    const { req, res } = build(admin, {});

    await controller.listPendingVerifications(req, res);

    expect(returned(res).map((v) => v.verificationId)).toEqual(['V-OWN']);
  });

  it('still returns nothing for a caller with no company scope', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([verification('V-OWN', OWN)]);

    const { req, res } = build({ ...admin, companyId: null }, {});

    await controller.listPendingVerifications(req, res);

    expect(returned(res)).toEqual([]);
  });

  it('still filters by status after the tenancy filter', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-SUBMITTED', OWN, { status: 'submitted' }),
      verification('V-APPROVED', OWN, { status: 'approved' }),
    ]);

    const { req, res } = build(admin, {});

    await controller.listPendingVerifications(req, res);

    expect(returned(res).map((v) => v.verificationId)).toEqual(['V-SUBMITTED']);
  });
});

describe('#984 the audit log applies the same rule', () => {
  it('does not return an untenanted audit entry to a scoped caller', async () => {
    KYCAuditLog.find = jest.fn().mockResolvedValue([
      auditEntry('L-OWN', OWN),
      auditEntry('L-ORPHAN', null),
    ]);

    const { req, res } = build(admin, { query: { companyId: OWN } });

    await controller.getAuditLog(req, res);

    const ids = returned(res).map((l) => l.logId);
    expect(ids).toContain('L-OWN');
    // An audit entry records WHO reviewed WHOSE identity documents. An
    // unattributable one must not be readable by whoever asks first.
    expect(ids).not.toContain('L-ORPHAN');
  });

  it('still refuses a neighbouring tenant on the audit log', async () => {
    KYCAuditLog.find = jest.fn().mockResolvedValue([
      auditEntry('L-OWN', OWN),
      auditEntry('L-NEIGHBOUR', NEIGHBOUR),
    ]);

    const { req, res } = build(admin, { query: { companyId: OWN } });

    await controller.getAuditLog(req, res);

    expect(returned(res).map((l) => l.logId)).toEqual(['L-OWN']);
  });
});

describe('#984 the rule applies to every filter key, not only companyId', () => {
  it('a row missing investorId does not satisfy an investorId filter', async () => {
    // exactMatch is generic over filter keys. The same "absent satisfies
    // nothing" rule has to hold for investorId, or an audit entry with no
    // investor is returned for a query about a specific investor — attributing
    // an unrelated review action to them.
    KYCAuditLog.find = jest.fn().mockResolvedValue([
      auditEntry('L-MATCH', OWN, { investorId: 'inv-42' }),
      auditEntry('L-NOINV', OWN, { investorId: null }),
    ]);

    const { req, res } = build(admin, { query: { companyId: OWN, investorId: 'inv-42' } });

    await controller.getAuditLog(req, res);

    const ids = returned(res).map((l) => l.logId);
    expect(ids).toContain('L-MATCH');
    expect(ids).not.toContain('L-NOINV');
  });
});

describe('#984 a platform role is not locked out of unattributable rows', () => {
  it('super_admin can still see an untenanted verification', async () => {
    // #970's own escape hatch: denying on indeterminable tenancy must not make
    // a corrupt row permanently invisible to everyone, or it becomes
    // unrecoverable. The platform tier is how such a row gets diagnosed.
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-ORPHAN', null),
    ]);

    const { req, res } = build(platform, {});

    await controller.listPendingVerifications(req, res);

    const ids = returned(res).map((v) => v.verificationId);
    expect(ids).toContain('V-ORPHAN');
  });
});

describe('#984 the stale "safe to keep" claim is gone from the source', () => {
  it('exactMatch no longer returns true for an absent value', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/kycController.js'),
      'utf8'
    );
    const code = src
      .split('\n')
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join('\n');
    // The literal conditional #984 named. A comment that claims a fix landed is
    // worse than no comment — it suppresses the next reader's suspicion — which
    // is exactly how this file survived PR #1029's sweep.
    expect(code).not.toMatch(/row\?\.\[k\]\s*===\s*undefined\s*\|\|\s*row\?\.\[k\]\s*===\s*null\)\s*return true/);
  });
});

describe('#984 the platform recovery path does not become a targeting bypass', () => {
  it('a platform caller naming a company gets only that company', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-OTHER', OTHER),
    ]);

    const { req, res } = build(platform, { query: { companyId: OTHER } });

    await controller.listPendingVerifications(req, res);

    expect(returned(res).map((v) => v.verificationId)).toEqual(['V-OTHER']);
  });

  it.each(['company_id', 'ownerCompany', 'ownerCompanyId', 'parentCompanyId', 'ParentCompanyID'])(
    'a platform caller naming a company via %s is still targeted, not unfiltered',
    async (alias) => {
      // The branch that restores #970's recovery path triggers when a platform
      // caller names NO company. Deciding that on the literal `companyId` alone
      // would mean an operator naming an alias silently got the unfiltered
      // cross-company list instead of the one company they asked for — a
      // broader read than requested, so it would not surface as a refusal.
      KYCVerification.find = jest.fn().mockResolvedValue([
        verification('V-OWN', OWN),
        verification('V-OTHER', OTHER),
      ]);

      const { req, res } = build(platform, { query: { [alias]: OTHER } });

      await controller.listPendingVerifications(req, res);

      const ids = returned(res).map((v) => v.verificationId);
      expect(ids).not.toContain('V-OWN');
    }
  );

  it('a company-scoped caller gains nothing from the alias path', async () => {
    KYCVerification.find = jest.fn().mockResolvedValue([
      verification('V-OWN', OWN),
      verification('V-OTHER', OTHER),
    ]);

    const { req, res } = build(admin, { query: { ownerCompanyId: OTHER } });

    await controller.listPendingVerifications(req, res);

    expect(returned(res).map((v) => v.verificationId)).toEqual(['V-OWN']);
  });
});
