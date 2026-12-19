/**
 * Accountant Controller
 * Feature: AI-Powered 409A Valuation - Accountant Review Workflow
 *
 * Handles the accountant review queue, annotations, and sign-off flow.
 */
const { v4: uuidv4 } = require('uuid');
const AccountantQueue = require('../models/AccountantQueue');
const Valuation409A = require('../models/Valuation409A');
const User = require('../models/User');
const emailService = require('../services/emailService');
const stripeService = require('../services/stripeService');
const { VALUATION_409A_REVIEW_CENTS, PLATFORM_CURRENCY } = require('../config/pricing');
const {
  assertCompanyOwnership,
  isPlatformRole,
  resolveTargetCompanyId,
} = require('../middleware/companyScope');

/**
 * Issue #1108: a 409A exists to establish a defensible per-share fair market
 * value for ISO strike pricing. Neither sign-off nor release required one, so
 * a valuation could reach `released` — fully approved, accountant-signed — with
 * no FMV stored anywhere on the record, leaving every downstream consumer
 * (strike-price defaults, the valuation-history chart, the cap table's "Latest
 * Valuation" stat, AMT tooling) nothing to read.
 *
 * `createValuationRequest` writes `fairMarketValue` only when the caller
 * supplies one, so the field is frequently ABSENT rather than zero or null —
 * which is why the production record in the issue has no such key at all. Only
 * the AI path (`valuation409AAgentService`) reliably writes a number.
 *
 * Zero counts as missing, deliberately. $0.00/share is not a defensible 409A
 * result, and it is precisely the value the AI reconciliation falls back to
 * when the cap table has no fully-diluted shares
 * (`totalFDShares > 0 ? weightedEquityValue / totalFDShares : 0`). Accepting it
 * would readmit this same unusable-record failure in numeric disguise. Negative
 * is rejected for the same reason.
 *
 * @param {*} value - the candidate fairMarketValue from the record
 * @returns {boolean} true when it is a usable per-share FMV
 */
const hasUsableFairMarketValue = (value) => {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) && n > 0;
};

// Shared so the two gates cannot drift apart in wording or in rule (#984).
const FMV_REQUIRED_ERROR =
  'Valuation has no stored fair market value. A 409A cannot be signed off or '
  + 'released without a per-share fair market value recorded on the record.';

// ─── Queue ────────────────────────────────────────────────────────────────────

/**
 * Issue #1217: roles this endpoint serves, kept in ONE place.
 *
 * The route gate (routes/v1/accountantRoutes.js:14) admits
 * ['super_admin','admin','founder','accountant'], but this handler branched on
 * only `accountant` and `admin` and 403'd everything else — so `super_admin`
 * (the exact role in #1217's repro) and `founder` cleared the route and were
 * then refused from inside. Two role lists for one endpoint, disagreeing, is
 * the #1007/#1008 shape, and the symptom is a page that can never load for the
 * role looking at it.
 */
const QUEUE_READ_ROLES = new Set(['super_admin', 'superadmin', 'admin', 'founder', 'accountant']);

