/**
 * SPV Investor (LP Management) Controller
 * Issue #590: SPV LP Management
 *
 * Endpoints for inviting, listing, updating, and removing LP investors
 * on a per-SPV basis.
 */

const SPVInvestor = require('../models/SPVInvestor');
const SPV = require('../models/SPV');
const SPVTimeline = require('../models/SPVTimeline');
const emailService = require('../services/emailService');
const { buildPaymentReference } = require('../utils/spvPaymentReference');
// Issue #1714: one resolver for "what id do I address this LP row by?". This
// file asked that question three times in three different spellings, one of
// them `_id`-first against the order utils/rowKey.js documents (row_id is the
// real ZeroDB column and the key `_resolveById` tries first). `rowKey` also
// skips per-key on undefined/null/'' rather than `||`-ing the whole chain —
// the falsy slip its own doc comment calls "how this bug class survives its
// own fix".
const { rowKey } = require('../utils/rowKey');

/**
 * Maximum number of emails that can be invited in a single request.
 */
const MAX_BATCH_SIZE = 25;

/**
 * Whitelisted fields for PATCH updates on an investor record.
 */
const UPDATABLE_FIELDS = ['status', 'committedAmount', 'wiredAmount', 'tags', 'notes', 'accreditation', 'name'];

/**
 * Strip HTML tags from a string to prevent XSS / stored HTML injection.
 */
const sanitizeText = (str) => (str || '').replace(/<[^>]*>/g, '').trim();

/**
 * Remove inviteToken from an investor record before returning to the client.
 */
function sanitizeInvestor(inv) {
  if (!inv) return inv;
  const { inviteToken, ...safe } = typeof inv === 'object' ? inv : {};
  return safe;
}

/**
 * How long a shareable invite link stays valid. Email invites are addressed
 * to a known person and do not expire; a link can be forwarded anywhere, so
 * it gets a bounded lifetime (#755).
 */
const INVITE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Domain used for the placeholder address on an unclaimed invite-link row.
 * These rows exist only to anchor a token until someone joins with it, so
 * they are identifiable by this domain rather than looking like real LPs.
 */
const PLACEHOLDER_EMAIL_DOMAIN = 'invite.invalid';

/**
 * Resolve an SPV by either its business SPVID or its ZeroDB row id.
 * Callers reach SPVs by whichever id they happen to hold, and the two lookups
 * are distinct; returns null when neither matches.
 */
async function resolveSPV(spvId) {
  if (!spvId) return null;
  const bySPVID = await SPV.findBySPVID(spvId).catch(() => null);
  if (bySPVID) return bySPVID;
  return SPV.findById(spvId).catch(() => null);
}

// Issue #915: verifySPVOwnership is imported from middleware/spvAccessMiddleware
// rather than defined here. This file carried its own copy whose company
// comparison was skipped entirely for `role === 'admin'` — and `admin` is
// company-scoped since #1007/#1008, so any company's own admin reached every
// other company's SPVs. Three controllers each had a copy (two byte-identical),
// which is the #984 shape: one definition now, so the next correction reaches
// all three.
const { verifySPVOwnership, resolveSPVForLPOrStaff } = require('../middleware/spvAccessMiddleware');
const { refuseNonScalarQueryParams } = require('../utils/queryScalars');

/**
 * Issue #892: what a FELLOW LP may see about the other LPs in their SPV.
 *
 * `sanitizeInvestor` strips only `inviteToken`, leaving every other LP's email
 * address, committed and wired amounts, and the sponsor's free-text notes about
 * them. That is the sponsor's view of their own cap table and is correct for
 * staff; handing it to one LP would turn "let a real LP into this endpoint"
 * into a disclosure of every co-investor's cheque size.
 *
 * So the LP path gets a co-investor roster instead: enough to see who else is
 * in the deal and how far along the raise is, with no amounts, no contact
 * details and no internal notes. Allowlist, not denylist — an SPVInvestor row
 * keeps gaining fields, and a denylist would leak each new one by default
 * (the same reasoning as #748's projectInvestorSPVView).
 */
const CO_INVESTOR_VIEW_FIELDS = ['name', 'investorName', 'entityName', 'status'];

function projectCoInvestor(inv) {
  if (!inv || typeof inv !== 'object') return null;
  const view = { id: rowKey(inv) ?? null };
  for (const field of CO_INVESTOR_VIEW_FIELDS) {
    if (inv[field] !== undefined) view[field] = inv[field];
  }
  return view;
}

