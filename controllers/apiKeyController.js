/**
 * API Key Controller
 * Issue #610: Self-service API keys for integrations (MCP, automation, etc.)
 *
 * Keys are stored as SHA-256 hashes. Plaintext is shown once at creation.
 * Keys authenticate via the standard Bearer token flow in authMiddleware.
 */

const crypto = require('crypto');
const zerodbService = require('../services/zerodbService');
// Issue #1326: own module, because this suite (and 107 others) mock
// zerodbService with a hand-written factory — see services/zerodbRowUnwrap.js.
const rowUnwrap = require('../services/zerodbRowUnwrap');
// Issue #1148: the platform-role predicate, imported rather than redefined.
// See the long note on revokeApiKey below for why `admin` must NOT be in this
// tier, and for how this file's own local copy of the set escaped #1007's
// structural guard by listing the two members in the opposite order.
const { isPlatformRole } = require('../middleware/companyScope');

const TABLE = 'api_keys';
const KEY_PREFIX = 'ocs_';
const MAX_KEYS_PER_USER = 10;

/**
 * Issue #1326: unwrap rows, PRESERVING #1082's queryFailed marker.
 *
 * This copy of the unwrap-and-map idiom cannot simply delegate to
 * the shared rowUnwrap.unwrapRows, because it also synthesises an `id` field the API
 * response shape depends on. So it keeps its own map and re-marks afterwards.
 *
 * The marker matters here more than almost anywhere else: `api_keys` is the
 * table whose ambiguous row count motivated #1082 in the first place, and
 * createApiKey's quota check reads `existing.length >= MAX_KEYS_PER_USER`. A
 * 404 used to produce a bare `[]`, so that comparison evaluated false and the
 * quota silently did not apply — a false clean result on exactly the question
 * #1082 exists to protect.
 */
function unwrap(result) {
  if (!result) return [];
  const raw = result.data || result.rows || result || [];
  if (!Array.isArray(raw)) return [];
  const flat = raw.map((item) => {
    if (item.row_data) return { ...item.row_data, id: item.row_id || item.row_data.id, row_id: item.row_id };
    return item;
  });
  // `.map` returns a new array, so the non-enumerable marker does not carry.
  // Re-attach it, checking both placements (bare array and wrapper).
  const failed = result.queryFailed || raw.queryFailed;
  if (!failed) return flat;
  return rowUnwrap.markRowsFailed(
    flat, result.error || raw.error || rowUnwrap.TABLE_NOT_FOUND, TABLE
  );
}

function hashKey(plaintext) {
  return crypto.createHash('sha256').update(plaintext).digest('hex');
}

function generateKey() {
  return KEY_PREFIX + crypto.randomBytes(32).toString('hex');
}

function sanitize(key) {
  const { keyHash, ...safe } = key;
  return safe;
}

/**
 * POST /api/v1/api-keys
 * Generate a new API key. Returns the plaintext key once — never again.
 */
