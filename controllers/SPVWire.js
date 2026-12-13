/**
 * SPV Wire Instructions & Payment Tracking Controller
 * Issue #749
 *
 * Closes the funding gap between an LP committing and the money arriving:
 *
 *   PUT  /api/v1/spv/:id/wire-instructions                   (staff) store
 *   GET  /api/v1/spv/:id/wire-instructions                   (LP)    read
 *   POST /api/v1/spv/:id/investors/:investorId/confirm-wire  (staff) receipt
 *
 * Why this is a manual-confirmation flow rather than an integration.
 * The issue asks to "consider Stripe Connect or Mercury incoming wire
 * tracking". Both were read before writing this:
 *
 *   - services/mercuryService.js is outgoing-only (company -> recipient);
 *     there is no incoming-wire feed to subscribe to.
 *   - The Stripe integration is admin billing for OpenCap Stack's own
 *     subscriptions, not a per-SPV collection account.
 *
 * Standing up either as an LP collection rail is a money-movement and
 * licensing decision, not a coding one. So this ships the part that is
 * unambiguously missing and blocking today — an LP being able to SEE where to
 * send funds, and a tracked, audited record of what arrived — with the
 * confirmation endpoint shaped so an automated feed can call it later instead
 * of a human. `source` on the confirmation records which it was.
 */

const SPV = require('../models/SPV');
const SPVInvestor = require('../models/SPVInvestor');
const SPVTimeline = require('../models/SPVTimeline');
const emailService = require('../services/emailService');
const { buildPaymentReference } = require('../utils/spvPaymentReference');
const { guardedMerge, TransitionConflictError } = require('../models/base/guardedTransition');

/**
 * Resolve an SPV by business SPVID or ZeroDB row id.
 * Mirrors controllers/SPVInvestor.js's resolveSPV — callers reach an SPV by
 * whichever id they hold.
 */
async function resolveSPV(spvId) {
  if (!spvId) return null;
  const bySPVID = await SPV.findBySPVID(spvId).catch(() => null);
  if (bySPVID) return bySPVID;
  return SPV.findById(spvId).catch(() => null);
}

/**
 * Verify the caller's company owns this SPV.
 *
 * Reads the SPV's tenancy under BOTH spellings, because `ParentCompanyID` is
 * the SPV table's own field name and `companyId` is set on some rows — the
 * exact alias pair middleware/companyScope.js's COMPANY_ID_ALIASES documents
 * for this table. Unresolvable tenancy is DENIED, not allowed (#970's rule).
 *
 * Applies to staff roles only. An SPV's company is the SPONSOR's; an LP is by
 * definition at a different company, so comparing the two would deny every
 * legitimate LP. Investor authorisation is LP membership instead, proved
 * upstream by requireLPMembership.
 *
 * @returns {boolean} true when the caller may proceed; false after a response
 *   has already been sent.
 */
function assertSPVCompany(req, res, spv) {
  const { isPlatformRole } = require('../middleware/companyScope');
  if (isPlatformRole(req.user?.role)) return true;

  const owner = spv.ParentCompanyID || spv.companyId;
  if (!owner) {
    res.status(403).json({ message: 'Access denied: SPV has no company scope' });
    return false;
  }
  if (owner !== req.user?.companyId) {
    res.status(403).json({ message: 'Access denied' });
    return false;
  }
  return true;
}

/**
 * Resolve the caller's OWN LP record. Prefers req.lpRecord (resolved by
 * requireLPMembership from the caller's own identity). Never falls back to
 * "the first LP on this SPV" — see controllers/SPVInvestor.js's
 * resolveOwnLPRecord for why that shape is bug #883.
 */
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
 * The only fields accepted into wireInstructions.
 *
 * An allowlist, applied to a NESTED object, for a specific reason: a naive
 * `wireInstructions: req.body` would let a caller stash arbitrary keys —
 * including `ParentCompanyID` — inside the nested object. resourceCompanyId
 * reads only top-level fields so that would not itself retenant the row, but
 * it would put attacker-controlled content in a blob the UI renders to LPs as
 * payment instructions. Wire details are exactly the field an attacker wants
 * to influence, so nothing unlisted gets stored.
 */