/**
 * GET /api/v1/spv/:id/investors
 * List all LP investors for a given SPV.
 * Supports ?status= query param to filter by investor status.
 */
exports.listInvestors = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Issue #892: an LP proved by requireLPMembership is authorised by that
    // membership, not by a company match against the SPONSOR's company — which
    // no LP has. #885's audit already recorded this endpoint refusing a real LP.
    const { error } = await resolveSPVForLPOrStaff(req, res, spvId);
    if (error) return;

    const filter = {};
    // Issue #1442: Express parses `?status[$ne]=x` into an OBJECT, and these
    // filters forward req.query straight into the query. Refuse non-scalars
    // rather than stripping the operator — stripping leaves an empty object
    // behind, which constrains nothing and WIDENS the result set (#1033).
    if (refuseNonScalarQueryParams(req, res, ['status'])) return;

    if (req.query.status) {
      if (!SPVInvestor.validators.isValidStatus(req.query.status)) {
        return res.status(400).json({
          message: `Invalid status filter. Must be one of: ${SPVInvestor.VALID_STATUSES.join(', ')}`
        });
      }
      filter.status = req.query.status;
    }

    const investors = await SPVInvestor.findBySPV(spvId, filter);

    // An LP sees a co-investor roster; the sponsor's staff see their own full
    // records. Letting the LP in must not also hand them every co-investor's
    // cheque size, email and internal notes.
    const isLP = req.user?.role === 'investor' && !!req.lpRecord;
    const projected = isLP
      ? (investors || []).map(projectCoInvestor).filter(Boolean)
      : (investors || []).map(sanitizeInvestor);

    res.status(200).json({ investors: projected });
  } catch (error) {
    res.status(500).json({ message: 'Failed to list investors', error: error.message });
  }
};

/**
 * POST /api/v1/spv/:id/invite
 * Invite one or more LPs to an SPV.
 * Body: { emails: ['a@b.com', ...], message: '...' }
 * Creates SPVInvestor records with status=invited and generates inviteToken for each.
 */
exports.inviteInvestors = async (req, res) => {
  try {
    const { id: spvId } = req.params;
    const { emails, message, notes } = req.body;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    if (!emails || !Array.isArray(emails) || emails.length === 0) {
      return res.status(400).json({ message: 'emails array is required and must not be empty' });
    }

    // Enforce max batch size to prevent timeout on large payloads
    if (emails.length > MAX_BATCH_SIZE) {
      return res.status(400).json({ message: `Maximum ${MAX_BATCH_SIZE} invites per request` });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    // Validate all emails before creating any records
    const invalidEmails = emails.filter(e => !SPVInvestor.validators.isValidEmail(e));
    if (invalidEmails.length > 0) {
      return res.status(400).json({
        message: 'Invalid email addresses',
        invalidEmails
      });
    }

    // Sanitize text fields to prevent stored HTML/XSS
    const sanitizedMessage = sanitizeText(message);
    const sanitizedNotes = sanitizeText(notes);

    // Bulk-fetch all existing investors for this SPV in a single query
    const existingInvestors = await SPVInvestor.findBySPV(spvId);
    const existingEmails = new Set(
      (existingInvestors || []).map(inv => inv.email)
    );

    const skipped = [];
    const newEmails = [];

    for (const email of emails) {
      if (existingEmails.has(email)) {
        skipped.push({ email, reason: 'already invited' });
      } else {
        newEmails.push(email);
      }
    }

    // Create all new investors in parallel
    const results = await Promise.allSettled(
      newEmails.map(email =>
        SPVInvestor.create({
          spvId,
          email,
          name: email.split('@')[0], // Default name from email prefix
          status: 'invited',
          notes: sanitizedMessage || sanitizedNotes || ''
        })
      )
    );

    const created = [];
    for (const result of results) {
      if (result.status === 'fulfilled') {
        created.push(result.value);
      }
      // Failed creations are silently skipped; could be logged in production
    }

    // Issue #752: actually send the invite. Until now this endpoint created an
    // SPVInvestor row with an inviteToken and returned 201, but nothing ever
    // delivered the token to the invitee — so "invited" LPs had no way to
    // learn they had been invited or to reach the token-gated join page.
    //
    // Sent per-recipient and best-effort: one bad address must not fail the
    // whole batch, and the rows are already committed by this point, so
    // answering an error would misreport the write. The count of successful
    // sends is returned instead so a caller can tell delivery apart from
    // record creation.
    const spvForEmail = await resolveSPV(spvId).catch(() => null);
    let emailed = 0;
    for (const inv of created) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await emailService.sendSPVInvite({
          to: inv.email,
          lpName: inv.name,
          spvName: spvForEmail?.Name || spvForEmail?.name,
          inviterName: req.user?.name || req.user?.email,
          message: sanitizedMessage || undefined,
          inviteToken: inv.inviteToken,
        });
        emailed += 1;
      } catch (mailErr) {
        // Non-critical per recipient.
      }
    }

    // `created` carries inviteToken straight off the model's return value, and
    // that token is the credential for the unauthenticated join route — one
    // leaked row is one stranger able to join the SPV as that LP. Sanitised
    // here rather than at the model, because getInviteLink legitimately needs
    // the raw token for the link it builds.
    res.status(201).json({ created: created.map(sanitizeInvestor), skipped, emailed });
  } catch (error) {
    res.status(500).json({ message: 'Failed to invite investors', error: error.message });
  }
};