exports.getQueue = async (req, res) => {
  try {
    const { role, userId } = req.user;
    const { status } = req.query;

    const normalizedRole = String(role || '').toLowerCase();
    if (!QUEUE_READ_ROLES.has(normalizedRole)) {
      return res.status(403).json({
        success: false,
        error: 'Accountant, admin, founder or super_admin role required'
      });
    }

    const filter = {};
    if (status) filter.status = status;

    // Issue #1217: COMPANY SCOPE. Both surviving branches built `{}` or
    // `{ status }` with no company term, and AccountantQueue rows carry
    // `companyId` — so an `admin` saw EVERY company's 409A review queue. Since
    // #1007/#1008 `admin` is company-scoped, not platform-wide, that was a
    // cross-tenant read, and the enrichment below attaches each valuation's
    // `fairMarketValue` and `businessContext` to it. A 409A FMV is among the
    // most commercially-sensitive numbers a startup has.
    //
    // THE ACCOUNTANT EXCEPTION IS DELIBERATE. An external accountant is
    // engaged ACROSS companies, so their scope is ASSIGNMENT, not company —
    // applied below via `assignedAccountantId`, as it already was. Scoping
    // them by company would break the workflow this endpoint exists for, and
    // they typically have no companyId of their own to scope by.
    //
    // Only `super_admin` crosses companies (#1007/#1008). Narrowing it would
    // remove a legitimate platform capability, which is the mistake #1007
    // itself warns about.
    if (normalizedRole !== 'accountant' && !isPlatformRole(role)) {
      const companyId = resolveTargetCompanyId(req);
      // #970: a scope that cannot be established is DENIED, not treated as a
      // wildcard. An unscoped admin returning the whole platform is the bug.
      if (!companyId) {
        // Same response SHAPE as the success path below ({ success, data,
        // total }), so a client cannot tell "no scope" apart from "no items"
        // by the keys it gets back — and so a frontend reading `data` does not
        // silently see `undefined` and render a broken list.
        return res.json({ success: true, data: [], total: 0 });
      }
      filter.companyId = companyId;
    }

    const queueItems = await AccountantQueue.find(filter, { sort: { queuedAt: -1 } });

    // Issue #1217: the company term in the filter above is NOT the boundary.
    // ZeroDB substring-matches JSON string fields on reads (#979), so a filter
    // for 'ainative-studio' also returns 'ainative-studio-team' rows — both
    // are live tenants here. The exact in-memory comparison is what enforces
    // it.
    const companyScoped = filter.companyId
      ? (queueItems || []).filter(q => String(q?.companyId ?? '') === String(filter.companyId))
      : (queueItems || []);

    // For accountants, filter to their items + unassigned
    const filtered = normalizedRole === 'accountant'
      ? companyScoped.filter(q => !q.assignedAccountantId || q.assignedAccountantId === userId)
      : companyScoped;

    // Enrich with basic valuation info
    const enriched = await Promise.all(filtered.map(async (item) => {
      let valuation = null;
      try {
        valuation = await Valuation409A.findOne({ valuationId: item.valuationId });
        if (!valuation) valuation = await Valuation409A.findOne({ row_id: item.valuationId });
      } catch {}
      return {
        ...item,
        valuation: valuation ? {
          valuationId: valuation.valuationId || valuation.row_id,
          companyId: valuation.companyId,
          status: valuation.status,
          aiStatus: valuation.aiStatus,
          fairMarketValue: valuation.fairMarketValue,
          businessContext: valuation.businessContext,
          createdAt: valuation.createdAt
        } : null
      };
    }));

    res.json({ success: true, data: enriched, total: enriched.length });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getQueueItem = async (req, res) => {
  try {
    const { queueId } = req.params;
    const item = await AccountantQueue.findOne({ queueId });
    if (!item) return res.status(404).json({ success: false, error: 'Queue item not found' });

    // Issue #1089: this had no role or company narrowing at all, while its own
    // sibling getQueue does both — it 403s any role that is not accountant or
    // admin, and confines an accountant to their own assigned plus unassigned
    // items. The route, however, admits `founder` to BOTH. So a founder was
    // refused the list and granted any single item by id: the
    // list-fixed/by-ID-missed asymmetry in its sharpest form, where two
    // endpoints over the same data disagree about who may read it.
    //
    // The queue is a MARKETPLACE, which is why this is not a plain company
    // check. Accountants legitimately review 409A valuations across tenants,
    // and getQueue deliberately scopes them by ASSIGNMENT rather than company.
    // Imposing company scope on an accountant here would break legitimate
    // access — the taxDocumentController/SPV.js trap, where narrowing removed
    // the path a role was relying on. So this mirrors the sibling's rule rather
    // than inventing a second one:
    //
    //   - platform roles: everything;
    //   - accountant: their own assigned items, plus unassigned ones they
    //     could claim;
    //   - anyone else, founder included: only their own company's item.
    //
    // 404 rather than 403 throughout, identical to the genuinely-missing case
    // above, so queue ids cannot be enumerated across tenants.
    const role = String(req.user?.role || '').toLowerCase();
    const notFound = () =>
      res.status(404).json({ success: false, error: 'Queue item not found' });

    if (!isPlatformRole(req.user?.role)) {
      if (role === 'accountant') {
        const assignee = item.assignedAccountantId;
        const mine = !assignee || assignee === (req.user?.userId || req.user?.id);
        if (!mine) return notFound();
      } else {
        // Tenancy that cannot be established is denied, not assumed (#970),
        // and equality is asserted rather than trusted (#875).
        const callerCompanyId = req.user?.companyId;
        if (!callerCompanyId || !item.companyId ||
            String(item.companyId) !== String(callerCompanyId)) {
          return notFound();
        }
      }
    }

    let valuation = await Valuation409A.findOne({ valuationId: item.valuationId });
    if (!valuation) valuation = await Valuation409A.findOne({ row_id: item.valuationId });

    res.json({ success: true, data: { ...item, valuation } });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.claimQueueItem = async (req, res) => {
  try {
    const { queueId } = req.params;
    const { userId } = req.user;

    const item = await AccountantQueue.findOne({ queueId });
    if (!item) return res.status(404).json({ success: false, error: 'Queue item not found' });

    // Issue #1997: this handler had NO ownership check, so any company's
    // `admin` could claim another tenant's 409A review item. The 409 below is
    // a RACE guard, not an authz guard — it passes for any UNASSIGNED item,
    // another company's included.
    //
    // This is verbatim the gap #1441 fixed at `adminAssignQueueItem` ("this
    // write had NO ownership check at all, so any company's `admin` could
    // reassign another tenant's 409A review queue item"). That sweep fixed the
    // admin-assign path and left this one, which reaches the SAME mutation on
    // the SAME table through a route that admits plain `admin`. Since
    // #1007/#1008 `admin` is company-scoped — `PLATFORM_ROLES` is
    // `{superadmin, super_admin}` — this was a genuine crossing.
    //
    // THE SECOND WRITE IS THE ONE THAT MATTERS. Below, the valuation row is
    // also stamped with `assignedAccountantId`, which redirects which
    // accountant is attached to another company's 409A — and the review fee
    // pays out against that assignment (#1912's surface), so the crossing
    // moved money, not just visibility. The guard goes HERE, before either
    // write, rather than once per write: #1202 is this repo's case for a
    // mutation whose only protection sits somewhere above it.
    //
    // THE ACCOUNTANT EXCEPTION IS DELIBERATE, and is why this is not a bare
    // `companyId` equality check. An external accountant is engaged ACROSS
    // companies — that is the workflow this endpoint exists for — and
    // typically carries no `companyId` of their own, so a company comparison
    // would refuse every claim and break the feature. Their scope is
    // ASSIGNMENT, enforced by the 409 below, exactly as `getQueue` scopes them
    // by `assignedAccountantId` rather than by company (#1217).
    const normalizedRole = String(req.user?.role || '').toLowerCase();
    if (normalizedRole !== 'accountant' && !assertCompanyOwnership(req, res, item)) return;

    if (item.assignedAccountantId && item.assignedAccountantId !== userId) {
      return res.status(409).json({ success: false, error: 'This item is already claimed by another accountant' });
    }

    const now = new Date().toISOString();
    await AccountantQueue.updateOne({ queueId }, {
      $set: { assignedAccountantId: userId, assignedAt: now, status: 'assigned', updatedAt: now }
    });

    // Also stamp the valuation
    let val = await Valuation409A.findOne({ valuationId: item.valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: item.valuationId });
    if (val) {
      const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
      await Valuation409A.updateOne(fk, { $set: { assignedAccountantId: userId, assignedAccountantAt: now } });
    }

    res.json({ success: true, message: 'Queue item claimed' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.startReview = async (req, res) => {
  try {
    const { queueId } = req.params;
    const { userId } = req.user;
    const now = new Date().toISOString();

    const item = await AccountantQueue.findOne({ queueId });
    if (!item) return res.status(404).json({ success: false, error: 'Queue item not found' });

    // Issue #1997: the single condition here carried TWO defects, failing in
    // opposite directions.
    //
    //     if (item.assignedAccountantId !== userId && req.user.role !== 'admin')
    //
    // 1. NO COMPANY TERM, so the `admin` branch was an unconditional
    //    cross-tenant bypass: a Company-A `admin` is not the assignee but IS
    //    an admin, so they advanced Company-B's item to `in_review`.
    // 2. The bare-string `!== 'admin'` is the inverted comparison #1441's own
    //    comment names as the defect it fixed elsewhere in this same file, and
    //    that #1826 found a ~3x-stale ledger for. It REFUSED a genuine
    //    `super_admin`, whose role is not the string `admin`.
    //
    // Replaced rather than supplemented. Keeping the bare comparison alongside
    // an ownership check would leave defect 2 live and leave the string in a
    // file that has now been swept for it twice. `isPlatformRole` normalises
    // casing (#1007), which the bare `!==` could not.
    //
    // Order matters: ASSIGNMENT is checked first so the pre-existing "Not
    // assigned to you" 403 still reaches an accountant who holds no claim,
    // then tenancy. An accountant is exempt from the company check for the
    // same reason as in `claimQueueItem` — engaged across companies, no
    // companyId of their own — but is NOT exempt from the assignment rule.
    const normalizedRole = String(req.user?.role || '').toLowerCase();
    if (!isPlatformRole(req.user?.role)) {
      if (normalizedRole === 'accountant') {
        if (item.assignedAccountantId !== userId) {
          return res.status(403).json({ success: false, error: 'Not assigned to you' });
        }
      } else if (!assertCompanyOwnership(req, res, item)) {
        return;
      }
    }

    await AccountantQueue.updateOne({ queueId }, {
      $set: { status: 'in_review', reviewStartedAt: now, updatedAt: now }
    });

    res.json({ success: true, message: 'Review started' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Annotations ──────────────────────────────────────────────────────────────

exports.addAnnotation = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { section, comment } = req.body;
    const { userId } = req.user;

    if (!section || !comment) {
      return res.status(400).json({ success: false, error: 'section and comment are required' });
    }

    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!assertCompanyOwnership(req, res, val)) return;

    const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
    const existing = val.accountantReview || { annotations: [], changeRequests: [], overallNotes: '' };
    const annotations = existing.annotations || [];

    const newAnnotation = {
      annotationId: uuidv4(),
      section,
      comment,
      createdBy: userId,
      createdAt: new Date().toISOString(),
      resolved: false,
      resolvedAt: null
    };
    annotations.push(newAnnotation);

    await Valuation409A.updateOne(fk, {
      $set: { accountantReview: { ...existing, annotations }, updatedAt: new Date().toISOString() }
    });

    res.json({ success: true, data: newAnnotation });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.resolveAnnotation = async (req, res) => {
  try {
    const { valuationId, annotationId } = req.params;

    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!assertCompanyOwnership(req, res, val)) return;

    const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
    const review = val.accountantReview || { annotations: [], changeRequests: [] };
    const annotations = (review.annotations || []).map(a =>
      a.annotationId === annotationId
        ? { ...a, resolved: true, resolvedAt: new Date().toISOString() }
        : a
    );

    await Valuation409A.updateOne(fk, {
      $set: { accountantReview: { ...review, annotations }, updatedAt: new Date().toISOString() }
    });

    res.json({ success: true, message: 'Annotation resolved' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Approve & Sign Off ───────────────────────────────────────────────────────

exports.approveAndSign = async (req, res) => {
  try {
    const { valuationId } = req.params;
    const { overallNotes, confirmApproval } = req.body;
    const { userId, email, role } = req.user;

    if (!confirmApproval) {
      return res.status(400).json({ success: false, error: 'confirmApproval must be true to sign off' });
    }
    if (role !== 'accountant' && role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Accountant role required' });
    }

    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!assertCompanyOwnership(req, res, val)) return;

    // Issue #1108: refuse to sign before building the signature record. The
    // statement below attests that the valuation "meets professional standards
    // for IRC Section 409A compliance" and stamps `fairMarketValue` into the
    // record — with the field absent that stored `undefined`, i.e. an
    // accountant's signed attestation to a number that does not exist. This is
    // the earlier of the two gates, so a record cannot reach
    // `accountant_approved` without an FMV in the first place.
    if (!hasUsableFairMarketValue(val.fairMarketValue)) {
      return res.status(400).json({ success: false, error: FMV_REQUIRED_ERROR });
    }

    const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
    const now = new Date().toISOString();

    // Create digital sign-off record
    const signatureRecord = {
      signatureId: uuidv4(),
      signedBy: userId,
      signerEmail: email,
      signerRole: role,
      signedAt: now,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      statement: 'I have reviewed this AI-generated 409A valuation report and confirm it meets professional standards for IRC Section 409A compliance.',
      valuationId: val.valuationId || valuationId,
      fairMarketValue: val.fairMarketValue
    };

    const review = val.accountantReview || { annotations: [], changeRequests: [] };

    await Valuation409A.updateOne(fk, {
      $set: {
        status: 'accountant_approved',
        accountantSignedAt: now,
        accountantSignatureRecord: signatureRecord,
        assignedAccountantId: userId,
        accountantReview: { ...review, overallNotes: overallNotes || '', completedAt: now },
        updatedAt: now
      }
    });

    // Update queue item
    const queueItem = await AccountantQueue.findOne({ valuationId: val.valuationId || valuationId });
    if (queueItem) {
      await AccountantQueue.updateOne({ queueId: queueItem.queueId }, {
        $set: { status: 'completed', completedAt: now, updatedAt: now }
      });
    }

    res.json({
      success: true,
      message: 'Valuation approved and signed. Ready for admin release.',
      data: { signatureId: signatureRecord.signatureId, signedAt: now }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.releaseToCompany = async (req, res) => {
  try {
    const { valuationId } = req.params;
    // Issue #1441: same inverted check — a genuine `super_admin` was refused
    // because a bare `!==` admits exactly one literal.
    //
    // Unlike listAccountants this handler is NOT narrowed to the platform
    // tier, because it IS company-bounded by the assertCompanyOwnership below:
    // a company `admin` releasing their OWN company's 409A is the intended
    // flow, and restricting it to super_admin would break it. So the role
    // requirement is kept and the platform tier is ADDED alongside it.
    //
    // My first attempt here dropped the role check and kept only
    // `!req.user?.companyId`, which admitted any role holding a company — a
    // widening disguised as a fix. Caught by the existing suites.
    const releaseRole = String(req.user?.role || '').toLowerCase();
    if (releaseRole !== 'admin' && !isPlatformRole(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Admin role required' });
    }

    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!assertCompanyOwnership(req, res, val)) return;
    if (val.status !== 'accountant_approved') {
      return res.status(400).json({ success: false, error: 'Valuation must be accountant_approved before release' });
    }

    // Issue #1108: the second gate. Not redundant with the one in
    // approveAndSign — records already sitting at `accountant_approved` from
    // before that check existed must not be released either, and a status can
    // be advanced by paths other than approveAndSign. Release is the point at
    // which the company and every downstream consumer start treating this as
    // the authoritative FMV, so it is the last place to refuse an empty one.
    if (!hasUsableFairMarketValue(val.fairMarketValue)) {
      return res.status(400).json({ success: false, error: FMV_REQUIRED_ERROR });
    }

    const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
    const now = new Date().toISOString();

    await Valuation409A.updateOne(fk, {
      $set: { status: 'released', releasedToCompanyAt: now, releasedBy: req.user.userId, updatedAt: now }
    });

    // Fire Stripe transfer to accountant (best-effort — do not block release)
    const queueItem = await AccountantQueue.findOne({ valuationId: val.valuationId || valuationId });
    try {
      if (queueItem?.assignedAccountantId && stripeService.isConfigured()) {
        const accountant = await User.findOne({ userId: queueItem.assignedAccountantId });
        if (accountant?.stripeConnectAccountId) {
          const stripe = stripeService.getStripe();
          const transfer = await stripe.transfers.create({
            amount: 24975,
            currency: 'usd',
            destination: accountant.stripeConnectAccountId,
            description: `409A review fee — valuation ${val.valuationId || valuationId}`,
            metadata: { valuationId: val.valuationId || valuationId, accountantUserId: queueItem.assignedAccountantId },
          });
          // Log the transfer
          const TransferLog = require('../models/TransferLog');
          await TransferLog.create({
            transferId: uuidv4(),
            valuationId: val.valuationId || valuationId,
            queueId: queueItem.queueId,
            accountantUserId: queueItem.assignedAccountantId,
            stripeTransferId: transfer.id,
            amount: 24975,
            currency: 'usd',
            status: 'pending',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      }
    } catch (transferErr) {
      console.warn('[Release] Stripe transfer failed:', transferErr.message);
    }

    // Email the requesting user (best-effort)
    try {
      const requester = await User.findOne({ userId: val.requestedBy });
      if (requester?.email) {
        await emailService.sendReportReleased({
          to: requester.email,
          companyId: val.companyId,
          valuationId: val.valuationId || valuationId,
          fmv: val.fairMarketValue,
          signedBy: val.accountantSignatureRecord?.signerEmail,
        });
      }
    } catch (emailErr) {
      console.warn('[Release] Email notification failed:', emailErr.message);
    }

    res.json({ success: true, message: 'Valuation released to company dashboard' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Stats ────────────────────────────────────────────────────────────────────

exports.getStats = async (req, res) => {
  try {
    const { userId, role } = req.user;
    const normalizedRole = String(role || '').toLowerCase();
    const filter = normalizedRole === 'accountant' ? { assignedAccountantId: userId } : {};

    // Issue #1997: the non-accountant branch was a bare `{}` with no company
    // term, so an `admin` or `founder` received PLATFORM-WIDE counts — how
    // many 409As are in flight for every tenant on the platform. Its sibling
    // `getQueue` was given a company scope AND a fail-closed branch in #1217;
    // this handler received neither, which is #1089's "list-fixed,
    // by-ID-missed" asymmetry showing up a third time on this same table.
    //
    // Same three-way split as `getQueue`, for the same reasons: only
    // `super_admin` crosses companies (#1007/#1008); an external accountant is
    // scoped by ASSIGNMENT rather than company, already applied above; every
    // other role is company-scoped.
    let scopeCompanyId = null;
    if (normalizedRole !== 'accountant' && !isPlatformRole(role)) {
      scopeCompanyId = resolveTargetCompanyId(req);
      // #970: a scope that cannot be established is DENIED, not treated as a
      // wildcard. An unscoped admin counting the whole platform is the bug.
      //
      // Zeros rather than a 4xx, matching the SHAPE `getQueue` returns for the
      // same case, so a client cannot tell "no scope" from "no items" by the
      // keys it gets back and a frontend reading `data.totalInQueue` does not
      // see `undefined`.
      if (!scopeCompanyId) {
        return res.json({
          success: true,
          data: {
            totalInQueue: 0,
            unassigned: 0,
            assigned: 0,
            inReview: 0,
            completed: 0,
            byStatus: {}
          }
        });
      }
      filter.companyId = scopeCompanyId;
    }

    const queueItems = await AccountantQueue.find(filter);

    // Issue #1997: the company term in the filter above is NOT the boundary.
    // ZeroDB substring-matches JSON string fields on reads (#979), so a filter
    // for 'ainative-studio' also returns 'ainative-studio-team' rows — both
    // are live tenants here. The exact in-memory comparison is what enforces
    // it, exactly as `getQueue` does after its own filtered read.
    const all = scopeCompanyId
      ? (queueItems || []).filter(q => String(q?.companyId ?? '') === String(scopeCompanyId))
      : (queueItems || []);

    const byStatus = {};
    for (const item of all) {
      byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    }

    res.json({
      success: true,
      data: {
        totalInQueue: all.length,
        unassigned: byStatus.unassigned || 0,
        assigned: byStatus.assigned || 0,
        inReview: byStatus.in_review || 0,
        completed: byStatus.completed || 0,
        byStatus
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Stripe Connect Payout Onboarding ────────────────────────────────────────

/**
 * Who may view/start payout onboarding. Must track the route-level gate
 * (routes/v1/accountantRoutes.js) and the frontend's ALLOWED_ROLES
 * (app/(dashboard)/accountant/page.jsx) exactly -- this controller used to
 * re-check with its own narrower, independently-maintained list
 * ('accountant'/'admin' only), so a super_admin or founder passed the route
 * middleware and the frontend's own page gate, then was silently 403'd here.
 */
const CONNECT_ONBOARDING_ROLES = new Set(['accountant', 'admin', 'super_admin', 'founder']);

exports.createConnectOnboardingLink = async (req, res) => {
  try {
    const { userId, email, role } = req.user;
    if (!CONNECT_ONBOARDING_ROLES.has(role)) {
      return res.status(403).json({ success: false, error: 'Accountant role required' });
    }

    if (!stripeService.isConfigured()) {
      return res.status(503).json({ success: false, error: 'Stripe not configured' });
    }

    const stripe = stripeService.getStripe();
    const frontendUrl = process.env.FRONTEND_URL || 'https://opencapstack.com';

    // Find or create Stripe Connect Express account for this accountant
    let user = await User.findOne({ userId });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    let stripeAccountId = user.stripeConnectAccountId;

    if (!stripeAccountId) {
      const account = await stripe.accounts.create({
        type: 'express',
        email,
        capabilities: { transfers: { requested: true } },
        metadata: { userId },
      });
      stripeAccountId = account.id;
      const fk = user.userId ? { userId: user.userId } : { row_id: user.row_id };
      await User.updateOne(fk, { $set: { stripeConnectAccountId: stripeAccountId, updatedAt: new Date().toISOString() } });
    }

    const accountLink = await stripe.accountLinks.create({
      account: stripeAccountId,
      refresh_url: `${frontendUrl}/accountant?connect=refresh`,
      return_url: `${frontendUrl}/accountant?connect=success`,
      type: 'account_onboarding',
    });

    res.json({ success: true, url: accountLink.url });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.getConnectStatus = async (req, res) => {
  try {
    const { userId, role } = req.user;
    if (!CONNECT_ONBOARDING_ROLES.has(role)) {
      return res.status(403).json({ success: false, error: 'Accountant role required' });
    }

    const user = await User.findOne({ userId });
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const stripeAccountId = user.stripeConnectAccountId;

    if (!stripeAccountId) {
      return res.json({ success: true, data: { connected: false, chargesEnabled: false, payoutsEnabled: false } });
    }

    if (!stripeService.isConfigured()) {
      return res.json({ success: true, data: { connected: true, chargesEnabled: false, payoutsEnabled: false, stripeAccountId } });
    }

    const stripe = stripeService.getStripe();
    const account = await stripe.accounts.retrieve(stripeAccountId);

    res.json({
      success: true,
      data: {
        connected: true,
        chargesEnabled: account.charges_enabled,
        payoutsEnabled: account.payouts_enabled,
        stripeAccountId,
        detailsSubmitted: account.details_submitted,
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Admin: List Accountants ──────────────────────────────────────────────────

exports.listAccountants = async (req, res) => {
  try {
    // Issue #1441 (second half): this read `req.user.role !== 'admin'`, which
    // was wrong in BOTH directions — the same shape fixed in #1118/#1181/#1191.
    // A bare `!==` admits exactly one literal, so a genuine `super_admin` was
    // REFUSED, while a company-scoped `admin` (#1007/#1008) was admitted to a
    // list spanning every tenant's accountants. `isPlatformRole` fixes both
    // halves and normalises casing, so a stored 'Super_Admin' is not silently
    // denied (#1252). It also tolerates an absent `req.user`, which the bare
    // property read would have thrown a TypeError on.
    if (!isPlatformRole(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Platform administrator access required' });
    }

    const accountants = await User.find({ role: 'accountant' });

    // Issue #1441 (first half): the raw User rows went straight to the client.
    // models/User.js declares `password` (a bcrypt hash), `passwordResetToken`
    // and `passwordResetExpires` as plain fields on the same row, and
    // `inviteToken` — an unauthenticated account-takeover credential — lives
    // there too. `User.toJSON` exists precisely to be the ONE place this is
    // stripped (its own doc comment cites #922/#937 and the three-sanitiser
    // drift it resolved), and this handler never called it.
    res.json({
      success: true,
      data: (accountants || []).map((a) => User.toJSON(a)).filter(Boolean),
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Transfer History ────────────────────────────────────────────────────────

exports.getTransferHistory = async (req, res) => {
  try {
    const TransferLog = require('../models/TransferLog');
    const { userId, role } = req.user;
    const filter = role === 'admin' ? {} : { accountantUserId: userId };
    const logs = await TransferLog.find(filter, { sort: { createdAt: -1 } });
    res.json({ success: true, data: logs });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Admin: Manual Queue Assignment ─────────────────────────────────────────

exports.adminCreateQueueItem = async (req, res) => {
  try {
    const { valuationId, priority } = req.body;
    if (!valuationId) {
      return res.status(400).json({ success: false, error: 'valuationId is required' });
    }

    const item = await AccountantQueue.create({
      valuationId,
      // Issue #1126: the body value won, so a queue item could be filed
      // against another company's valuation.
      companyId: resolveTargetCompanyId(req),
      priority: priority || 'normal',
      status: 'unassigned',
      createdBy: req.user.userId
    });

    res.status(201).json({ success: true, data: item });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

exports.adminAssignQueueItem = async (req, res) => {
  try {
    // Issue #1441, found while sweeping this file for the filed handler's two
    // defects: the same inverted `!== 'admin'` check, refusing a genuine
    // super_admin while admitting any company's admin.
    if (!isPlatformRole(req.user?.role)) {
      return res.status(403).json({ success: false, error: 'Platform administrator access required' });
    }

    const { queueId } = req.params;
    const { accountantUserId } = req.body;

    if (!accountantUserId) {
      return res.status(400).json({ success: false, error: 'accountantUserId required' });
    }

    const item = await AccountantQueue.findOne({ queueId });
    if (!item) {
      return res.status(404).json({ success: false, error: 'Queue item not found' });
    }

    // And a second, worse gap at the same site: this write had NO ownership
    // check at all, so any company's `admin` could reassign another tenant's
    // 409A review queue item — redirecting whose accountant sees that
    // company's valuation. Now that the gate above is platform-only this is
    // unreachable by a company admin, but the check is added anyway rather
    // than relying on the gate alone: #1202 is the cautionary case in this
    // repo for a write whose only protection is a guard somewhere above it.
    if (!assertCompanyOwnership(req, res, item)) return;

    const now = new Date().toISOString();
    await AccountantQueue.updateOne({ queueId }, {
      $set: {
        assignedAccountantId: accountantUserId,
        assignedAt: now,
        status: 'assigned',
        updatedAt: now
      }
    });

    res.json({ success: true, message: 'Queue item assigned' });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// ─── Payment Intent for 409A Review (Stripe Link / Payment Element) ──────────

exports.createReviewPaymentIntent = async (req, res) => {
  try {
    const { valuationId } = req.body;
    if (!valuationId) {
      return res.status(400).json({ success: false, error: 'valuationId is required' });
    }

    // Issue #1223: this read `const reviewAmount = amount || 99900` from
    // req.body, so a caller paid whatever they sent — `{ amount: 1 }` bought a
    // $999 409A review for one cent.
    //
    // VALUE TAMPERING, not cross-tenant access, and self-legitimising in the
    // same way as #1197's forged principal: the PaymentIntent produced is
    // genuine, succeeds, carries correct metadata, and the accountant's Connect
    // split below is computed from the tampered figure. No ownership check
    // would catch it, because ownership is not what is wrong.
    //
    // The client value is IGNORED rather than validated against a range. A
    // range check invites "which ranges?" and leaves the field looking
    // meaningful; for a price the platform sets there is nothing to negotiate.
    // Ignored rather than rejected so an existing client sending the correct
    // figure does not start failing — the same call as #1197's profile fields.
    //
    // The price comes from config/pricing.js rather than a literal here,
    // because 99900 was already duplicated in valuation409AController. Two
    // copies of a price can drift, and a caller charged one figure while the
    // invoice says another is worse than either number being wrong.
    const reviewAmount = VALUATION_409A_REVIEW_CENTS;

    // Issue #1223 (second gap, not in the report — found by asking what else
    // in this handler trusts the request). Nothing verified that `valuationId`
    // belongs to the caller's company, yet the metadata below stamps
    // `req.user.companyId` onto the resulting PaymentIntent. So a caller could
    // create a payment against ANOTHER company's valuation and have it
    // recorded as their own — which both attaches a real charge to a valuation
    // they have no claim on and mis-attributes it in Stripe's records, where
    // reconciliation then disagrees with the cap table.
    //
    // `valuationId` is unique and UUID-generated (`val_${uuidv4()}`, and
    // declared unique on Valuation409A), so this is not guessable at scale —
    // it needs a leaked or shared id. Worth fixing anyway: ids appear in URLs,
    // exports and support threads, and "hard to guess" is not an access
    // control.
    const valuation = await Valuation409A.findOne({ valuationId })
      || await Valuation409A.findOne({ row_id: valuationId });
    if (!valuation) {
      return res.status(404).json({ success: false, error: 'Valuation not found' });
    }
    if (!isPlatformRole(req.user?.role)) {
      const callerCompanyId = req.user?.companyId;
      // Tenancy that cannot be established is denied, not assumed (#970), and
      // equality is asserted rather than trusted from a filter (#875).
      if (!callerCompanyId || !valuation.companyId ||
          String(valuation.companyId) !== String(callerCompanyId)) {
        // 404, matching the genuinely-missing case, so valuation ids cannot be
        // probed for existence across tenants.
        return res.status(404).json({ success: false, error: 'Valuation not found' });
      }
    }

    // Find the assigned accountant's Stripe Connect account for split payments
    //
    // Issue #1912: this read `accountant.stripeAccountId`, a field that is
    // NEVER written to a User row anywhere in the repo. The field that IS
    // written is `stripeConnectAccountId`, written 240 lines up in this same
    // file:
    //
    //   :573  await User.updateOne(fk, { $set: { stripeConnectAccountId: stripeAccountId, ... } });
    //
    // Four reads in this controller spell it correctly and this one did not:
    //
    //   :462  if (accountant?.stripeConnectAccountId)            releaseToCompany
    //   :467  destination: accountant.stripeConnectAccountId
    //   :562  let stripeAccountId = user.stripeConnectAccountId
    //   :599  const stripeAccountId = user.stripeConnectAccountId
    //
    // The last two are why the mistake looked right: they read the row
    // correctly and assign it to a LOCAL VARIABLE named `stripeAccountId`.
    // Here the local variable's name was read back off the row.
    //
    // CONSEQUENCE: `connectedAccountId` stayed null, so
    // `stripeService.createPaymentIntent` never set
    // `transfer_data.destination` (services/stripeService.js:204-206), and the
    // entire 409A review charge settled to the platform account. The
    // accountant who performed the review was paid nothing through this path.
    //
    // Silent in three layers, which is why monitoring could not see it: the
    // presence check below makes an absent field indistinguishable from "has
    // not onboarded to Connect yet" (a real state this is right to tolerate),
    // the catch swallows anything else, and the endpoint returns 200 with a
    // valid clientSecret either way. The payment worked — it went to the wrong
    // place. Same shape as #1748's silent no-ops, applied to money.
    //
    // The presence check and the catch are both KEPT deliberately: an
    // accountant who has not onboarded must still be able to take the
    // customer's payment, and a queue read failure must not block it. Only the
    // field name changes.
    let connectedAccountId = null;
    try {
      const queueItems = await AccountantQueue.find({ valuationId });
      const assignedItem = queueItems.find(q => q.assignedAccountantId);
      if (assignedItem) {
        const accountant = await User.findOne({ userId: assignedItem.assignedAccountantId });
        if (accountant?.stripeConnectAccountId) {
          connectedAccountId = accountant.stripeConnectAccountId;
        }
      }
    } catch { /* proceed without connected account */ }

    const paymentIntent = await stripeService.createPaymentIntent({
      amount: reviewAmount,
      currency: PLATFORM_CURRENCY,
      description: `409A Valuation Review — ${valuationId}`,
      metadata: {
        valuationId,
        companyId: req.user.companyId,
        type: '409a_review'
      },
      connectedAccountId
    });

    res.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      amount: reviewAmount,
      paymentIntentId: paymentIntent.id
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};