const WIRE_FIELDS = [
  'bankName',
  'bankAddress',
  'beneficiaryName',
  'beneficiaryAddress',
  'routingNumber',
  'accountNumber',
  'accountType',
  'swiftCode',
  'iban',
  'intermediaryBank',
  'reference',
  'notes',
];

/**
 * Fields without which the instructions cannot actually be used to send money.
 * Storing a half-filled set would surface a "wire instructions available"
 * state to LPs that they cannot act on.
 */
const REQUIRED_WIRE_FIELDS = ['bankName', 'beneficiaryName', 'accountNumber'];

/** Strip HTML so stored instructions cannot carry markup into an email body. */
const sanitizeText = (value) => String(value ?? '').replace(/<[^>]*>/g, '').trim();

/**
 * LP statuses that may read wire instructions.
 *
 * 'invited'/'applied' may NOT: these are the instructions for moving real
 * money, and an invite can be forwarded to anyone. 'wired' still may, so an
 * LP can see the record of what they sent after the fact. #886's compliance
 * note asks for wire instructions to be gated on signed documents too; that
 * gate belongs with the signature work and is wired in there rather than
 * guessed at here.
 */
const WIRE_READABLE_LP_STATUSES = ['committed', 'wired'];

/**
 * PUT /api/v1/spv/:id/wire-instructions
 * Store or replace the SPV's wire details. Staff only.
 */
exports.setWireInstructions = async (req, res) => {
  try {
    const { id: spvId } = req.params;
    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const wire = {};
    for (const field of WIRE_FIELDS) {
      if (req.body?.[field] !== undefined && req.body[field] !== null && req.body[field] !== '') {
        wire[field] = sanitizeText(req.body[field]);
      }
    }

    const missing = REQUIRED_WIRE_FIELDS.filter((f) => !wire[f]);
    if (missing.length > 0) {
      return res.status(400).json({
        message: `Missing required wire fields: ${missing.join(', ')}`,
      });
    }

    const spv = await resolveSPV(spvId);
    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }
    if (!assertSPVCompany(req, res, spv)) return;

    const now = new Date().toISOString();
    const updated = await SPV.findOneAndUpdate(
      { SPVID: spv.SPVID || spvId },
      { $set: { wireInstructions: { ...wire, updatedAt: now, updatedBy: req.user?.userId || req.user?.id || null }, updatedAt: now } },
      { new: true }
    );

    try {
      await SPVTimeline.create({
        spvId: spv.SPVID || spvId,
        companyId: spv.ParentCompanyID || spv.companyId,
        type: 'funding',
        description: 'Wire instructions updated',
        message: `${req.user?.email || 'A fund administrator'} updated the SPV's wire instructions`,
        userName: req.user?.name || req.user?.email,
        userId: req.user?.userId || req.user?.id,
      });
    } catch (timelineErr) {
      // Non-critical.
    }

    // The instructions are only useful to an LP who knows they exist, and an
    // LP who has already committed is waiting on exactly this. Notifying
    // committed LPs is the point of storing the details. Failures here must
    // not fail the write — the instructions ARE saved either way.
    let notified = 0;
    try {
      const lps = await SPVInvestor.findBySPV(spv.SPVID || spvId, { status: 'committed' });
      for (const lp of lps || []) {
        if (!lp.email || lp.email.endsWith('@invite.invalid')) continue;
        // eslint-disable-next-line no-await-in-loop
        await emailService.sendSPVWireInstructions({
          to: lp.email,
          lpName: lp.name,
          spvName: spv.Name || spv.name,
          committedAmount: lp.committedAmount,
          paymentReference: buildPaymentReference(spv, lp),
        });
        notified += 1;
      }
    } catch (mailErr) {
      // Non-critical.
    }

    return res.status(200).json({
      message: 'Wire instructions saved',
      wireInstructions: updated?.wireInstructions || wire,
      notifiedInvestors: notified,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to save wire instructions',
      error: error.message,
    });
  }
};

/**
 * GET /api/v1/spv/:id/wire-instructions
 *
 * Return the SPV's wire details plus the caller's own remaining amount due.
 * For an investor, gated on their own LP record having reached a status that
 * may see them. Staff at the owning company see the instructions themselves
 * with no amount, since "amount due" is a per-LP figure they have no LP record
 * for.
 */