/**
 * GET /api/v1/spv/:id/invite-link
 * Return a shareable invite link for an SPV.
 * Generates a new invite token and stores it as an SPVInvestor placeholder,
 * or reuses an existing one-time link record.
 */
exports.getInviteLink = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    // The token has to be persisted, or the link it goes into is dead on
    // arrival: nothing can later look it up to say which SPV it belongs to
    // (#755). inviteInvestors() already stores a token per invited email;
    // this path previously minted one attached to nothing and returned it.
    //
    // A shareable link has no known recipient yet, so the row is created with
    // a placeholder email to satisfy the model's email validation. It is
    // claimed by a real investor when they join. PLACEHOLDER_EMAIL_DOMAIN
    // makes those rows identifiable so they can be filtered out of LP lists
    // and counts rather than being mistaken for real investors.
    const token = SPVInvestor.generateInviteToken();
    const expiresAt = new Date(Date.now() + INVITE_LINK_TTL_MS).toISOString();

    await SPVInvestor.create({
      spvId,
      email: `invite-link-${token.slice(0, 8)}@${PLACEHOLDER_EMAIL_DOMAIN}`,
      name: 'Invite link (unclaimed)',
      status: 'invited',
      inviteToken: token,
      inviteTokenExpiry: expiresAt,
    });

    const baseUrl = process.env.FRONTEND_URL || 'https://opencapstack.com';
    const url = `${baseUrl}/spv/join/${token}`;

    res.status(200).json({ url, token, spvId, expiresAt });
  } catch (error) {
    res.status(500).json({ message: 'Failed to generate invite link', error: error.message });
  }
};

/**
 * GET /api/v1/spv/join/:token
 *
 * Validate a shareable invite token and return just enough SPV detail for the
 * join page to render. Deliberately unauthenticated: the recipient of an
 * invite link has no account yet, so requiring a session would make the link
 * unusable for exactly the people it is sent to. The token itself is the
 * credential — 32 random bytes, single-purpose, and expiring.
 *
 * Returns only fields a prospective LP needs to decide whether to join. No
 * investor list, no financials beyond the headline terms, and never the token
 * of any other record.
 */
exports.validateInviteToken = async (req, res) => {
  try {
    const { token } = req.params;

    if (!token || token.trim() === '') {
      return res.status(400).json({ message: 'Invite token is required' });
    }

    const investor = await SPVInvestor.findByInviteToken(token);

    // A bad token and a revoked one are intentionally indistinguishable, so
    // this endpoint cannot be used to probe which tokens exist.
    if (!investor) {
      return res.status(404).json({ message: 'Invalid or expired invite token' });
    }

    // A missing expiry means no expiry — email invites and rows predating
    // this field stay valid rather than reading as already-expired.
    if (investor.inviteTokenExpiry && new Date(investor.inviteTokenExpiry) < new Date()) {
      return res.status(410).json({ message: 'This invite link has expired' });
    }

    const spv = await resolveSPV(investor.spvId);
    if (!spv) {
      return res.status(404).json({ message: 'The SPV for this invite no longer exists' });
    }

    return res.status(200).json({
      valid: true,
      spv: {
        spvId: spv.SPVID || spv.spvId,
        name: spv.Name || spv.name,
        purpose: spv.Purpose,
        status: spv.Status || spv.status,
        targetSize: spv.targetSize ?? spv.allocation,
        minimumCommitment: spv.lpMinimumInvestment,
      },
      // Echo the invite's own state so the join page can tell a fresh invite
      // from one already acted on. The placeholder email is withheld — it is
      // an implementation detail, not the recipient's address.
      invite: {
        status: investor.status,
        invitedAt: investor.invitedAt,
        expiresAt: investor.inviteTokenExpiry,
      },
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to validate invite token',
      error: error.message,
    });
  }
};

