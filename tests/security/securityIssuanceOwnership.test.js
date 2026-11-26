/**
 * Issue #876 — security-issuance single-record IDOR, read AND write
 *
 * The route gate (hasRole(['super_admin','admin','founder','manager'])) only
 * established that the caller holds a role. Nothing then checked that the
 * fetched issuance belonged to the caller's company, so any authenticated
 * caller who knew or guessed a valid id received — or could overwrite or
 * delete — another company's record.
 *
 * Reproduced live before fixing, with a real scopeless founder account against
 * a real 'ainative-studio' issuance:
 *
 *   GET /api/v1/security-issuances/00948d75-c3e6-42b8-855d-7ab1d5ac4c8e -> 200
 *   { companyId: 'ainative-studio', securityType: 'preferred_stock',
 *     numberOfShares: 25000, pricePerShare: 1, totalConsideration: 25000,
 *     stakeholderId: 'f321a619-...' }
 *
 * The write paths were confirmed by code read only — #829 added row_id
 * resolution but no ownership check. They are deliberately NOT exercised
 * against production (see the #818 data-loss caution), so they are pinned here
 * instead.
 */

process.env.SKIP_DB_SETUP = 'true';

const zerodbService = require('../../services/zerodbService');

jest.mock('../../services/zerodbService');
jest.mock('../../services/complianceTrackingService', () => ({
  checkCompliance: jest.fn(),
  trackDeadlines: jest.fn()
}));

const controller = require('../../controllers/securityIssuanceController');

const VICTIM_CO = 'ainative-studio';
const ATTACKER_CO = 'some-other-company';
const ROW_ID = '00948d75-c3e6-42b8-855d-7ab1d5ac4c8e';

// The record exactly as production returned it in the live repro.
const victimRecord = {
  status: 'active',
  companyId: VICTIM_CO,
  issuanceId: 'ISS-2026-002',
  issuanceDate: '2026-06-02',
  securityType: 'preferred_stock',
  pricePerShare: 1,
  stakeholderId: 'f321a619-de90-42c3-8457-444e741c323d',
  numberOfShares: 25000,
  complianceStatus: 'pending_review',
  totalConsideration: 25000,
  row_id: ROW_ID
};

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const mkReq = (user, extra = {}) => ({
  body: {}, params: {}, query: {}, user, ...extra
});

