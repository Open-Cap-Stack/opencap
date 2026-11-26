/**
 * Investor Portal Controller
 *
 * Provides endpoints for the investor portal:
 *   - GET  /summary  — aggregate metrics (total raised, SAFE count, investor count, avg valuation cap)
 *   - POST /invite   — invite an investor to view the portal
 *   - GET  /access   — list who has portal access
 *
 * Data is stored in ZeroDB. The invite table (investor_portal_invites) is
 * auto-created on first write using the ensureTables pattern.
 */

const zerodbService = require('../services/zerodbService');
const crypto = require('crypto');

const INVITE_TABLE = 'investor_portal_invites';

// Issue #1007/#1008: this file used to define its own
// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried
// that identical literal, so narrowing the platform tier centrally would NOT
// have reached any of them — the #984 drift pattern, on the role set. Now
// imported, so there is exactly one definition: super_admin only.
const { PLATFORM_ROLES } = require('../middleware/companyScope');
const { unwrapRows } = require('../services/zerodbRowUnwrap');
const ADMIN_ROLES = PLATFORM_ROLES;
const isAdminCaller = (req) => ADMIN_ROLES.has(String(req.user?.role || '').toLowerCase());

/**
 * Resolve the caller's own company (issues #957, #996).
 *
 * `company_id` is a JWT claim alias, not client input, so reading it is safe —
 * but the previous `|| 'default'` fallback was not: 'default' becomes a REAL
 * tenant value that gets written to invite rows and queried against, so
 * unrelated companies pooled into one shared bucket and nothing errored.
 * Returns null when the caller genuinely has no company, which callers must
 * treat as "refuse or return nothing", never as "use a shared default".
 *
 * @param {Object} req - Express request
 * @returns {string|null} The caller's companyId, or null
 */
const callerCompanyId = (req) => req.user?.companyId || req.user?.company_id || null;

let tablesEnsured = false;

/**
 * Ensure the invites table exists in ZeroDB.
 * Uses the same pattern as messageController — try createTable, ignore
 * "already exists" errors, and only attempt once per process lifecycle.
 */
async function ensureTables() {
  if (tablesEnsured) return;
  try {
    await zerodbService.createTable(INVITE_TABLE, {
      id: 'string',
      email: 'string',
      name: 'string',
      invitedBy: 'string',
      invitedByName: 'string',
      companyId: 'string',
      status: 'string',
      accessLevel: 'string',
      invitedAt: 'string',
      acceptedAt: 'string',
    });
  } catch { /* table already exists */ }
  tablesEnsured = true;
}

/**
 * Unwrap ZeroDB query results into a flat array of objects.
 */
/**
 * Issue #1451: delegates to the shared helper so #1082's non-enumerable
 * `queryFailed` marker survives the transformation. The hand-rolled `.map(...)`
 * this replaces built a NEW array, which dropped the marker — so a missing or
 * misnamed table read as "no rows" instead of as a failed query.
 *
 * `preferRowDataId: true` because the original was `row_data.id || row_id` —
 * it PREFERS the application-level id, the opposite of most sites. Pinned by an
 * equivalence test; the default preference would silently change `id` here.
 */
function unwrap(result) {
  return unwrapRows(result, 'investor_portal', { idFields: ['id'], preferRowDataId: true });
}

// ─── GET /summary ────────────────────────────────────────────────────────────

/**
 * Aggregate investor portal metrics:
 *   - totalRaised: sum of investmentAmount across all funded/converted SAFEs
 *   - safeCount: total number of SAFEs (all statuses)
 *   - investorCount: number of unique stakeholders with role=investor
 *   - avgValuationCap: average valuationCap across SAFEs that have one
 */