/**
 * PATCH /api/v1/spv/:id/investors/:investorId
 * Update fields on an LP investor record (status, committedAmount, tags, notes, etc.).
 */
exports.updateInvestor = async (req, res) => {
  try {
    const { id: spvId, investorId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!investorId || investorId.trim() === '') {
      return res.status(400).json({ message: 'Investor ID is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    // Build the update payload from whitelisted fields only
    const updateData = {};
    for (const field of UPDATABLE_FIELDS) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ message: 'No valid fields provided for update' });
    }

    // Validate status if being updated
    if (updateData.status && !SPVInvestor.validators.isValidStatus(updateData.status)) {
      return res.status(400).json({
        message: `Invalid status. Must be one of: ${SPVInvestor.VALID_STATUSES.join(', ')}`
      });
    }

    // Set timestamp fields based on status transitions
    if (updateData.status === 'committed' && !updateData.committedAt) {
      updateData.committedAt = new Date().toISOString();
    }
    if (updateData.status === 'wired' && !updateData.wiredAt) {
      updateData.wiredAt = new Date().toISOString();
    }

    // Find the investor by _id and spvId to ensure it belongs to this SPV
    const investor = await SPVInvestor.findOne({ _id: investorId, spvId });
    if (!investor) {
      return res.status(404).json({ message: 'Investor not found' });
    }

    const updated = await SPVInvestor.findOneAndUpdate(
      { _id: investorId, spvId },
      { $set: updateData },
      { new: true }
    );

    res.status(200).json(sanitizeInvestor(updated));
  } catch (error) {
    res.status(500).json({ message: 'Failed to update investor', error: error.message });
  }
};

/**
 * DELETE /api/v1/spv/:id/investors/:investorId
 * Remove an LP investor from an SPV.
 */
exports.deleteInvestor = async (req, res) => {
  try {
    const { id: spvId, investorId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!investorId || investorId.trim() === '') {
      return res.status(400).json({ message: 'Investor ID is required' });
    }

    const { error } = await verifySPVOwnership(req, res, spvId);
    if (error) return;

    const investor = await SPVInvestor.findOne({ _id: investorId, spvId });
    if (!investor) {
      return res.status(404).json({ message: 'Investor not found' });
    }

    await SPVInvestor.deleteOne({ _id: investorId, spvId });

    res.status(200).json({ message: 'Investor removed successfully' });
  } catch (error) {
    res.status(500).json({ message: 'Failed to delete investor', error: error.message });
  }
};

/**
 * Investor self-service fields — a strict subset of UPDATABLE_FIELDS.
 * Investors can update their commitment status and amount, but not admin
 * fields like tags, accreditation, or name.
 */
const SELF_SERVICE_FIELDS = ['status', 'committedAmount'];

/**
 * Valid self-service status transitions.
 * Investors can mark themselves as committed or declined, but not wired
 * (wired requires admin confirmation of funds received).
 */
const SELF_SERVICE_STATUSES = ['committed', 'declined'];

/**
 * PATCH /api/v1/spv/:id/investors/me
 * Investor self-service: update the authenticated investor's own LP record.
 *
 * Uses req.lpRecord (set by requireLPMembership middleware) or falls back
 * to looking up by userId/email. Only allows updating status and committedAmount.
 */