describe('Issue #876 — security issuance company ownership', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Both the read path's queryTable and resolveIssuanceRowId's lookups
    // resolve to the victim's record.
    zerodbService.queryTable.mockResolvedValue({ data: [{ row_data: victimRecord, row_id: ROW_ID }] });
    zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
    zerodbService.deleteRows.mockResolvedValue({ deleted_count: 1 });
  });

  describe('GET /security-issuances/:id', () => {
    it('denies a scopeless founder (the live repro)', async () => {
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: null }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.data).toBeUndefined();
    });

    it('denies a founder at another company', async () => {
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(res.body.error).toMatch(/another company/i);
    });

    it.each(['founder', 'manager'])('denies a cross-company "%s"', async (role) => {
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'u1', role, companyId: ATTACKER_CO }, { params: { id: ROW_ID } }),
        res
      );
      expect(res.statusCode).toBe(403);
    });

    it('allows the owning company to read it', async () => {
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.issuanceId).toBe('ISS-2026-002');
    });

        // Issue #1007/#1008: 'admin' removed — the product owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses company boundaries
    // (rbacMiddleware reserves platform:manage_tenants to super_admin).
    it.each(['super_admin'])('allows "%s" platform-wide', async (role) => {
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'a1', role, companyId: ATTACKER_CO }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(200);
      expect(res.body.data.companyId).toBe(VICTIM_CO);
    });

    it('still 404s an unknown id', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [] });
      const res = mkRes();
      await controller.getSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO }, { params: { id: 'nope' } }),
        res
      );
      expect(res.statusCode).toBe(404);
    });
  });

  describe('PUT /security-issuances/:id', () => {
    it('denies a cross-company update and performs NO write', async () => {
      const res = mkRes();
      await controller.updateSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO },
          { params: { id: ROW_ID }, body: { numberOfShares: 1 } }),
        res
      );

      expect(res.statusCode).toBe(403);
      // The real risk here is mutation, not disclosure.
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('denies a scopeless update and performs NO write', async () => {
      const res = mkRes();
      await controller.updateSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: null },
          { params: { id: ROW_ID }, body: { numberOfShares: 1 } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('allows the owning company to update', async () => {
      const res = mkRes();
      await controller.updateSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO },
          { params: { id: ROW_ID }, body: { numberOfShares: 30000 } }),
        res
      );

      expect(res.statusCode).toBe(200);
      expect(zerodbService.updateRows).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ filter: { row_id: ROW_ID } })
      );
    });

    // companyId is the tenant boundary. Letting a caller set it would allow
    // moving a record into their own company and so defeat the check above.
    it('refuses to let a non-admin change companyId', async () => {
      const res = mkRes();
      await controller.updateSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO },
          { params: { id: ROW_ID }, body: { companyId: ATTACKER_CO } }),
        res
      );

      expect(res.statusCode).toBe(400);
      expect(res.body.error).toMatch(/companyId/i);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('still refuses to let anyone change issuanceId', async () => {
      const res = mkRes();
      await controller.updateSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO },
          { params: { id: ROW_ID }, body: { issuanceId: 'ISS-HACK' } }),
        res
      );
      expect(res.statusCode).toBe(400);
    });
  });

  describe('DELETE /security-issuances/:id', () => {
    it('denies a cross-company delete and performs NO write', async () => {
      const res = mkRes();
      await controller.deleteSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('denies a scopeless delete and performs NO write', async () => {
      const res = mkRes();
      await controller.deleteSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: null }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('allows the owning company to delete', async () => {
      const res = mkRes();
      await controller.deleteSecurityIssuanceById(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO }, { params: { id: ROW_ID } }),
        res
      );

      expect(res.statusCode).toBe(200);
      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'security_issuances',
        { filter: { row_id: ROW_ID } }
      );
    });

        // Issue #1007/#1008: 'admin' removed — the product owner decided admin is
    // COMPANY-SCOPED and only super_admin crosses company boundaries
    // (rbacMiddleware reserves platform:manage_tenants to super_admin).
    it.each(['super_admin'])('allows "%s" to delete platform-wide', async (role) => {
      const res = mkRes();
      await controller.deleteSecurityIssuanceById(
        mkReq({ userId: 'a1', role, companyId: ATTACKER_CO }, { params: { id: ROW_ID } }),
        res
      );
      expect(res.statusCode).toBe(200);
    });
  });

  describe('GET /security-issuances (list)', () => {
    it('ignores a companyId query override from a non-admin', async () => {
      const res = mkRes();
      await controller.getAllSecurityIssuances(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO },
          { query: { companyId: VICTIM_CO } }),
        res
      );

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ filter: expect.objectContaining({ companyId: ATTACKER_CO }) })
      );
      // The victim's row came back from the (substring-matching) query and must
      // be post-filtered out.
      expect(res.body.data).toEqual([]);
    });

    it('honours a companyId query param for an admin', async () => {
      const res = mkRes();
      await controller.getAllSecurityIssuances(
        mkReq({ userId: 'a1', role: 'super_admin', companyId: ATTACKER_CO },
          { query: { companyId: VICTIM_CO } }),
        res
      );

      expect(zerodbService.queryTable).toHaveBeenCalledWith(
        'security_issuances',
        expect.objectContaining({ filter: expect.objectContaining({ companyId: VICTIM_CO }) })
      );
      expect(res.body.data).toHaveLength(1);
    });

    // ZeroDB substring-matches string fields and the read path does not
    // post-filter, so a prefix companyId matched the longer tenant's rows.
    it('post-filters a prefix companyId match', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [
          { row_data: { ...victimRecord, companyId: 'ainative-studio' }, row_id: 'r1' },
          { row_data: { ...victimRecord, companyId: 'ainative-studio-team' }, row_id: 'r2' }
        ]
      });

      const res = mkRes();
      await controller.getAllSecurityIssuances(
        mkReq({ userId: 'u1', role: 'founder', companyId: 'ainative-studio' }, {}),
        res
      );

      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].companyId).toBe('ainative-studio');
    });

    it('returns nothing to a scopeless caller', async () => {
      const res = mkRes();
      await controller.getAllSecurityIssuances(
        mkReq({ userId: 'u1', role: 'founder', companyId: null }, {}),
        res
      );

      expect(res.body.data).toEqual([]);
      expect(zerodbService.queryTable).not.toHaveBeenCalled();
    });
  });

  /**
   * Issue #1342: the state-filing writes had NO ownership coverage here.
   *
   * #1342 is filed as test debt — two stale assertions in
   * tests/unit/controllers/securityIssuanceController.test.js whose fixtures
   * predate PR #1307's `assertIssuanceOwnership` on addStateFiling and
   * updateStateFiling (#1204). Fixing it means giving those fixtures a
   * matching companyId so the write is reached again.
   *
   * On its own that is a weak fix: it makes the suite green by SATISFYING the
   * new check, and nothing anywhere then asserts the check still DENIES. This
   * file covered GET/PUT/DELETE/list but stopped short of the two handlers
   * #1307 actually hardened — so a later refactor could delete
   * assertIssuanceOwnership from both and every test in the repo would still
   * pass.
   *
   * These close that gap: same victim record, same attacker, asserting the
   * denial AND that no write was issued.
   */
  describe('state filings — POST/PUT /security-issuances/:id/state-filings (#1204/#1342)', () => {
    const FILING_BODY = { stateCode: 'CA', filingStatus: 'pending' };

    it('refuses addStateFiling against another company and writes nothing', async () => {
      const res = mkRes();
      await controller.addStateFiling(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO },
          { params: { id: ROW_ID }, body: { ...FILING_BODY } }),
        res
      );

      expect(res.statusCode).toBe(403);
      // The write is the consequential half: a state filing is a regulatory
      // record, and #818 is the data-loss precedent for a write landing on the
      // wrong row.
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('refuses updateStateFiling against another company and writes nothing', async () => {
      const res = mkRes();
      await controller.updateStateFiling(
        mkReq({ userId: 'u1', role: 'founder', companyId: ATTACKER_CO },
          { params: { id: ROW_ID, stateCode: 'CA' }, body: { filingStatus: 'filed' } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('refuses a scopeless caller on both state-filing writes', async () => {
      for (const [, handler, params] of [
        ['addStateFiling', controller.addStateFiling, { id: ROW_ID }],
        ['updateStateFiling', controller.updateStateFiling, { id: ROW_ID, stateCode: 'CA' }],
      ]) {
        jest.clearAllMocks();
        zerodbService.queryTable.mockResolvedValue({
          data: [{ row_data: victimRecord, row_id: ROW_ID }]
        });
        zerodbService.updateRows.mockResolvedValue({ modified_count: 1 });
        const res = mkRes();

        // eslint-disable-next-line no-await-in-loop
        await handler(
          mkReq({ userId: 'u1', role: 'founder', companyId: null },
            { params, body: { ...FILING_BODY } }),
          res
        );

        expect(res.statusCode).toBe(403);
        expect(zerodbService.updateRows).not.toHaveBeenCalled();
      }
    });

    it('`admin` is NOT a platform role here, so it cannot cross companies', async () => {
      // ADMIN_ROLES is {super_admin, superadmin} only — `admin` is
      // company-scoped (#1007/#1008). That is precisely why #1342's fixtures
      // failed instead of being waved through: their req.user carries
      // `role: 'admin'`, which does not bypass this check.
      const res = mkRes();
      await controller.addStateFiling(
        mkReq({ userId: 'a1', role: 'admin', companyId: ATTACKER_CO },
          { params: { id: ROW_ID }, body: { ...FILING_BODY } }),
        res
      );

      expect(res.statusCode).toBe(403);
      expect(zerodbService.updateRows).not.toHaveBeenCalled();
    });

    it('allows the owning company, so the guard is not simply refusing everything', async () => {
      const res = mkRes();
      await controller.addStateFiling(
        mkReq({ userId: 'u1', role: 'founder', companyId: VICTIM_CO },
          { params: { id: ROW_ID }, body: { ...FILING_BODY } }),
        res
      );

      expect(zerodbService.updateRows).toHaveBeenCalled();
      expect(res.statusCode).not.toBe(403);
    });
  });
});