exports.createApiKey = async (req, res) => {
  try {
    const userId = req.user.userId;
    const companyId = req.user.companyId;
    const name = (req.body.name || 'Default').slice(0, 64);

    // Enforce per-user limit
    const existing = unwrap(await zerodbService.queryTable(TABLE, { filter: { userId } }));

    // Issue #1326: a FAILED read must not be mistaken for "this user has no
    // keys yet". Without this the quota comparison below evaluates false on a
    // 404 and the limit silently does not apply. assertRealQuery throws with
    // the "do not conclude nothing-to-migrate" message, which is exactly the
    // right framing for a count whose conclusion is being acted on.
    rowUnwrap.assertRealRows(existing, TABLE);

    if (existing.length >= MAX_KEYS_PER_USER) {
      return res.status(400).json({ message: `Maximum ${MAX_KEYS_PER_USER} API keys per user. Revoke one first.` });
    }

    const plaintext = generateKey();
    const keyHash = hashKey(plaintext);
    const keyId = `apikey_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    const record = {
      keyId,
      userId,
      companyId: companyId || null,
      name,
      keyHash,
      lastUsedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    await zerodbService.insertRow(TABLE, record);

    // Return plaintext once — never stored
    return res.status(201).json({
      ...sanitize(record),
      key: plaintext,
      message: 'Save this key — it will not be shown again.',
    });
  } catch (err) {
    console.error('createApiKey error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * GET /api/v1/api-keys
 * List all API keys for the current user (no plaintext or hash).
 */
exports.listApiKeys = async (req, res) => {
  try {
    const { userId, companyId, role } = req.user;
    const isAdmin = ['admin', 'super_admin', 'founder'].includes(role);

    // Always include user's own keys
    const userResult = await zerodbService.queryTable(TABLE, { filter: { userId } });
    const userKeys = unwrap(userResult);

    // Admins also see all keys for their company
    let allKeys = userKeys;
    if (isAdmin && companyId) {
      const companyResult = await zerodbService.queryTable(TABLE, { filter: { companyId } });
      const companyKeys = unwrap(companyResult);
      // Merge and deduplicate by keyId
      const seen = new Set(userKeys.map(k => k.keyId));
      for (const k of companyKeys) {
        if (!seen.has(k.keyId)) {
          allKeys.push(k);
          seen.add(k.keyId);
        }
      }
    }

    return res.status(200).json(allKeys.map(sanitize));
  } catch (err) {
    console.error('listApiKeys error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * DELETE /api/v1/api-keys/:keyId
 * Revoke (delete) an API key.
 *
 * Issue #958: three bugs lived here, and the old doc comment ("Only the owning
 * user can revoke") asserted a rule the code did not enforce — the same
 * comment-disagrees-with-conditional trap that made #984 expensive, since
 * confident prose stops the next reader from checking.
 *
 * 1. The guard was role-only:
 *
 *        if (key.userId !== userId && req.user.role !== 'admin' && ... 'super_admin')
 *
 *    Any `admin` short-circuited it with NO company comparison, so an admin at
 *    company A could revoke company B's key by keyId and break that tenant's
 *    integrations / MCP access. That is a cross-tenant destructive write, not a
 *    read leak, and not quickly reversible by the affected company.
 *
 * 2. The authorization decision could be made against the WRONG tenant's row.
 *    ZeroDB substring-matches string fields on JSON columns, and queryTable has
 *    no exact-match post-filter (unlike updateRows/deleteRows, which both
 *    defend against this at zerodbService.js:398 and :498). So a keyId that is
 *    a PREFIX of another company's keyId also matched, and `rows[0]` was
 *    whichever row ZeroDB happened to order first — meaning ownership was
 *    checked against a row the caller never named. Now resolved by exact match.
 *
 * 3. `const rowId = key.row_id || key.id` was computed and never used; the
 *    delete still filtered on `{ keyId }`. Harmless today only because
 *    deleteRows post-filters for exact equality — i.e. correctness depended on
 *    a defence two layers away rather than on this code. Now deletes by the
 *    resolved row_id, which is the row actually authorized.
 *
 * On which roles get cross-company reach: `isCompanyScopeSatisfied` is NOT used
 * here, deliberately. Its ADMIN_ROLES exemption covers {admin, superadmin,
 * super_admin}, which would let a plain `admin` through — exactly the reported
 * attack. In THIS product `admin` is a per-company role, not a platform one:
 * listApiKeys above derives `companyId` from req.user and confines an admin's
 * company-wide view to it. So `admin` is confined to its own company here and
 * only `super_admin` may revoke across companies.
 *
 * The shared helper is the right tool for row-ownership checks, but its admin
 * exemption is a different question from "is this role platform-wide", and
 * conflating the two would reintroduce the bug while looking like a fix.
 *
 * Issue #1148 (follow-up to #1519): a local
 * `new Set(['super_admin', 'superadmin'])` used to stand here. The note above
 * is still entirely correct about WHY `admin` must not be in this tier — what
 * changed is only that the SET is now imported, so a future correction to the
 * platform tier reaches this site for free instead of having to be found again.
 *
 * This copy escaped #1007's structural guard TWICE over: two elements rather
 * than the three that guard greps for, AND in the opposite order. Even a grep
 * updated to the two-element form today would miss it unless someone thought
 * to try both orderings — which is exactly why the replacement ratchet in
 * tests/security/platformRoleSetSemanticRatchet.test.js matches the set's
 * MEMBERS rather than any source form.
 */
exports.revokeApiKey = async (req, res) => {
  try {
    const userId = req.user.userId;
    const { keyId } = req.params;

    const result = await zerodbService.queryTable(TABLE, { filter: { keyId } });
    // Exact match: see note 2 above. Without this, a prefix collision decides
    // authorization against another tenant's row.
    const key = unwrap(result).find((row) => String(row.keyId) === String(keyId));

    if (!key) {
      return res.status(404).json({ message: 'API key not found' });
    }

    // The key's own user may always revoke it. A platform operator
    // (super_admin) may revoke any key. Everyone else — including a plain
    // `admin`, which is the reported attack — must be in the key's company.
    const isOwnKey = String(key.userId) === String(userId);
    // isPlatformRole owns the case normalisation that was hand-rolled here
    // (#1175), so there is one definition of it rather than a fourth variant.
    const isPlatformOperator = isPlatformRole(req.user.role);
    const callerCompanyId = req.user.companyId;
    const sameCompany = Boolean(callerCompanyId)
      && String(key.companyId) === String(callerCompanyId);

    if (!isOwnKey && !isPlatformOperator && !sameCompany) {
      return res.status(403).json({ message: 'Forbidden' });
    }

    const rowId = key.row_id || key.id;
    // Delete the row that was actually authorized, not a keyId filter that
    // could match more than one row (see note 3 above).
    await zerodbService.deleteRows(TABLE, { filter: { row_id: rowId } });

    return res.status(200).json({ message: 'API key revoked' });
  } catch (err) {
    console.error('revokeApiKey error:', err.message);
    return res.status(500).json({ message: 'Server error' });
  }
};

/**
 * Lookup a user record by API key plaintext.
 * Called from authMiddleware when JWT decode fails.
 * Returns { userId, email, role, companyId } or null.
 */
exports.resolveApiKey = async (plaintext) => {
  try {
    const keyHash = hashKey(plaintext);
    const result = await zerodbService.queryTable(TABLE, { filter: { keyHash } });
    const rows = unwrap(result);
    if (rows.length === 0) return null;

    const keyRecord = rows[0];

    // Update lastUsedAt async — don't block the request
    zerodbService.updateRows(TABLE, {
      filter: { keyId: keyRecord.keyId },
      update: { lastUsedAt: new Date().toISOString() },
    }).catch(() => {});

    // Load the user record
    const userResult = await zerodbService.queryTable('users', { filter: { userId: keyRecord.userId } });
    const userRows = unwrap(userResult);
    if (userRows.length === 0) return null;

    const user = userRows[0];
    return {
      userId: user.userId || user._id,
      email: user.email,
      role: user.role || 'employee',
      companyId: user.companyId || keyRecord.companyId || null,
      apiKeyId: keyRecord.keyId,
      apiKeyName: keyRecord.name,
    };
  } catch (err) {
    console.error('resolveApiKey error:', err.message);
    return null;
  }
};