exports.updateMyInvestorRecord = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Use the LP record attached by requireLPMembership middleware
    let lpRecord = req.lpRecord;

    if (!lpRecord) {
      // Fallback: look up the investor's own record
      const userId = req.user?.userId || req.user?.id || req.user?._id;
      const email = req.user?.email;

      if (userId) {
        lpRecord = await SPVInvestor.findOne({ spvId, userId });
      }
      if (!lpRecord && email) {
        lpRecord = await SPVInvestor.findOne({ spvId, email });
      }
    }

    if (!lpRecord) {
      return res.status(404).json({ message: 'Your LP record was not found for this SPV' });
    }

    // Build the update payload from self-service fields only
    const updateData = {};
    for (const field of SELF_SERVICE_FIELDS) {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        message: `No valid fields provided. Allowed fields: ${SELF_SERVICE_FIELDS.join(', ')}`
      });
    }

    // Validate status if being updated
    if (updateData.status) {
      if (!SELF_SERVICE_STATUSES.includes(updateData.status)) {
        return res.status(400).json({
          message: `Invalid status for self-service. Allowed values: ${SELF_SERVICE_STATUSES.join(', ')}`
        });
      }
    }

    // Validate committedAmount if provided
    if (updateData.committedAmount !== undefined) {
      const amount = parseFloat(updateData.committedAmount);
      if (isNaN(amount) || amount < 0) {
        return res.status(400).json({ message: 'committedAmount must be a non-negative number' });
      }
      updateData.committedAmount = amount;
    }

    // Set timestamp fields based on status transitions
    if (updateData.status === 'committed') {
      updateData.committedAt = new Date().toISOString();
    }

    // #2101: `lpFilter`, not `{ _id: rowKey(lpRecord) }` — see its docblock.
    const updated = await SPVInvestor.findOneAndUpdate(
      lpFilter(lpRecord, spvId),
      { $set: updateData },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ message: 'Failed to update LP record' });
    }

    res.status(200).json(sanitizeInvestor(updated));
  } catch (error) {
    res.status(500).json({ message: 'Failed to update your LP record', error: error.message });
  }
};

/* ────────────────────────────────────────────────────────────────────────────
 * Investor-facing self-service reads and commitment submission
 * Issues #885 (read side) and #748 (investor SPV detail + commitment)
 * ──────────────────────────────────────────────────────────────────────────── */

/**
 * Resolve the calling user's OWN LP record for an SPV.
 *
 * Prefers `req.lpRecord`, which requireLPMembership already resolved from the
 * caller's own userId/email. Staff roles skip that middleware entirely, so for
 * them (and as a defence-in-depth fallback for investors) this re-resolves by
 * the caller's own identity.
 *
 * Deliberately never falls back to "the first LP on this SPV". That is the
 * shape of bug #883 — a handler that means "mine" but queries "all" and takes
 * index 0 hands one LP another LP's record the moment the middleware path
 * changes. Returns null rather than guessing.
 *
 * @param {Object} req - Express request
 * @param {string} spvId
 * @returns {Promise<Object|null>} the caller's LP record, or null
 */
/**
 * Issue #2101: the row filter that addresses one LP record — by a key the store
 * can actually match.
 *
 * THE BUG THIS REPLACES. Both LP self-service writes built their filter as
 * `{ _id: rowKey(lpRecord), spvId }`, and `rowKey` tries `row_id` FIRST
 * (utils/rowKey.js:63). But `row_id` is a TOP-LEVEL ZeroDB column, not a field
 * inside `row_data`, so the filter — which is evaluated against `row_data` —
 * cannot match on it. `services/zerodbService.js:1713` states exactly this:
 * "row_id is a top-level ZeroDB column, not inside row_data, so queryTable
 * can't match on it."
 *
 * The client-side fallback does not rescue it either: its predicate is
 * `item[key] === value` (ZeroDBModel.js:1032), where `item._id` is
 * `row_data._id` — a value `ZeroDBModel.create` generates independently at
 * `:613` and which never equals `row_id`.
 *
 * So `findOneAndUpdate` returned null and both handlers answered 404 with
 * NOTHING persisted. Measured: `PATCH /investors/me` and
 * `POST /investors/me/commit` both 404, zero writes — so an LP could not
 * commit capital at all, and `lpTermsAcceptedAt` (the in-app LP-terms
 * acceptance record, models/SPVInvestor.js:45-51) was never written for anyone.
 *
 * WHY `_id` FIRST HERE AND `row_id` FIRST IN rowKey. They are answering
 * different questions and #1714 was right about its own: `rowKey` emits an id
 * TO A CLIENT, where `row_id` is the addressable one. This is a FILTER VALUE,
 * where only a `row_data` field can match. #1714's commit message drew exactly
 * that distinction — "`_id` in FILTER position is safe, `_id` in VALUE position
 * is not" — and then cited `databaseAdapter`'s `_id`<->`row_id` re-application
 * as the safety argument. That re-application exists ONLY in
 * `databaseAdapter`; `SPVInvestor` is a `ZeroDBModel` and bypasses it.
 *
 * `rowKey` is kept as the fallback rather than dropped: a row read through
 * `databaseAdapter` carries `row_id` and no `_id`, and for THAT row the adapter
 * does resolve the id clause. Preferring `_id` fixes the `ZeroDBModel` path
 * without breaking the adapter one.
 *
 * ONE DEFINITION, not two call sites fixed twice (#984): the two writes must
 * not be able to disagree about which key addresses the row, which is how one
 * of them stayed broken while its sibling worked.
 *
 * @param {Object} lpRecord - the caller's own LP row
 * @param {string} spvId - kept in the filter so a record from another SPV
 *   cannot be addressed even if the id were wrong (#883/#1174)
 */