exports.getWireInstructions = async (req, res) => {
  try {
    const { id: spvId } = req.params;
    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }

    const spv = await resolveSPV(spvId);
    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }

    const isInvestor = req.user?.role === 'investor';
    if (!isInvestor && !assertSPVCompany(req, res, spv)) return;

    const lpRecord = await resolveOwnLPRecord(req, spv.SPVID || spvId);

    if (isInvestor) {
      if (!lpRecord) {
        return res.status(404).json({ message: 'Your LP record was not found for this SPV' });
      }
      if (!WIRE_READABLE_LP_STATUSES.includes(lpRecord.status)) {
        return res.status(403).json({
          message: 'Wire instructions are released once you have submitted a commitment',
          yourStatus: lpRecord.status,
        });
      }
    }

    const wire = spv.wireInstructions;
    if (!wire || !wire.accountNumber) {
      return res.status(404).json({
        message: 'Wire instructions have not yet been published for this SPV',
      });
    }

    // Remaining amount due, not the committed amount: an LP who already sent
    // part of their commitment needs to know what is left, and one who is
    // fully funded should see 0 rather than be prompted to wire again.
    let amountDue = null;
    if (lpRecord) {
      const committed = Number(lpRecord.committedAmount || 0);
      const alreadyWired = Number(lpRecord.wiredAmount || 0);
      amountDue = Math.max(0, committed - alreadyWired);
    }

    return res.status(200).json({
      spvId: spv.SPVID || spv.spvId,
      spvName: spv.Name || spv.name,
      wireInstructions: {
        ...wire,
        paymentReference: lpRecord ? buildPaymentReference(spv, lpRecord) : (wire.reference || null),
      },
      amountDue,
      committedAmount: lpRecord ? Number(lpRecord.committedAmount || 0) : null,
      wiredAmount: lpRecord ? Number(lpRecord.wiredAmount || 0) : null,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to retrieve wire instructions',
      error: error.message,
    });
  }
};

/**
 * POST /api/v1/spv/:id/investors/:investorId/confirm-wire
 *
 * Record that funds arrived for one LP. Staff only — an LP must not be able to
 * assert their own money landed, which is why SELF_SERVICE_STATUSES in
 * SPVInvestor.js already excludes 'wired' and why this is a separate endpoint
 * rather than a self-service field.
 *
 * Body: { amount, receivedAt?, source?, note? }
 */