exports.getSummary = async (req, res) => {
  try {
    // Fetch SAFEs from the securities table (SAFE model stores there)
    // Issue #957: both aggregations below ran with an EMPTY filter, so this
    // endpoint summed capital raised, SAFE count, investor count and average
    // valuation cap across EVERY company on the platform. The route admits the
    // `investor` role — the lowest-privilege authenticated role, obtainable by
    // self-registration — and no id guessing was needed, because the leak was
    // in the aggregation itself rather than in a missing per-record check.
    const companyId = callerCompanyId(req);
    if (!companyId && !isAdminCaller(req)) {
      return res.json({
        success: true,
        data: { totalRaised: 0, safeCount: 0, investorCount: 0, avgValuationCap: 0 },
      });
    }

    // An admin with no company of their own legitimately sees platform-wide
    // totals; everyone else is filtered to their own company.
    const scopeFilter = companyId ? { companyId } : {};

    let safes = [];
    try {
      const safeResult = await zerodbService.queryRows('securities', scopeFilter, { limit: 1000 });
      safes = unwrap(safeResult);
    } catch {
      // Table may not exist yet — return zeros
    }

    // Filter to only SAFE records (they have safeId or safeType)
    // ZeroDB substring-matches string fields, so a company whose id is a
    // prefix of another's could still pull in the neighbour's rows. Pin to
    // exact equality after the query (#897's lesson).
    const safeRecords = safes
      .filter(r => r.safeId || r.safeType)
      .filter(r => !companyId || r.companyId === companyId);

    // totalRaised — sum investmentAmount for funded/converted SAFEs
    const fundedStatuses = new Set(['funded', 'converted']);
    const totalRaised = safeRecords
      .filter(s => fundedStatuses.has(s.status))
      .reduce((sum, s) => sum + (Number(s.investmentAmount) || 0), 0);

    // safeCount — all SAFE records
    const safeCount = safeRecords.length;

    // avgValuationCap — average of valuationCap where present and > 0
    const capsPresent = safeRecords
      .map(s => Number(s.valuationCap))
      .filter(v => v > 0);
    const avgValuationCap = capsPresent.length > 0
      ? Math.round(capsPresent.reduce((a, b) => a + b, 0) / capsPresent.length)
      : 0;

    // investorCount — unique stakeholders with role = investor
    let investorCount = 0;
    try {
      const stakeholderResult = await zerodbService.queryRows('stakeholders', scopeFilter, { limit: 5000 });
      const stakeholders = unwrap(stakeholderResult)
        .filter(s => !companyId || s.companyId === companyId);
      const investorRoles = new Set(['investor']);
      const uniqueInvestors = new Set();
      stakeholders.forEach(s => {
        const role = (s.role || s.stakeholderType || '').toLowerCase();
        if (investorRoles.has(role)) {
          uniqueInvestors.add(s.stakeholderId || s._id || s.row_id);
        }
      });
      investorCount = uniqueInvestors.size;
    } catch {
      // stakeholders table may not exist
    }

    res.json({
      success: true,
      data: {
        totalRaised,
        safeCount,
        investorCount,
        avgValuationCap,
      },
    });
  } catch (error) {
    console.error('Investor portal summary error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── POST /invite ────────────────────────────────────────────────────────────

/**
 * Invite an investor to view the portal.
 * Body: { email, name?, accessLevel? }
 */
exports.inviteInvestor = async (req, res) => {
  try {
    const { email, name, accessLevel } = req.body;

    if (!email) {
      return res.status(400).json({ success: false, error: 'email is required' });
    }

    await ensureTables();

    // Check for existing invite with the same email + company
    // Issue #996: was `|| 'default'`, which pooled unrelated companies into a
    // shared tenant rather than refusing. Both operands are req.user, so there
    // is no client override here — only the pooling needed fixing.
    const companyId = callerCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }
    let existing = [];
    try {
      const existingResult = await zerodbService.queryRows(INVITE_TABLE, { email, companyId }, { limit: 1 });
      existing = unwrap(existingResult);
    } catch { /* table may be empty */ }

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        error: 'An invite for this email already exists',
        data: existing[0],
      });
    }

    const invite = {
      id: crypto.randomUUID(),
      email,
      name: name || '',
      invitedBy: req.user.userId || req.user.id,
      invitedByName: req.user.name || req.user.email || '',
      companyId,
      status: 'pending',
      accessLevel: accessLevel || 'view',
      invitedAt: new Date().toISOString(),
      acceptedAt: null,
    };

    await zerodbService.insertRow(INVITE_TABLE, invite);

    res.status(201).json({ success: true, data: invite });
  } catch (error) {
    console.error('Investor portal invite error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── GET /access ─────────────────────────────────────────────────────────────

/**
 * List all users/invites that have portal access for the current company.
 */
exports.getAccessList = async (req, res) => {
  try {
    await ensureTables();

    // Issue #996: was `|| 'default'`, which pooled unrelated companies into a
    // shared tenant rather than refusing. Both operands are req.user, so there
    // is no client override here — only the pooling needed fixing.
    const companyId = callerCompanyId(req);
    if (!companyId) {
      return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
    }

    let invites = [];
    try {
      const inviteResult = await zerodbService.queryRows(INVITE_TABLE, { companyId }, { limit: 500 });
      invites = unwrap(inviteResult);
    } catch { /* table may be empty */ }

    res.json({
      success: true,
      data: invites,
      total: invites.length,
    });
  } catch (error) {
    console.error('Investor portal access list error:', error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};