function lpFilter(lpRecord, spvId) {
  const id = lpRecord?._id ?? rowKey(lpRecord);
  return { _id: id, spvId };
}

async function resolveOwnLPRecord(req, spvId) {
  if (req.lpRecord) return req.lpRecord;

  const userId = req.user?.userId || req.user?.id || req.user?._id;
  const email = req.user?.email;

  if (userId) {
    const byUserId = await SPVInvestor.findOne({ spvId, userId });
    if (byUserId) return byUserId;
  }
  if (email) {
    const byEmail = await SPVInvestor.findOne({ spvId, email });
    if (byEmail) return byEmail;
  }
  return null;
}

/**
 * The LP-record fields an investor may see about themselves.
 *
 * An allowlist rather than a denylist: sanitizeInvestor only strips
 * inviteToken, so a field added to the model later would be returned by
 * default. `notes` and `tags` are the GP's own working annotations about this
 * LP and are withheld — they are admin fields in UPDATABLE_FIELDS but not in
 * SELF_SERVICE_FIELDS, and the same asymmetry applies on the read side.
 */
const OWN_LP_VIEW_FIELDS = [
  'spvId',
  'email',
  'name',
  'status',
  'committedAmount',
  'wiredAmount',
  'invitedAt',
  'committedAt',
  'wiredAt',
  'lpTermsAcceptedAt',
  'accreditation',
];

/**
 * Project an LP record down to the caller's own view of it.
 * Carries the row id through under `id` so the client can address the record.
 */
function projectOwnLPRecord(lpRecord) {
  if (!lpRecord) return null;
  const view = { id: rowKey(lpRecord) ?? null };
  for (const field of OWN_LP_VIEW_FIELDS) {
    if (lpRecord[field] !== undefined) view[field] = lpRecord[field];
  }
  // Normalise the money fields so a client always gets numbers, not
  // undefined-vs-0 ambiguity, for rows written before the defaults existed.
  view.committedAmount = Number(view.committedAmount || 0);
  view.wiredAmount = Number(view.wiredAmount || 0);
  return view;
}

/**
 * GET /api/v1/spv/:id/investors/me
 * Issue #885
 *
 * The read-side counterpart to PATCH /spv/:id/investors/me, which already
 * shipped and already returns this shape — but only as the side effect of a
 * write, so a dashboard had no way to read the caller's own committed/wired
 * amounts without either a pointless write or one of the all-LPs endpoints
 * (#883). Returns exactly one record: the caller's own.
 */
exports.getMyInvestorRecord = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // Staff roles skip requireLPMembership entirely, so for them nothing
    // upstream has established any relationship to this SPV — only hasRole
    // ran, and that is role-shaped, not tenant-shaped. Without this check a
    // founder at company A reading /spv/<company-B-spv>/investors/me would get
    // 200 with company B's LP row whenever their own email happened to match
    // one of B's invited LPs. Caught by tests/security/companyScopingRouteGuard
    // before this shipped, which is exactly what that guard is for.
    //
    // Investors are not put through this: an SPV's ParentCompanyID is the
    // SPONSOR's company, and an LP is by definition at a different company, so
    // comparing the two would deny every legitimate LP. Their authorisation is
    // LP membership, already proved by requireLPMembership.
    if (req.user?.role !== 'investor') {
      const verified = await verifySPVOwnership(req, res, spvId);
      if (verified.error) return;
    }

    const lpRecord = await resolveOwnLPRecord(req, spvId);
    if (!lpRecord) {
      return res.status(404).json({ message: 'Your LP record was not found for this SPV' });
    }

    return res.status(200).json(projectOwnLPRecord(lpRecord));
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to retrieve your LP record',
      error: error.message,
    });
  }
};

