'use strict';

/**
 * Issues #999 / #1001 — read/write resolver alias symmetry.
 *
 * middleware/companyScope.js holds two resolvers for one concept, "which
 * company does this belong to":
 *
 *   resourceCompanyId(row)       READ side  — knows 6 alias spellings (#970)
 *   resolveTargetCompanyId(req)  WRITE side — knew only `companyId`
 *
 * #970 taught the read side an alias list because production rows genuinely
 * carry tenancy under different names (data_rooms -> ownerCompany, 36 rows,
 * 19 of them a real customer's; spvs -> ParentCompanyID). That lesson was
 * never applied to the write side, so the two halves disagreed on 5 of 6
 * spellings, and a platform admin naming a target company under its own
 * endpoint's field name was silently pinned to their OWN company instead.
 *
 * The failure direction is CORRECTNESS, not a leak: the write side cannot
 * FIND an alias, so it refuses/misattributes a legitimate admin request. That
 * is exactly what made it a loaded gun — applying resolveTargetCompanyId to
 * SPV.createSPV during #988/#996 broke admin SPV creation, because that
 * payload names the company `ParentCompanyID`.
 *
 * These tests pin BOTH halves of the contract:
 *   1. symmetry  — every alias the read side reads, the write side resolves
 *   2. the gate  — the alias widening lives STRICTLY inside the platform-role
 *                  branch, so it can never become a new override path for a
 *                  non-platform caller. This is #1001's caveat 1, and it is
 *                  the half that would turn a correctness fix into a CVE.
 *   3. precedence — explicit and asserted, not left to object key order
 *                  (#1001's caveat 2).
 */

const {
  resolveTargetCompanyId,
  resourceCompanyId,
  COMPANY_ID_ALIASES,
} = require('../../middleware/companyScope');

const TARGET_CO = 'target-company-999';
const CALLER_CO = 'caller-company-999';

const mkReq = (role, body = {}, query = {}) => ({
  user: { role, userId: 'u-1', companyId: CALLER_CO },
  body,
  query,
});