exports.confirmWireReceived = async (req, res) => {
  try {
    const { id: spvId, investorId } = req.params;
    if (!spvId || spvId.trim() === '') {
      return res.status(400).json({ message: 'SPV ID is required' });
    }
    if (!investorId || investorId.trim() === '') {
      return res.status(400).json({ message: 'Investor ID is required' });
    }

    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ message: 'amount must be a positive number' });
    }

    const spv = await resolveSPV(spvId);
    if (!spv) {
      return res.status(404).json({ message: 'SPV not found' });
    }
    if (!assertSPVCompany(req, res, spv)) return;

    const resolvedSpvId = spv.SPVID || spvId;

    // Pinned to BOTH the LP id and this SPV, so an investorId belonging to a
    // different SPV cannot be funded through this route — the #883/#1174 shape.
    const lpRecord = await SPVInvestor.findOne({ _id: investorId, spvId: resolvedSpvId });
    if (!lpRecord) {
      return res.status(404).json({ message: 'Investor not found on this SPV' });
    }

    // Cumulative, not a replacement. Wires arrive in tranches, and overwriting
    // would silently erase a previously-recorded receipt.
    //
    // Issue #1566: this used to read `wiredAmount`, add the tranche, and write
    // the result back with an unconditional findOneAndUpdate. A plain
    // read-then-write on a cumulative total — so two fund administrators
    // confirming separate tranches for the same LP around the same time (an LP
    // wiring in installments, or two staff working a backlog off different
    // bank-statement lines) both read the same base and the second write
    // erased the first. A record of real money received, silently lost.
    //
    // No adversary required; the comment above already stated the intent
    // correctly, but nothing enforced it against a concurrent writer.
    //
    // guardedMerge re-reads on conflict and re-runs the merge against the
    // WINNER's row, so the retry ADDS the tranche rather than replaying a
    // precomputed total — replaying would overwrite the winner, which is the
    // same bug with extra steps.
    //
    // Depends on #1550: guardedMerge itself used to fail open on a row with no
    // `__v` (the version check was gated on `doc.__v !== undefined` while
    // guardedMerge passes `expectedVersion: current.__v`), reporting success
    // while losing the write. Fixed in 0f827e9a. `spv_investors` is a
    // createModel table and SPVInvestor.create routes through
    // baseModel.create, which sets `__v: 0`, so rows created through the model
    // are genuinely guarded. A row predating the model heals on its first
    // guarded write, so one first pair of simultaneous confirmations on such a
    // row can still collide — #1550's documented limit, narrowed from
    // permanent to once-per-row.
    const committed = Number(lpRecord.committedAmount || 0);
    let newTotal = 0;
    let fullyFunded = false;
    let updated = null;

    try {
      updated = await guardedMerge({
        model: SPVInvestor,
        filter: { _id: investorId, spvId: resolvedSpvId },
        notFoundMessage: 'Investor not found on this SPV',
        merge: (current) => {
          // Recomputed from the FRESH row every attempt. This is the whole
          // point of the retry: on the second pass `current` is the winner's
          // row, so the tranche lands on top of their total.
          const freshCommitted = Number(current.committedAmount || 0);
          newTotal = Number(current.wiredAmount || 0) + amount;

          // Only a fully-funded commitment is 'wired'. A partial receipt
          // leaves the LP 'committed' with a non-zero wiredAmount, which is
          // what the amountDue figure on the read endpoint is computed from.
          //
          // Derived from the fresh total too, so a lost tranche can no longer
          // leave an LP who HAS fully funded sitting at 'committed' — or mark
          // one funded on less money than was actually received.
          fullyFunded = freshCommitted > 0 ? newTotal >= freshCommitted : true;

          const merged = { wiredAmount: newTotal };
          if (fullyFunded) {
            merged.status = 'wired';
            merged.wiredAt = req.body?.receivedAt || new Date().toISOString();
          }
          return merged;
        },
      });
    } catch (err) {
      if (err instanceof TransitionConflictError) {
        // The retry budget was exhausted because the row kept changing. Never
        // swallowed: telling a fund administrator their wire was recorded when
        // it was not is the failure this whole change exists to prevent.
        return res.status(409).json({
          message: 'This LP record is being updated concurrently — please retry',
        });
      }
      throw err;
    }

    if (!updated) {
      return res.status(404).json({ message: 'Failed to record the wire' });
    }

    try {
      await SPVTimeline.create({
        spvId: resolvedSpvId,
        companyId: spv.ParentCompanyID || spv.companyId,
        type: 'funding',
        description: `Wire of ${amount} received from ${lpRecord.name || lpRecord.email}`,
        message: `${req.user?.email || 'A fund administrator'} confirmed a wire of ${amount}`
          + ` from ${lpRecord.name || lpRecord.email}`
          + ` (${newTotal} of ${committed || 'unspecified'} total)`
          + (req.body?.source ? ` via ${sanitizeText(req.body.source)}` : ''),
        userName: req.user?.name || req.user?.email,
        userId: req.user?.userId || req.user?.id,
      });
    } catch (timelineErr) {
      // Non-critical.
    }

    try {
      if (lpRecord.email && !lpRecord.email.endsWith('@invite.invalid')) {
        await emailService.sendSPVWireReceived({
          to: lpRecord.email,
          lpName: lpRecord.name,
          spvName: spv.Name || spv.name,
          amount,
          totalWired: newTotal,
          committedAmount: committed,
          fullyFunded,
        });
      }
    } catch (mailErr) {
      // Non-critical.
    }

    return res.status(200).json({
      message: fullyFunded ? 'Wire confirmed — commitment fully funded' : 'Partial wire recorded',
      investorId,
      wiredAmount: newTotal,
      committedAmount: committed,
      amountOutstanding: Math.max(0, committed - newTotal),
      status: updated.status,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Failed to confirm the wire',
      error: error.message,
    });
  }
};

// Exported for reuse by the lifecycle email work (#752) and for tests.
exports._internals = { WIRE_FIELDS, REQUIRED_WIRE_FIELDS, WIRE_READABLE_LP_STATUSES };

// Shared with controllers/spvFundingAccount.js so both apply one ownership rule.
exports.resolveSPV = resolveSPV;
exports.assertSPVCompany = assertSPVCompany;