/**
 * Fields an investor may see about an SPV they are an LP in.
 *
 * Allowlist, not a denylist — #748 requires that admin-only fields (carry
 * splits, GP commitment, internal notes) not be exposed, and an SPV row has
 * ~60 fields that keep being added to. A denylist would leak each new one by
 * default. Everything absent from this list is withheld, including
 * carryPercentage, carryRecipientEntity, dealPartners,
 * platformCarryPercentage, gpCommitmentAmount, statusHistory, totalRaised,
 * founderEmails and any free-text internal notes.
 */
function projectInvestorSPVView(spv) {
  const normalizedStatus = SPV.normalizeStatus
    ? SPV.normalizeStatus(spv.Status || spv.status)
    : (spv.Status || spv.status);

  return {
    spvId: spv.SPVID || spv.spvId,
    name: spv.Name || spv.name,
    purpose: spv.Purpose,
    status: normalizedStatus,
    spvType: SPV.normalizeSpvType ? SPV.normalizeSpvType(spv.spvType) : (spv.spvType || 'fund_lead'),
    // --- Deal terms an LP needs in order to decide ---
    companyLegalName: spv.companyLegalName,
    companyStage: spv.companyStage,
    transactionType: spv.transactionType,
    instrument: spv.instrument,
    valuation: spv.valuation,
    valuationCap: spv.valuationCap,
    discount: spv.discount,
    round: spv.round,
    roundSize: spv.roundSize,
    allocation: spv.allocation,
    includesTokenWarrant: spv.includesTokenWarrant,
    proRataRights: spv.proRataRights,
    otherTerms: spv.otherTerms,
    targetClosingDate: spv.targetClosingDate,
    minimumCommitment: spv.lpMinimumInvestment,
    // --- Memo and data room ---
    memo: spv.memo,
    pitchDeckUrl: spv.pitchDeckUrl,
    coInvestors: spv.coInvestors,
    risks: spv.risks,
    disclosures: spv.disclosures,
    // --- Adviser disclosure (an LP is entitled to know who is advising) ---
    adviserType: spv.adviserType,
    fundLead: spv.fundLead,
    creationDate: spv.CreationDate,
  };
}

/**
 * GET /api/v1/spv/:id/public
 * Issue #748
 *
 * Investor-scoped SPV detail. "public" in the issue's naming is the frontend's
 * word for "not the admin view" — it is NOT unauthenticated. An LP's own deal
 * terms, memo and allocation are confidential; the unauthenticated surface for
 * a prospective LP who has no account yet is the separate token-gated
 * GET /spv/join/:token, which returns strictly less.
 *
 * Authorisation is the same as every other investor-reachable SPV route:
 * hasRole + requireLPMembership on the route, so an investor reaches this only
 * for an SPV they hold an LP record in, and staff reach it only within their
 * own company (verified here).
 */
exports.getInvestorSPVDetail = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    // For an investor, requireLPMembership already proved membership. For
    // staff, membership proves nothing, so the company check has to run —
    // otherwise this route would be a cross-tenant read of another company's
    // deal memo for any authenticated staff user.
    let spv;
    if (req.user?.role === 'investor') {
      spv = await resolveSPV(spvId);
      if (!spv) {
        return res.status(404).json({ message: 'SPV not found' });
      }
    } else {
      const verified = await verifySPVOwnership(req, res, spvId);
      if (verified.error) return;
      spv = verified.spv;
    }

    const lpRecord = await resolveOwnLPRecord(req, spvId);

    return res.status(200).json({
      spv: projectInvestorSPVView(spv),
      myCommitment: projectOwnLPRecord(lpRecord),
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to retrieve SPV detail',
      error: error.message,
    });
  }
};

/**
 * SPV statuses during which an LP may still submit or revise a commitment.
 * 'draft'/'in_review' are pre-launch; 'wired' (raise complete), 'wound_up'
 * (fund closed down, #2066) and 'canceled' are past the commitment window.
 */
const COMMITTABLE_SPV_STATUSES = ['raising', 'closing'];

/**
 * LP statuses that a self-service commitment may NOT overwrite.
 * Once funds are wired, the amount is a record of money actually received and
 * only an admin may change it (the same reason SELF_SERVICE_STATUSES excludes
 * 'wired').
 */
const COMMITMENT_LOCKED_LP_STATUSES = ['wired'];