describe('#999/#1001 — resolveTargetCompanyId knows every alias resourceCompanyId reads', () => {
  it('the alias list is shared, not duplicated — one definition for both halves', () => {
    // If a future alias is added to only one side, the two halves disagree
    // again. Single-sourcing the list is #984's lesson applied to the resolver
    // pair, so assert the export exists and is non-trivial rather than
    // re-listing the spellings here (a second list would BE the bug).
    expect(Array.isArray(COMPANY_ID_ALIASES)).toBe(true);
    expect(COMPANY_ID_ALIASES.length).toBeGreaterThanOrEqual(6);
    expect(COMPANY_ID_ALIASES).toContain('companyId');
    expect(COMPANY_ID_ALIASES).toContain('ParentCompanyID');
    expect(COMPANY_ID_ALIASES).toContain('ownerCompany');
  });

  describe('symmetry: a platform caller naming the target under ANY alias', () => {
    // Driven off COMPANY_ID_ALIASES itself, so adding an alias automatically
    // adds a symmetry case on both sides. A hand-written list would go stale.
    COMPANY_ID_ALIASES.forEach((alias) => {
      it(`resolves a super_admin's \`${alias}\` in the BODY, matching the read side`, () => {
        const req = mkReq('super_admin', { [alias]: TARGET_CO });

        // The read side already recognises this spelling …
        expect(resourceCompanyId({ [alias]: TARGET_CO })).toBe(TARGET_CO);
        // … and the write side must now agree. Before the fix, 5 of these 6
        // returned CALLER_CO (the admin's own company) instead.
        expect(resolveTargetCompanyId(req)).toBe(TARGET_CO);
      });

      it(`resolves a super_admin's \`${alias}\` in the QUERY`, () => {
        const req = mkReq('super_admin', {}, { [alias]: TARGET_CO });

        expect(resolveTargetCompanyId(req)).toBe(TARGET_CO);
      });
    });
  });

  describe('the role gate: the alias widening must NOT become an override path', () => {
    // #1001 caveat 1. Widening what an admin override can be read from also
    // widens the attack surface if any non-platform path reaches it. Every
    // alias is therefore asserted ignored for a non-platform caller — not just
    // `companyId`, which is the one a reviewer would think to check.
    const NON_PLATFORM = ['admin', 'founder', 'accountant', 'employee', 'investor', 'viewer'];

    NON_PLATFORM.forEach((role) => {
      COMPANY_ID_ALIASES.forEach((alias) => {
        it(`pins a \`${role}\` to their JWT company despite body \`${alias}\``, () => {
          const req = mkReq(role, { [alias]: TARGET_CO });

          expect(resolveTargetCompanyId(req)).toBe(CALLER_CO);
        });

        it(`pins a \`${role}\` to their JWT company despite query \`${alias}\``, () => {
          const req = mkReq(role, {}, { [alias]: TARGET_CO });

          expect(resolveTargetCompanyId(req)).toBe(CALLER_CO);
        });
      });
    });

    it('a scopeless non-platform caller gets null, never an alias from the body', () => {
      // The fail-closed case. A caller with no JWT company who names one under
      // an alias must NOT acquire scope from their own request — that would be
      // a privilege escalation introduced BY the alias fix.
      const req = {
        user: { role: 'employee', userId: 'u-1' },
        body: { ownerCompany: TARGET_CO, ParentCompanyID: TARGET_CO },
        query: { company_id: TARGET_CO },
      };

      expect(resolveTargetCompanyId(req)).toBeNull();
    });

    it('an unauthenticated request gets null', () => {
      expect(resolveTargetCompanyId({ body: { companyId: TARGET_CO }, query: {} })).toBeNull();
    });
  });

  describe('precedence is explicit, not object-key order (#1001 caveat 2)', () => {
    it('prefers the earlier alias in COMPANY_ID_ALIASES when a payload carries two', () => {
      // `companyId` is first in the list, so it wins over `ownerCompany` even
      // when the body spells ownerCompany first. Key insertion order is
      // deliberately the REVERSE of list order here, so a loop over
      // Object.keys(body) would pick the wrong one and fail this test.
      const req = mkReq('super_admin', { ownerCompany: 'loser', companyId: 'winner' });

      expect(resolveTargetCompanyId(req)).toBe('winner');
    });

    it('prefers BODY over QUERY for the same alias', () => {
      const req = mkReq('super_admin', { companyId: 'from-body' }, { companyId: 'from-query' });

      expect(resolveTargetCompanyId(req)).toBe('from-body');
    });

    it('prefers a body alias over a query alias that sorts earlier in the list', () => {
      // Documents the chosen rule: the scan is body-then-query PER alias, in
      // alias order. So `companyId` in the query beats `ownerCompany` in the
      // body, because the alias list is the outer loop. Asserting it either
      // way is the point — the rule must be pinned, not inferred.
      const req = mkReq('super_admin', { ownerCompany: 'body-alias' }, { companyId: 'query-first-alias' });

      expect(resolveTargetCompanyId(req)).toBe('query-first-alias');
    });
  });

  describe('regressions the existing suite already depends on', () => {
    it('still falls back to the caller JWT company when nothing is named', () => {
      expect(resolveTargetCompanyId(mkReq('super_admin'))).toBe(CALLER_CO);
    });

    it('a plain admin still cannot cross companies (#1007/#1008)', () => {
      const req = mkReq('admin', { companyId: TARGET_CO });

      expect(resolveTargetCompanyId(req)).toBe(CALLER_CO);
    });

    it('normalises platform-role casing', () => {
      const req = mkReq('Super_Admin', { companyId: TARGET_CO });

      expect(resolveTargetCompanyId(req)).toBe(TARGET_CO);
    });

    it('ignores an empty-string alias rather than resolving to ""', () => {
      // An empty string is falsy, so the old `||` chain already skipped it —
      // but an alias loop written with `in` or `!== undefined` would return ''
      // and produce a row with blank tenancy, which resourceCompanyId then
      // reads as "no tenancy" and isCompanyScopeSatisfied DENIES to everyone.
      const req = mkReq('super_admin', { companyId: '', ownerCompany: TARGET_CO });

      expect(resolveTargetCompanyId(req)).toBe(TARGET_CO);
    });

    it('ignores a non-string alias value rather than writing an object as tenancy', () => {
      // A nested object/array under a tenancy key is either a mistake or a
      // NoSQL-operator injection attempt ({ $ne: null }). Either way it must
      // never become a row's companyId.
      const req = mkReq('super_admin', { companyId: { $ne: null }, ownerCompany: TARGET_CO });

      expect(resolveTargetCompanyId(req)).toBe(TARGET_CO);
    });

    it('tolerates a missing body and query', () => {
      expect(resolveTargetCompanyId({ user: { role: 'super_admin', companyId: CALLER_CO } }))
        .toBe(CALLER_CO);
    });
  });
});
