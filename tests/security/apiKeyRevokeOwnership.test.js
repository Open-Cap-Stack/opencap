'use strict';

/**
 * Issue #958 — revokeApiKey had no company-ownership check
 *
 * DELETE /api/v1/api-keys/:keyId is gated hasRole(['super_admin','admin']). The
 * handler's only guard was role-based:
 *
 *     if (key.userId !== userId && req.user.role !== 'admin' && ... 'super_admin')
 *
 * so any `admin` short-circuited it with NO company comparison. An admin at
 * company A could revoke company B's key by keyId, breaking that tenant's
 * integrations and MCP access. That is a cross-tenant DESTRUCTIVE WRITE, which
 * is why the assertions below check that deleteRows was not called at all —
 * a 403 returned after the row is already gone would be no fix.
 *
 * Two further bugs were found while fixing it and are pinned here too:
 *
 *   - queryTable has no exact-match post-filter (ZeroDB substring-matches JSON
 *     string fields), so a keyId that is a PREFIX of another company's keyId
 *     also matched and `rows[0]` could be that other tenant's row. Ownership
 *     was then decided against a row the caller never named.
 *   - `rowId` was computed and never used; the delete filtered on `{ keyId }`.
 *
 * The prefix case is the subtle one, so the fixtures below deliberately use
 * keyIds where one is a strict prefix of the other.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  deleteRows: jest.fn(),
  insertRows: jest.fn(),
}));

const zerodbService = require('../../services/zerodbService');
const apiKeyController = require('../../controllers/apiKeyController');

const OWNER_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';

// 'ocs_abc' is a strict PREFIX of 'ocs_abc123' — the substring-match trap.
const VICTIM_KEY = {
  keyId: 'ocs_abc123',
  row_id: 'row-victim',
  userId: 'victim-user',
  companyId: OWNER_CO,
  name: 'VICTIM_INTEGRATION',
};
const ATTACKER_KEY = {
  keyId: 'ocs_abc',
  row_id: 'row-attacker',
  userId: 'attacker-user',
  companyId: OTHER_CO,
  name: 'attacker key',
};

const ADMIN_OTHER_CO = { userId: 'attacker-user', role: 'admin', companyId: OTHER_CO };
const ADMIN_OWNER_CO = { userId: 'other-admin', role: 'admin', companyId: OWNER_CO };
const SUPER_ADMIN = { userId: 'sa', role: 'super_admin', companyId: OTHER_CO };
const VICTIM_USER = { userId: 'victim-user', role: 'employee', companyId: OWNER_CO };

const mkRes = () => {
  const res = { statusCode: null, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = (user, keyId) => {
  const res = mkRes();
  return apiKeyController
    .revokeApiKey({ params: { keyId }, user, body: {}, query: {} }, res)
    .then(() => res);
};

beforeEach(() => {
  // jest.clearAllMocks() clears call HISTORY but NOT implementations, so a
  // mockResolvedValue set in one test would otherwise survive into every later
  // test in this file and silently satisfy assertions that never set a stub.
  // resetAllMocks drops implementations too, which makes a missing stub fail
  // loudly instead of inheriting the previous test's data.
  jest.resetAllMocks();
});

describe('Issue #958 — revokeApiKey company ownership', () => {
  /**
   * NOTE ON THE `admin` CASES BELOW — they encode a decision still open in #1008.
   *
   * Whether plain `admin` is company-scoped or platform-wide is genuinely
   * ambiguous in this codebase: middleware/companyScope.js exempts it from
   * every ownership check (ADMIN_ROLES), while rbacMiddleware.js reserves
   * `platform:manage_tenants` to super_admin alone. These tests assert the
   * CONFINED reading, because that is what rbacMiddleware declares and what
   * listApiKeys in this very controller already does (it scopes an admin's
   * company-wide view to req.user.companyId).
   *
   * If #1008 resolves the other way, the three `admin`-cross-company
   * assertions in this file must flip. They are the ONLY cases here that
   * depend on the answer, and they are marked inline. Flagged so that decision
   * does not have to be rediscovered by reading failing tests later.
   *
   * Everything else (own-key, super_admin, prefix-collision, exact-match,
   * untenanted-key, delete-by-row_id) is independent of #1008 and holds either
   * way.
   */
  describe('cross-company revocation is refused', () => {
    beforeEach(() => {
      zerodbService.queryTable.mockResolvedValue({ data: [{ row_data: VICTIM_KEY, row_id: VICTIM_KEY.row_id }] });
    });

    // #1008-dependent: asserts `admin` is COMPANY-SCOPED.
    it('an admin at another company cannot revoke the key', async () => {
      const res = await call(ADMIN_OTHER_CO, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(403);
      // The decisive assertion: nothing was destroyed. A 403 after the delete
      // already ran would leave the tenant's integration broken anyway.
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('a super_admin keeps platform-operator reach', async () => {
      // Only super_admin is platform-wide here. Note this is deliberately NOT
      // middleware/companyScope.js's ADMIN_ROLES, which also contains plain
      // `admin` — using the shared helper's admin exemption would let the
      // reported attack straight through while looking like a fix. In this
      // product `admin` is a per-company role: listApiKeys confines an admin's
      // company-wide view to req.user.companyId.
      const res = await call(SUPER_ADMIN, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(200);
      expect(zerodbService.deleteRows).toHaveBeenCalled();
    });

    // #1008-dependent (also guards a null-vs-null string comparison).
    it('a scopeless admin cannot revoke via a null-vs-null company match', async () => {
      // Guards against `String(undefined) === String(undefined)` passing as
      // "same company" for a token with no company scope.
      const res = await call({ userId: 'nobody', role: 'admin', companyId: null }, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  describe('legitimate revocation still works', () => {
    beforeEach(() => {
      zerodbService.queryTable.mockResolvedValue({ data: [{ row_data: VICTIM_KEY, row_id: VICTIM_KEY.row_id }] });
    });

    it('the owning user may revoke their own key', async () => {
      const res = await call(VICTIM_USER, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(200);
      expect(zerodbService.deleteRows).toHaveBeenCalled();
    });

    it('an admin of the OWNING company may revoke it', async () => {
      const res = await call(ADMIN_OWNER_CO, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(200);
    });

    it('deletes by resolved row_id, not by a keyId filter', async () => {
      await call(VICTIM_USER, VICTIM_KEY.keyId);

      // Bug 3: rowId used to be computed and discarded, leaving the delete
      // filtering on { keyId } — which relies on deleteRows' own post-filter
      // rather than targeting the row that was actually authorized.
      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'api_keys',
        { filter: { row_id: 'row-victim' } }
      );
    });
  });

  describe('ZeroDB prefix matching cannot redirect the ownership decision', () => {
    it('authorizes against the exact keyId, not a prefix collision', async () => {
      // queryTable substring-matches, so asking for the attacker's own short
      // keyId returns BOTH rows, with the victim's row ordered first. The old
      // `rows[0]` would have evaluated ownership against the victim's key and
      // then deleted it.
      zerodbService.queryTable.mockResolvedValue({
        data: [
          { row_data: VICTIM_KEY, row_id: VICTIM_KEY.row_id },
          { row_data: ATTACKER_KEY, row_id: ATTACKER_KEY.row_id },
        ],
      });

      const res = await call(ADMIN_OTHER_CO, ATTACKER_KEY.keyId);

      // Their own key, so this must succeed...
      expect(res.statusCode).toBe(200);
      // ...and it must delete THEIR row, never the victim's.
      expect(zerodbService.deleteRows).toHaveBeenCalledWith(
        'api_keys',
        { filter: { row_id: 'row-attacker' } }
      );
      const deleted = JSON.stringify(zerodbService.deleteRows.mock.calls);
      expect(deleted).not.toContain('row-victim');
    });

    it('404s when only a prefix-colliding row comes back', async () => {
      // Asking for a keyId that does not exist, where a SHORTER key is a
      // prefix of it, must not resolve to that other row.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_data: ATTACKER_KEY, row_id: ATTACKER_KEY.row_id }],
      });

      const res = await call(ADMIN_OTHER_CO, 'ocs_abc999');

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });

  describe('keys with no companyId', () => {
    // #1008-dependent for the `admin` role specifically; the #970 principle it
    // encodes (an untenanted row is not "owned by nobody") holds either way.
    it('are not revocable by an arbitrary company admin', async () => {
      // #970's lesson: a row with no companyId is not "owned by nobody". An
      // untenanted key must not become revocable by every admin on the
      // platform just because the comparison has nothing to match.
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_data: { keyId: 'ocs_orphan', row_id: 'row-orphan', userId: 'someone' }, row_id: 'row-orphan' }],
      });

      const res = await call(ADMIN_OTHER_CO, 'ocs_orphan');

      expect(res.statusCode).toBe(403);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('are still revocable by their own user', async () => {
      zerodbService.queryTable.mockResolvedValue({
        data: [{ row_data: { keyId: 'ocs_orphan', row_id: 'row-orphan', userId: 'someone' }, row_id: 'row-orphan' }],
      });

      const res = await call({ userId: 'someone', role: 'employee', companyId: OWNER_CO }, 'ocs_orphan');

      expect(res.statusCode).toBe(200);
    });
  });

  describe('unchanged behaviour', () => {
    it('404s a key that does not exist', async () => {
      zerodbService.queryTable.mockResolvedValue({ data: [] });

      const res = await call(SUPER_ADMIN, 'ocs_nope');

      expect(res.statusCode).toBe(404);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });

    it('500s on a datastore error rather than silently succeeding', async () => {
      zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB down'));

      const res = await call(SUPER_ADMIN, VICTIM_KEY.keyId);

      expect(res.statusCode).toBe(500);
      expect(zerodbService.deleteRows).not.toHaveBeenCalled();
    });
  });
});