/**
 * POST /api/v1/spv/:id/investors/me/commit
 * Issue #748
 *
 * Submit (or revise) the caller's own commitment amount and record acceptance
 * of the LP terms. Distinct from PATCH /spv/:id/investors/me, which is a
 * generic field update with no terms acceptance, no minimum-commitment check
 * and no SPV-lifecycle gate: this endpoint is the actual "I commit $X to this
 * deal" action #748 asks for, and the compliance-relevant one, so it carries
 * the gates and writes an audit trail entry.
 *
 * Addressed as `/investors/me` — never `/investors/:investorId` as the issue
 * suggested. A caller-supplied investorId on a self-service write is the
 * #883/#1174 shape: the id would have to be checked against the caller's own
 * record on every path, and one missed path reassigns another LP's commitment.
 * Taking the identity from the session removes the parameter that could be
 * wrong.
 */
exports.submitCommitment = async (req, res) => {
  try {
    const { id: spvId } = req.params;

    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const { committedAmount, acceptLPTerms } = req.body || {};

    // Validate the amount before anything else — a malformed body answers 400
    // rather than leaking whether the SPV or the LP record exists.
    if (committedAmount === undefined || committedAmount === null || committedAmount === '') {
      return res.status(400).json({ message: 'committedAmount is required' });
    }
    const amount = Number(committedAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'committedAmount must be a positive number' });
    }

    if (acceptLPTerms !== true) {
      return res.status(400).json({
        message: 'You must accept the LP terms to submit a commitment (acceptLPTerms: true)',
      });
    }

    const spv = await resolveSPV(spvId);
    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    // Staff callers bypass requireLPMembership, so re-verify tenancy for them
    // exactly as the read path does.
    if (req.user?.role !== 'investor') {
      const verified = await verifySPVOwnership(req, res, spvId);
      if (verified.error) return;
    }

    const spvStatus = SPV.normalizeStatus
      ? SPV.normalizeStatus(spv.Status || spv.status)
      : (spv.Status || spv.status);
    if (!COMMITTABLE_SPV_STATUSES.includes(spvStatus)) {
      return res.status(409).json({
        message: `This SPV is not accepting commitments (status: ${spvStatus})`,
      });
    }

    const minimum = Number(spv.lpMinimumInvestment || 0);
    if (minimum > 0 && amount < minimum) {
      return res.status(400).json({
        message: `Commitment is below this SPV's minimum of ${minimum}`,
        minimumCommitment: minimum,
      });
    }

    const lpRecord = await resolveOwnLPRecord(req, spvId);
    if (!lpRecord) {
      return res.status(404).json({ message: 'Your LP record was not found for this SPV' });
    }

    if (COMMITMENT_LOCKED_LP_STATUSES.includes(lpRecord.status)) {
      return res.status(409).json({
        message: 'Your commitment has already been funded and can only be changed by the fund administrator',
      });
    }

    const now = new Date().toISOString();

    // #2101: `lpFilter`, not `{ _id: rowKey(lpRecord) }` — see its docblock.
    const updated = await SPVInvestor.findOneAndUpdate(
      lpFilter(lpRecord, spvId),
      {
        $set: {
          committedAmount: amount,
          status: 'committed',
          committedAt: now,
          lpTermsAcceptedAt: now,
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(404).json({ message: 'Failed to record your commitment' });
    }

    // Audit trail. Non-blocking: a timeline write failing must not make the
    // caller think their commitment was not recorded when it was.
    try {
      await SPVTimeline.create({
        spvId,
        companyId: spv.ParentCompanyID || spv.companyId,
        type: 'investor',
        description: `LP commitment of ${amount} submitted`,
        message: `${lpRecord.name || lpRecord.email} committed ${amount}`,
        userName: lpRecord.name || lpRecord.email,
        userId: req.user?.userId || req.user?.id,
      });
    } catch (timelineErr) {
      // Non-critical.
    }

    // Issue #752: commitment confirmation, with the wire instructions folded
    // in when they exist. Non-blocking — the commitment IS recorded whether or
    // not the mail goes out, and telling the caller otherwise would prompt a
    // retry that double-submits.
    try {
      if (lpRecord.email && !lpRecord.email.endsWith(`@${PLACEHOLDER_EMAIL_DOMAIN}`)) {
        await emailService.sendSPVCommitmentConfirmed({
          to: lpRecord.email,
          lpName: lpRecord.name,
          spvName: spv.Name || spv.name,
          committedAmount: amount,
          wireInstructions: spv.wireInstructions,
          paymentReference: buildPaymentReference(spv, lpRecord),
        });
      }
    } catch (mailErr) {
      // Non-critical.
    }

    return res.status(200).json({
      message: 'Commitment recorded',
      investor: projectOwnLPRecord(updated),
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to submit your commitment',
      error: error.message,
    });
  }
};
