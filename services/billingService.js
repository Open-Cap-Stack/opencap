/**
 * Billing Service
 * Issue #201: Enhance Billing Dashboard APIs
 *
 * Business logic for billing management including:
 * - Current plan retrieval
 * - Usage metrics aggregation
 * - Invoice management
 * - Payment history
 * - Plan upgrade/downgrade
 */

const databaseAdapter = require('./databaseAdapter');
const stripeService = require('./stripeService');
const { v4: uuidv4 } = require('uuid');
// Issue #1377: resourceCompanyId reads tenancy under every known spelling,
// which the document quota needs because Document is written with both
// `companyId` and `ownerCompany`.
const { COMPANY_ID_ALIASES, resourceCompanyId } = require('../middleware/companyScope');
const { numericField } = require('../utils/numericField');
// Issue #1949: one definition of "is this plan capped?". The five metric blocks
// below each tested `plan.limits.X === -1`, and `'-1' === -1` is false for every
// stored plan (the sentinel round-trips out of ZeroDB as a string), so the
// unlimited branch was unreachable and `percentUsed` divided by a negative.
const { usageMetric } = require('../utils/planLimit');
// Issue #1991: `findOne` defaults no sort order, and `companyId` is NOT unique
// on `subscriptions` (only `subscriptionId` is) — so every "find the active
// subscription" read below took an ARBITRARY one of a company's rows, including
// the three that then upgrade, downgrade or CANCEL it in Stripe. See
// utils/activeSubscription.js for why this needs a status RANK applied
// in-process and not merely a `sort` option.
const { findCurrentSubscription } = require('../utils/activeSubscription');

// Status transition map for invoices
const statusTransitions = {
  draft: ['sent', 'void'],
  sent: ['paid', 'overdue', 'void'],
  overdue: ['paid', 'void'],
  paid: ['refunded'],
  void: [],
  refunded: []
};

/**
 * Issue #1629: the id a billing row is addressed by.
 *
 * Eleven writes in this file passed `x._id` to `findByIdAndUpdate` on a row
 * read back through `databaseAdapter` — and `_id` does not exist on such a row.
 * The adapter's unwrap attaches `row_id`, never `_id` (#1178):
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * `PaymentMethod` and `Subscription` are both created through
 * `databaseAdapter.create` (see addPaymentMethod and syncSubscriptionFromStripe
 * below, and subscriptionService), so these rows genuinely have no `_id` — it
 * is not a "some rows carry it" situation.
 *
 * Every one of those eleven writes therefore THREW, because #818 made
 * `findByIdAndUpdate` refuse a falsy id after `undefined` reaching the filter
 * let a single call update every row in a table (the post-filter reads an
 * undefined value as "match everything"). So #818's guard is the reason this
 * was a crash rather than silent data destruction; the defect left was the
 * caller passing the wrong field.
 *
 * The reachable failures were ordinary: adding a card when one is already
 * default, choosing a different default card, and subscription
 * upgrade/downgrade. The last is the worst, because the Stripe call happens
 * BEFORE the local write — a throw there leaves Stripe and OpenCap disagreeing
 * about what the customer is subscribed to.
 *
 * WHY A HELPER RATHER THAN ELEVEN EDITS. This file already had the correct
 * expression at one site (`doc.row_id || doc._id || doc.id || doc.documentId`
 * in the usage counter) and did not use it anywhere else. One resolver used
 * once out of twelve is precisely the #984/#1148 drift this codebase keeps
 * paying for, and it is how eleven copies of a bug accumulate behind a correct
 * one.
 *
 * `row_id` is preferred because it is the real ZeroDB column and the key
 * `_resolveById` tries first; `_id` is kept for model-created rows (which do
 * carry it), and the business-id fallbacks mean a caller holding the id the API
 * handed out still resolves (#964).
 *
 * @param {Object} row - a row from databaseAdapter, or a model document
 * @returns {string|undefined} the id to address it by
 */
const billingRowKey = (row) => (
  row?.row_id
  ?? row?._id
  ?? row?.id
  ?? row?.subscriptionId
  ?? row?.invoiceId
  ?? row?.paymentMethodId
);

/**
 * Resolve a Stripe Subscription's current billing period.
 *
 * Issue #2367: the pinned API version (2026-01-28.clover, confirmed against
 * node_modules/stripe/types/*.d.ts) moved current_period_start/end off the
 * top-level Subscription object onto subscription.items.data[] — a bare
 * `stripeSub.current_period_start` is `undefined` there, and
 * `new Date(undefined * 1000).toISOString()` throws `RangeError: Invalid
 * time value`, failing every subscription sync.
 *
 * Order: the current API version's real location (items.data[0]) first,
 * then the deprecated top-level fields (a webhook payload signed under an
 * older configured API version could still carry them), then the
 * previously-stored value on an update (never invent a date), then null for
 * a brand-new row with no signal at all — never throw.
 * @param {Object} stripeSub - Stripe Subscription object
 * @param {Object|null} existing - the local Subscription row, if one exists
 * @returns {{currentPeriodStart: string|null, currentPeriodEnd: string|null}}
 */
function resolveSubscriptionPeriod(stripeSub, existing) {
  const item = stripeSub.items?.data?.[0];
  const start = item?.current_period_start ?? stripeSub.current_period_start;
  const end = item?.current_period_end ?? stripeSub.current_period_end;

  return {
    currentPeriodStart: typeof start === 'number'
      ? new Date(start * 1000).toISOString()
      : (existing?.currentPeriodStart ?? null),
    currentPeriodEnd: typeof end === 'number'
      ? new Date(end * 1000).toISOString()
      : (existing?.currentPeriodEnd ?? null),
  };
}

/**
 * Resolve an invoice's total tax amount (in major currency units).
 *
 * Issue #2367: the pinned API version removed the flat Invoice.tax number —
 * confirmed absent in node_modules/stripe/types/Invoices.d.ts — replacing it
 * with a structured total_taxes array, each entry carrying its own `amount`
 * (in cents). A bare `stripeInvoice.tax` is now always undefined, so the old
 * `(stripeInvoice.tax || 0) / 100` silently recorded 0 tax on every invoice
 * rather than throwing — summing total_taxes[].amount is the real value.
 * @param {Object} stripeInvoice - Stripe Invoice object
 * @returns {number} total tax in major currency units (e.g. dollars)
 */
function resolveInvoiceTaxAmount(stripeInvoice) {
  if (Array.isArray(stripeInvoice.total_taxes)) {
    const totalCents = stripeInvoice.total_taxes.reduce((sum, t) => sum + (t?.amount || 0), 0);
    return totalCents / 100;
  }
  return (stripeInvoice.tax || 0) / 100;
}

class BillingService {
  /**
   * Get current plan for a company
   * @param {string} companyId - Company ID
   * @returns {Object|null} Current plan details or null
   */
  static async getCurrentPlan(companyId) {
    if (!companyId) {
      throw new Error('companyId is required');
    }

    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      return null;
    }

    // Get plan details
    const plan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: subscription.planId
    });

    // Calculate days remaining
    let daysRemaining = null;
    if (subscription.currentPeriodEnd) {
      const now = new Date();
      const end = new Date(subscription.currentPeriodEnd);
      daysRemaining = Math.max(0, Math.ceil((end - now) / (1000 * 60 * 60 * 24)));
    }

    return {
      subscription,
      plan,
      isActive: subscription.status === 'active' || subscription.status === 'trialing',
      daysRemaining
    };
  }

  /**
   * Get usage metrics for a company
   * @param {string} companyId - Company ID
   * @returns {Object} Usage metrics
   */
  static async getUsageMetrics(companyId) {
    if (!companyId) {
      throw new Error('companyId is required');
    }

    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      throw new Error('No active subscription');
    }

    // Get plan limits
    const plan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: subscription.planId
    });

    if (!plan || !plan.limits) {
      throw new Error('Plan configuration error');
    }

    // Count current usage
    //
    // Issue #2005: `stakeholders` is a SHARED physical table. The adapter maps
    // both `'Stakeholder'` and `'Investor'` onto it (databaseAdapter.js:928/951,
    // #1626/#1302) and applies NO row-type predicate anywhere — the only two
    // `_type` mentions in that file are comments inside `_modelToTableName`
    // explaining the discriminator it then does not apply. So
    // `count('Stakeholder', { companyId })` returned stakeholders + investors,
    // and this dashboard showed a 5-seat customer with 3 stakeholders and 3
    // investors as 6 of 5 — 120% of a limit they are comfortably inside.
    //
    // THE SIBLING LINE BELOW WAS ALREADY AUDITED, which is what made this one
    // read as covered. #1377 fixed the `Document` count in this same function
    // (filtered on a field models/Document.js does not declare, so it was
    // always 0) and left a long docblock on tenancy spellings and no-OR
    // unions directly beneath this untouched line. #1949 then edited this
    // function again for the `-1` sentinel. Three careful passes, none asking
    // what KIND of row the stakeholder count counts — the false-clean shape
    // #1894 records and #1990 repeats at the other call site.
    //
    // THE PREDICATE IS EXCLUSION-OF-INVESTORS, and the obvious alternative is
    // wrong. `Stakeholder.countDocuments` counts through `Stakeholder.find`,
    // which post-filters on `stakeholderId` PRESENCE — right for resolving a
    // row to read or mutate (#1626/#1658) but not a census. A row predating
    // the discriminator carries NEITHER key field, is a real stakeholder in
    // production, and gets dropped: that UNDERCOUNTS, which is fail-open and
    // strictly worse than the over-count being fixed. A count and a lookup
    // want different predicates on a shared table. (#1990 found this via a
    // control test rather than by reasoning; recorded here so it is not
    // rediscovered a third time.)
    //
    // `isInvestorRow` is imported rather than reimplemented — #1626 records it
    // and `isStakeholderRow` as the same idea written twice already, #1894
    // exported it for exactly this, and #984/#1148 are the standing lesson
    // about a rule with more than one definition.
    //
    // COST, stated rather than hidden: `count` used `countOnly: true`, a
    // server-side total with no row transfer; this fetches rows, because the
    // predicate cannot be expressed server-side — ZeroDB cannot filter inside
    // `row_data` (ZeroDBModel.js:59), the reason this family post-filters in
    // memory at all. Accepted because `stakeholders` is cap-table sized and
    // this read carries the caller's own companyId, so no cross-tenant result
    // set is materialised — the same line #1377's union draws below.
    //
    // `User` keeps the adapter count: no second model declares `users`.
    // Verified exhaustively rather than assumed — across all 65 model names
    // reached through the adapter, `stakeholders` is the ONLY aliased table.
    const { isInvestorRow } = require('../models/Investor');
    const stakeholderRows = await databaseAdapter.find('Stakeholder', { companyId });
    const stakeholderCount = (Array.isArray(stakeholderRows) ? stakeholderRows : []).filter(
      (row) => !isInvestorRow(row)
    ).length;

    const userCount = await databaseAdapter.count('User', { companyId });

    // Issue #1377: this counted `Document` filtered on `{ companyId }`, a field
    // models/Document.js does not declare — it declares `ownerCompany` (line
    // 47). The count was therefore ALWAYS 0, so every plan's document limit
    // silently never enforced. A billing-integrity bug, not a cosmetic one.
    //
    // Cannot be fixed by swapping the key. Document tenancy is written under
    // BOTH spellings into the same `documents` table —
    // controllers/documentController.js:211 writes `companyId`,
    // controllers/clerkyIntegrationController.js:217 writes `ownerCompany` —
    // and ZeroDB supports only basic equality, no OR. Counting on either single
    // field would UNDERCOUNT, which for a quota means the limit still
    // under-enforces, merely less visibly than returning 0.
    //
    // So: one SCOPED query per spelling, unioned and de-duplicated — the same
    // shape exportDocuments now uses, and the one databaseAdapter._resolveById
    // already uses for this no-OR limitation. Deliberately NOT an unfiltered
    // read-and-filter (which is what documentController.getDocumentAnalytics
    // does): every query here carries the caller's own companyId, so no
    // cross-tenant result set is ever materialised just to count rows.
    const [docsByCompanyId, docsByOwnerCompany] = await Promise.all([
      databaseAdapter.find('Document', { companyId }),
      databaseAdapter.find('Document', { ownerCompany: companyId }),
    ]);

    const countedDocIds = new Set();
    const documentCount = [
      ...(docsByCompanyId || []),
      ...(docsByOwnerCompany || []),
    ].filter((doc) => {
      // Re-check in JS: ZeroDB substring-matches string fields (#979), so one
      // company's id being a prefix of another's would otherwise inflate this
      // count with the longer company's documents — and an inflated quota
      // wrongly BLOCKS a paying customer, the opposite failure to the one
      // being fixed.
      if (resourceCompanyId(doc) !== companyId) return false;
      const key = doc.row_id || doc._id || doc.id || doc.documentId;
      if (key && countedDocIds.has(key)) return false;
      if (key) countedDocIds.add(key);
      return true;
    }).length;

    // Build usage metrics
    const metrics = {};

    // Stakeholders
    metrics.stakeholders = usageMetric(stakeholderCount, plan.limits.stakeholders);

    // Documents
    metrics.documents = usageMetric(documentCount, plan.limits.documents);

    // Users
    metrics.users = usageMetric(userCount, plan.limits.users);

    // API calls (placeholder - would need actual tracking)
    if (plan.limits.apiCallsPerMonth) {
      metrics.apiCalls = usageMetric(0, plan.limits.apiCallsPerMonth);
    }

    // Storage (placeholder - would need actual calculation)
    if (plan.limits.storageGB) {
      metrics.storage = usageMetric(0, plan.limits.storageGB, { unit: 'GB' });
    }

    return metrics;
  }

  /**
   * Create a new invoice
   * @param {Object} data - Invoice data
   * @returns {Object} Created invoice
   */
  static async createInvoice(data) {
    if (!data.companyId) {
      throw new Error('companyId is required');
    }
    if (!data.amount && data.amount !== 0) {
      throw new Error('amount is required');
    }
    if (data.amount < 0) {
      throw new Error('amount must be positive');
    }

    // Issue #2374 (prep for #2370): a manually-created invoice goes through
    // the same flag as the Stripe-webhook path. There is no Stripe event id
    // for a manual create, so a fresh UUID is minted as the idempotencyKey
    // -- unlike the webhook path, a manual create has no natural "same
    // request delivered twice" to dedupe, so a per-call key is correct here
    // (it still satisfies the client's idempotency CONTRACT; it just never
    // collides for this caller).
    const ainativeInvoicing = require('../config/ainativeInvoicing');
    if (ainativeInvoicing.isAinativeInvoicingEnabled()) {
      const ainativeInvoicingClient = require('./ainativeInvoicingClient');
      return ainativeInvoicingClient.createInvoice({
        companyId: data.companyId,
        idempotencyKey: uuidv4(),
        currency: data.currency || 'USD',
        lineItems: data.lineItems || [],
        subtotal: data.subtotal || data.amount,
        taxAmount: data.taxAmount || 0,
        discountAmount: data.discountAmount || 0,
        total: data.total || data.amount,
        billingDetails: data.billingDetails || null,
        dueDate: data.dueDate || this._calculateDueDate(),
        notes: data.notes || '',
        source: { type: 'manual' },
      });
    }

    // Generate invoice ID and number
    const invoiceId = `INV-${uuidv4().slice(0, 8).toUpperCase()}`;

    // Generate invoice number (YYYYMM-XXXX format)
    const now = new Date();
    const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
    const count = await databaseAdapter.count('Invoice', {
      invoiceNumber: { $regex: `^${yearMonth}-` }
    });
    const invoiceNumber = `${yearMonth}-${String(count + 1).padStart(4, '0')}`;

    const invoice = await databaseAdapter.create('Invoice', {
      invoiceId,
      invoiceNumber,
      companyId: data.companyId,
      subscriptionId: data.subscriptionId,
      status: 'draft',
      currency: data.currency || 'USD',
      lineItems: data.lineItems || [],
      subtotal: data.subtotal || data.amount,
      taxAmount: data.taxAmount || 0,
      discountAmount: data.discountAmount || 0,
      total: data.total || data.amount,
      amount: data.amount,
      amountDue: data.total || data.amount,
      billingDetails: data.billingDetails,
      issueDate: data.issueDate || new Date(),
      dueDate: data.dueDate || this._calculateDueDate(),
      notes: data.notes,
      metadata: data.metadata,
      createdBy: data.createdBy
    });

    return invoice;
  }

  /**
   * Get invoices for a company with pagination and filtering
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Object} Paginated invoices
   */
  static async getInvoices(companyId, options = {}) {
    const { page = 1, limit = 10, status, startDate, endDate } = options;

    const query = { companyId };

    if (status) {
      query.status = status;
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        query.createdAt.$gte = new Date(startDate);
      }
      if (endDate) {
        query.createdAt.$lte = new Date(endDate);
      }
    }

    const skip = (page - 1) * limit;

    const invoices = await databaseAdapter.find('Invoice', query, {
      sort: { createdAt: -1 },
      skip,
      limit
    });

    const datedCount = await databaseAdapter.count('Invoice', query);

    // Issue #1676 residual: invoices written before #1680 carry no
    // `createdAt`, so the range above can never match them. Find them by
    // `issueDate` and append them AFTER the dated rows, the same place the
    // local comparator puts a row with no sort key (#1676 part 4). Every dated
    // invoice was written after every legacy one, so this is also the true
    // newest-first order.
    const legacy = (startDate || endDate)
      ? await this._findLegacyInvoicesByIssueDate(companyId, { status, startDate, endDate })
      : [];

    const pageRows = Array.isArray(invoices) ? invoices : [];
    let pageInvoices = invoices;
    if (legacy.length > 0) {
      const legacyStart = Math.max(0, skip - (Number(datedCount) || 0));
      const room = Math.max(0, limit - pageRows.length);
      pageInvoices = pageRows.concat(legacy.slice(legacyStart, legacyStart + room));
    }

    const totalCount = (Number(datedCount) || 0) + legacy.length;
    const totalPages = Math.ceil(totalCount / limit);

    // Issue #2374 (prep for #2370): behind the default-off flag, invoices
    // created through the AINative invoicing service are read and merged in
    // too (#2370 decision 3: read both local and AINative-sourced invoices,
    // never migrate existing ones). KNOWN LIMITATION while this stays
    // behind an off-by-default flag with no real caller yet: this merges
    // the AINative page onto the END of the local page rather than
    // interleaving both sources by date across pages — exact at single-page
    // scale (the only scale this flag has today), but a company with enough
    // invoices from BOTH sources to span multiple pages could see one
    // source's invoices out of date order across a page boundary. Revisit
    // once core#12737 exists and real traffic through this flag is
    // possible.
    const ainativeInvoicing = require('../config/ainativeInvoicing');
    if (ainativeInvoicing.isAinativeInvoicingEnabled()) {
      const ainativeInvoicingClient = require('./ainativeInvoicingClient');
      const ainativeResult = await ainativeInvoicingClient.listInvoices({ companyId, page, limit, status });
      return {
        invoices: pageInvoices.concat(ainativeResult.invoices || []),
        totalCount: totalCount + (ainativeResult.total || 0),
        currentPage: page,
        totalPages: Math.ceil((totalCount + (ainativeResult.total || 0)) / limit),
      };
    }

    return {
      invoices: pageInvoices,
      totalCount,
      currentPage: page,
      totalPages
    };
  }

  /**
   * Issue #1676 residual: invoices with NO `createdAt` whose `issueDate` is in
   * the requested range, newest first.
   *
   * Both Invoice writers (`createInvoice` and the Stripe `invoice.paid`
   * handler) always set `issueDate`, defaulting to the creation time, so it is
   * the honest proxy for a legacy row. Nothing is backfilled.
   *
   * Same constraints as the email_tracking legacy sweep (PR #2143):
   *   - no `$or` / `$exists` on the wire: neither matcher implements them
   *     (#2017), so the pass reads `{ companyId, issueDate: range }` only;
   *   - the remote read path does not verify range operators (#1823), so the
   *     range, the exact tenant, the status and the absence of `createdAt` are
   *     all re-checked here;
   *   - a row that HAS `createdAt` is never taken from this pass: for it
   *     `createdAt` is authoritative and the primary pass already decided.
   *
   * @private
   */
  static async _findLegacyInvoicesByIssueDate(companyId, { status, startDate, endDate }) {
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;
    const startMs = startDate ? new Date(startDate).getTime() : -Infinity;
    const endMs = endDate ? new Date(endDate).getTime() : Infinity;

    const issueDateRange = {};
    if (startDate) issueDateRange.$gte = new Date(startDate);
    if (endDate) issueDateRange.$lte = new Date(endDate);
    const query = { companyId, issueDate: issueDateRange };
    if (status) query.status = status;

    const isBlank = (v) => v === undefined || v === null || v === '';
    const issuedMs = (row) => (isBlank(row.issueDate) ? NaN : new Date(row.issueDate).getTime());

    const found = new Map();
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await databaseAdapter.find('Invoice', query, {
        limit: PAGE_SIZE,
        skip: page * PAGE_SIZE
      });
      if (!Array.isArray(rows) || rows.length === 0) break;

      for (const row of rows) {
        if (!row || !isBlank(row.createdAt)) continue;
        if (String(row.companyId) !== String(companyId)) continue;
        if (status && row.status !== status) continue;
        const ms = issuedMs(row);
        if (!Number.isFinite(ms) || ms < startMs || ms > endMs) continue;
        found.set(String(row.row_id || row.invoiceId), row);
      }
      if (rows.length < PAGE_SIZE) break;
      if (page === MAX_PAGES - 1) {
        console.warn('[Invoice #1676] legacy issueDate pass hit its page cap; '
          + 'older legacy invoices are omitted from this range', { pages: MAX_PAGES });
      }
    }

    return [...found.values()].sort((a, b) => issuedMs(b) - issuedMs(a));
  }

  /**
   * Get invoice by ID
   * @param {string} invoiceId - Invoice ID
   * @param {string} companyId - Company ID for validation
   * @returns {Object} Invoice
   */
  static async getInvoiceById(invoiceId, companyId) {
    const invoice = await databaseAdapter.findOne('Invoice', { invoiceId });

    if (invoice) {
      if (invoice.companyId !== companyId) {
        throw new Error('Invoice not found');
      }
      return invoice;
    }

    // Issue #2374 (prep for #2370): not in the local table does not mean
    // genuinely not found -- it may be AINative-sourced (#2370 decision 3:
    // read both, don't migrate). Only checked behind the flag, so a
    // disabled integration never adds a network call to a lookup that used
    // to be purely local.
    const ainativeInvoicing = require('../config/ainativeInvoicing');
    if (ainativeInvoicing.isAinativeInvoicingEnabled()) {
      const ainativeInvoicingClient = require('./ainativeInvoicingClient');
      const ainativeInvoice = await ainativeInvoicingClient.getInvoice({ invoiceId, companyId });
      if (ainativeInvoice) return ainativeInvoice;
    }

    throw new Error('Invoice not found');
  }

  /**
   * Generate PDF for an invoice
   * @param {string} invoiceId - Invoice ID
   * @param {string} companyId - Company ID for validation
   * @returns {Object} PDF buffer and filename
   */
  static async generateInvoicePDF(invoiceId, companyId) {
    const invoice = await this.getInvoiceById(invoiceId, companyId);

    // Issue #2374 (prep for #2370), decision 2: an AINative-sourced invoice
    // is fetched and proxied here, server-side -- raw bytes only, nothing
    // downstream (the controller, the HTTP response) can ever hand a URL to
    // a browser. getInvoiceById above has already re-confirmed this invoice
    // belongs to `companyId`.
    //
    // Review of #2375: getInvoiceById's result no longer carries pdfUrl
    // (listInvoices()/getInvoice() strip it before returning, so the
    // controller's `{ invoice }` JSON response can't leak it either), so
    // "AINative-sourced" is no longer determined by that field's presence.
    // Checked the OTHER way instead: a local Invoice row either exists for
    // this id or it does not -- that fact does not depend on anything the
    // client returns at all.
    const localInvoice = await databaseAdapter.findOne('Invoice', { invoiceId });
    if (!localInvoice) {
      const ainativeInvoicingClient = require('./ainativeInvoicingClient');
      return ainativeInvoicingClient.downloadInvoicePdf({ invoiceId, companyId });
    }

    // Try to load pdfkit
    let PDFDocument;
    try {
      PDFDocument = require('pdfkit');
    } catch (err) {
      throw new Error('PDF generation not available');
    }

    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument();
        const chunks = [];

        doc.on('data', chunk => chunks.push(chunk));
        doc.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            buffer,
            filename: `invoice-${invoiceId}.pdf`
          });
        });
        doc.on('error', reject);

        // Add invoice header
        doc.fontSize(20).text('INVOICE', { align: 'center' });
        doc.moveDown();

        // Invoice details
        doc.fontSize(12);
        doc.text(`Invoice Number: ${invoice.invoiceNumber}`);
        doc.text(`Invoice ID: ${invoice.invoiceId}`);
        doc.text(`Issue Date: ${new Date(invoice.issueDate).toLocaleDateString()}`);
        doc.text(`Due Date: ${new Date(invoice.dueDate).toLocaleDateString()}`);
        doc.text(`Status: ${invoice.status.toUpperCase()}`);
        doc.moveDown();

        // Billing details
        if (invoice.billingDetails) {
          doc.text('Bill To:', { underline: true });
          if (invoice.billingDetails.name) doc.text(invoice.billingDetails.name);
          if (invoice.billingDetails.company) doc.text(invoice.billingDetails.company);
          if (invoice.billingDetails.email) doc.text(invoice.billingDetails.email);
          if (invoice.billingDetails.address) {
            const addr = invoice.billingDetails.address;
            if (addr.line1) doc.text(addr.line1);
            if (addr.line2) doc.text(addr.line2);
            if (addr.city || addr.state || addr.postalCode) {
              doc.text(`${addr.city || ''}, ${addr.state || ''} ${addr.postalCode || ''}`);
            }
            if (addr.country) doc.text(addr.country);
          }
          doc.moveDown();
        }

        /**
         * Issue #2024: every stored amount is coerced before it is formatted.
         *
         * `.toFixed(2)` was called straight on `invoice.subtotal`,
         * `invoice.taxAmount`, `invoice.discountAmount` and `invoice.total`.
         * models/Invoice.js:54-57 declares all four `type: 'number'`, and
         * ZeroDB returns declared-numeric fields as STRINGS — a string has no
         * `.toFixed`, so this threw
         *
         *   TypeError: invoice.subtotal.toFixed is not a function
         *
         * `generateInvoicePDF` rejected and
         * GET /api/v1/billing/invoices/:id/download returned 500 for EVERY real
         * stored invoice. Not a wrong number: a total outage of the billing
         * document a customer or their accountant needs for bookkeeping.
         *
         * The `> 0` guards did NOT contain it. `"0" > 0` is false, so a
         * string-zero tax merely skipped its line — but `subtotal` and `total`
         * are unguarded, so the throw was unconditional.
         *
         * The two `> 0` guards are coerced as well, and that part is
         * DEFENSIVE CONSISTENCY RATHER THAN A FIX — stated plainly so nobody
         * later reads it as load-bearing. `string > 0` coerces in JS, so no
         * stored value distinguishes the two forms; I checked, across "0",
         * "0.00", "825", "-100", "", " ", "0.4" and "1e-9", and the guard
         * agrees with its coerced form on every one. Mutation-testing confirms
         * it: reverting only the guards leaves all 12 tests green.
         *
         * It is still worth doing, because leaving one half of a pair
         * uncoerced is exactly how the two-sided defects in #1987 and #2001
         * arose — but it buys consistency here, not a behaviour change, and
         * the test suite deliberately does not pretend to cover it.
         *
         * A NEW SUB-FAMILY of #1811's string-numeric problem, worth naming:
         * this shape does not produce a plausible wrong number, it THROWS. No
         * static guard sees it — numericAccumulationLedger's grammar is `+=`
         * and `reduce(acc + …)`, so a method call on a stored field falls
         * outside it entirely (not even one of its four documented blind
         * spots), and undeclaredFieldReadLedger requires a zero-producing
         * arithmetic or comparison context. Coverage is therefore behavioural,
         * in tests/security/invoicePdfNumericCoercion.test.js.
         *
         * The repo was swept for this shape before scoping the fix: 16 other
         * `x.y.toFixed(` sites exist and every one operates on a
         * locally-computed ratio, metric or score rather than a stored row
         * (financialAnalyticsService ratios, alertService and
         * zerodbMonitoringService metrics, documentAnalysisService sentiment,
         * databaseMetricsService rates). Those are genuinely safe and are
         * deliberately left alone rather than widened into churn.
         */
        const money = (v) => numericField(v).toFixed(2);

        // Line items
        if (invoice.lineItems && invoice.lineItems.length > 0) {
          doc.text('Items:', { underline: true });
          invoice.lineItems.forEach(item => {
            // Issue #2024: formatted rather than interpolated raw. These did
            // not throw (template interpolation stringifies) but they printed
            // whatever precision the store happened to keep — `$10000` rather
            // than `$10000.00` — on a document a customer reads.
            doc.text(
              `${item.description} - Qty: ${numericField(item.quantity)} `
              + `x $${money(item.unitPrice)} = $${money(item.amount)}`
            );
          });
          doc.moveDown();
        }

        // Totals
        doc.text(`Subtotal: $${money(invoice.subtotal)}`);
        if (numericField(invoice.taxAmount) > 0) {
          doc.text(`Tax: $${money(invoice.taxAmount)}`);
        }
        if (numericField(invoice.discountAmount) > 0) {
          doc.text(`Discount: -$${money(invoice.discountAmount)}`);
        }
        doc.fontSize(14).text(`Total: $${money(invoice.total)}`, { bold: true });

        if (invoice.status === 'paid') {
          doc.moveDown();
          doc.fontSize(16).text('PAID', { align: 'center' });
        }

        doc.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Update an invoice
   * @param {string} invoiceId - Invoice ID
   * @param {string} companyId - Company ID for validation
   * @param {Object} updates - Update data
   * @returns {Object} Updated invoice
   */
  static async updateInvoice(invoiceId, companyId, updates) {
    const invoice = await databaseAdapter.findOne('Invoice', { invoiceId });

    if (!invoice) {
      throw new Error('Invoice not found');
    }

    if (invoice.companyId !== companyId) {
      throw new Error('Invoice not found');
    }

    // Issue #1211: `updates` reached the write with companyId intact, so a
    // caller could move an invoice they own to another company — the ownership
    // check three lines up answers "may you edit this", never "may you change
    // whose it is".
    //
    // Enforced HERE rather than in the controller because the service is the
    // enforcement point: any other caller — a billing job, a webhook handler,
    // a future route — would walk past a controller-only strip (#973).
    //
    // An invoice is also the record you least want reassignable: moving one
    // changes who is billed, and the resulting row is internally consistent
    // afterwards, so reconciliation cannot tell it was moved.
    // Uses the shared stripTenancyFields rather than inline deletes: it strips
    // the whole COMPANY_ID_ALIASES list, because resourceCompanyId READS any of
    // those spellings and writing any one retenants the row. An inline
    // `companyId` delete would have left ownerCompany writable.
    //
    // The service has no req.user, so the caller's tier is passed in by the
    // controller as part of `updates`' provenance — here the company match
    // above has already established the caller's relationship to the invoice,
    // so stripping unconditionally is correct: a platform operator moving an
    // invoice between tenants should use a route built for that, not a
    // general-purpose update.
    for (const field of COMPANY_ID_ALIASES) delete updates[field];
    delete updates._id;
    delete updates.row_id;
    delete updates.invoiceId;

    /**
     * Issue #1574: a paid invoice is immutable APART FROM its status
     * transition — and the transition may not smuggle other fields along with
     * it.
     *
     * This read `if (invoice.status === 'paid' && !updates.status)`, which says
     * "a paid invoice is immutable UNLESS you also send a status". Adding a
     * `status` field disarmed the guard and the ENTIRE `updates` object was
     * then written, so `{ status: 'refunded', amount: 999999 }` silently
     * rewrote the settled amount. Measured, not inferred: the honest payload
     * was refused and the one that matters was allowed.
     *
     * A guard a caller disarms by ADDING a field is the #1565 shape. The fix
     * is to narrow what a status-bearing payload may carry rather than to
     * re-check the status and keep writing everything: on a settled financial
     * record, the question is not "did you declare a transition" but "is a
     * transition ALL you are doing".
     *
     * So for a paid invoice, only the status key survives. `paid -> refunded`
     * stays possible — it is a real business operation and the transition map
     * permits exactly it — while amount, dates, line items and currency are
     * dropped. They are dropped rather than rejected because a client echoing
     * the whole record back (the common edit-form shape) would otherwise be
     * unable to refund at all; the subsequent transition check still refuses
     * an illegitimate target status.
     */
    if (invoice.status === 'paid') {
      const attempted = Object.keys(updates);
      const nonStatus = attempted.filter((k) => k !== 'status');

      if (!updates.status) {
        throw new Error('Cannot update paid invoice');
      }

      if (nonStatus.length > 0) {
        // Logged rather than silently discarded: an attempt to rewrite a
        // settled figure is worth a trace even when it is refused, and a
        // legitimate client echoing unchanged fields produces the same line
        // harmlessly.
        console.warn(
          `[#1574] Paid invoice ${invoice.invoiceId || invoice._id}: ignoring `
          + `non-status fields in update (${nonStatus.join(', ')}); only a status `
          + 'transition is permitted on a settled invoice.'
        );
        updates = { status: updates.status };
      }
    }

    // Validate status transition if status is being changed
    if (updates.status && updates.status !== invoice.status) {
      const validTransitions = statusTransitions[invoice.status];
      if (!validTransitions || !validTransitions.includes(updates.status)) {
        throw new Error('Invalid status transition');
      }
    }

    const updatedInvoice = await databaseAdapter.findByIdAndUpdate(
      'Invoice',
      billingRowKey(invoice),
      updates,
      { new: true }
    );

    return updatedInvoice;
  }

  /**
   * Get payment history for a company
   * @param {string} companyId - Company ID
   * @param {Object} options - Query options
   * @returns {Object} Payment history with summary
   */
  static async getPaymentHistory(companyId, options = {}) {
    const { page = 1, limit = 10, startDate, endDate } = options;

    const query = { companyId };

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        query.createdAt.$gte = new Date(startDate);
      }
      if (endDate) {
        query.createdAt.$lte = new Date(endDate);
      }
    }

    const skip = (page - 1) * limit;

    const payments = await databaseAdapter.find('Payment', query, {
      sort: { createdAt: -1 },
      skip,
      limit
    });

    const totalCount = await databaseAdapter.count('Payment', query);
    const totalPages = Math.ceil(totalCount / limit);

    // Calculate summary
    let totalPaid = 0;
    let totalRefunded = 0;

    payments.forEach(payment => {
      if (payment.status === 'succeeded') {
        // Issue #1941: ZeroDB returns declared numeric fields as strings for
        // real rows (#1220). `totalPaid`/`totalRefunded` start as JS numbers,
        // but `+=` against a string operand concatenates, and once the
        // accumulator itself turns into a string every later `+=` concatenates
        // too — same shape #1901/#1939 fixed one service over.
        totalPaid += numericField(payment.amount);
        totalRefunded += numericField(payment.refundedAmount);
      }
    });

    return {
      payments,
      totalCount,
      currentPage: page,
      totalPages,
      summary: {
        totalPaid,
        totalRefunded,
        netAmount: totalPaid - totalRefunded
      }
    };
  }

  /**
   * Get payment methods for a company
   * @param {string} companyId - Company ID
   * @returns {Array} Payment methods
   */
  static async getPaymentMethods(companyId) {
    return await databaseAdapter.find('PaymentMethod', {
      customerId: companyId,
      status: 'active'
    }, {
      sort: { isDefault: -1, createdAt: -1 }
    });
  }

  /**
   * Add a payment method
   * @param {string} companyId - Company ID
   * @param {Object} data - Payment method data
   * @returns {Object} Created payment method
   */
  static async addPaymentMethod(companyId, data) {
    if (!data.last4) {
      throw new Error('last4 is required');
    }

    const methodId = `PM-${uuidv4().slice(0, 8).toUpperCase()}`;

    // Check if this should be the default
    const existingMethods = await databaseAdapter.find('PaymentMethod', {
      customerId: companyId,
      status: 'active'
    });

    const isDefault = existingMethods.length === 0 || data.isDefault;

    // If setting as default, unset other defaults
    if (isDefault && existingMethods.length > 0) {
      for (const method of existingMethods) {
        if (method.isDefault) {
          await databaseAdapter.findByIdAndUpdate('PaymentMethod', billingRowKey(method), {
            isDefault: false
          });
        }
      }
    }

    return await databaseAdapter.create('PaymentMethod', {
      methodId,
      customerId: companyId,
      type: data.type || 'card',
      last4: data.last4,
      brand: data.brand || 'unknown',
      expiryMonth: data.expiryMonth,
      expiryYear: data.expiryYear,
      isDefault,
      status: 'active',
      billingDetails: data.billingDetails,
      metadata: data.metadata
    });
  }

  /**
   * Remove a payment method
   * @param {string} companyId - Company ID
   * @param {string} methodId - Payment method ID
   * @returns {Object} Result
   */
  static async removePaymentMethod(companyId, methodId) {
    const method = await databaseAdapter.findOne('PaymentMethod', {
      methodId,
      customerId: companyId
    });

    if (!method) {
      throw new Error('Payment method not found');
    }

    await databaseAdapter.findByIdAndUpdate('PaymentMethod', billingRowKey(method), {
      status: 'inactive'
    });

    // If this was the default, set another as default
    if (method.isDefault) {
      const remaining = await databaseAdapter.find('PaymentMethod', {
        customerId: companyId,
        status: 'active'
      });

      if (remaining.length > 0) {
        // Issue #1629: 12th site, and the one a simple
        // `findByIdAndUpdate('Model', x._id` grep misses because the row is an
        // indexed expression rather than a bare identifier. Worth noting: the
        // ratchet in tests/security/billingServiceRowKey.test.js matches the
        // identifier form, so this site is pinned by the behavioural test
        // instead.
        //
        // Removing your default card left the account with NO default,
        // because this promotion write threw — so the next charge had no
        // payment method to use.
        await databaseAdapter.findByIdAndUpdate('PaymentMethod', billingRowKey(remaining[0]), {
          isDefault: true
        });
      }
    }

    return { success: true };
  }

  /**
   * Upgrade subscription plan
   * @param {string} companyId - Company ID
   * @param {string} newPlanId - New plan ID
   * @returns {Object} Upgrade result
   */
  static async upgradePlan(companyId, newPlanId) {
    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      throw new Error('No active subscription');
    }

    if (subscription.planId === newPlanId) {
      throw new Error('Already on this plan');
    }

    // Get current and new plan details
    const currentPlan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: subscription.planId
    });

    const newPlan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: newPlanId
    });

    if (!newPlan) {
      throw new Error('Plan not found');
    }

    if (!newPlan.isActive) {
      throw new Error('Plan is not active');
    }

    // If subscription is linked to Stripe, update via Stripe API
    if (subscription.stripeSubscriptionId && stripeService.isConfigured() && newPlan.stripePriceId) {
      const updatedStripeSub = await stripeService.updateSubscription(
        subscription.stripeSubscriptionId,
        { priceId: newPlan.stripePriceId }
      );

      // Sync from Stripe response to local DB
      await this._syncSubscriptionFromStripe(companyId, updatedStripeSub);

      return {
        success: true,
        stripeSubscriptionId: updatedStripeSub.id,
        previousPlan: subscription.planId,
        newPlan: newPlanId
      };
    }

    // Fallback: local-only update for non-Stripe subscriptions
    let prorationAmount = 0;
    if (currentPlan && subscription.currentPeriodEnd) {
      const now = new Date();
      const periodEnd = new Date(subscription.currentPeriodEnd);
      const daysRemaining = Math.max(0, Math.ceil((periodEnd - now) / (1000 * 60 * 60 * 24)));
      // Issue #1941: coerced for consistency, though this line was already
      // CORRECT — `-` and `/` coerce their operands, and `+` is the only
      // arithmetic operator that concatenates instead. Noted rather than left
      // bare because "the money math beside the broken money math happens to
      // be fine" is the asymmetry that makes this family hard to review.
      const dailyDiff = (numericField(newPlan.price) - numericField(currentPlan.price)) / 30;
      prorationAmount = Math.max(0, dailyDiff * daysRemaining);
    }

    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      billingRowKey(subscription),
      {
        planId: newPlanId,
        stripePriceId: newPlan.stripePriceId || null,
        $push: {
          history: {
            action: 'plan_changed',
            fromPlanId: subscription.planId,
            toPlanId: newPlanId,
            performedAt: new Date()
          }
        }
      },
      { new: true }
    );

    return {
      success: true,
      subscription: updatedSubscription,
      prorationAmount: Math.round(prorationAmount * 100) / 100
    };
  }

  /**
   * Downgrade subscription plan
   * @param {string} companyId - Company ID
   * @param {string} newPlanId - New plan ID
   * @returns {Object} Downgrade result
   */
  static async downgradePlan(companyId, newPlanId) {
    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      throw new Error('No active subscription');
    }

    if (subscription.planId === newPlanId) {
      throw new Error('Already on this plan');
    }

    // Get current and new plan details
    const currentPlan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: subscription.planId
    });

    const newPlan = await databaseAdapter.findOne('SubscriptionPlan', {
      planId: newPlanId
    });

    if (!newPlan) {
      throw new Error('Plan not found');
    }

    if (!newPlan.isActive) {
      throw new Error('Plan is not active');
    }

    // Validate it's actually a downgrade.
    //
    // Issue #1941, the half #1947 did not reach: both operands are `price`
    // read off a ZeroDB SubscriptionPlan row, so both can be strings, and JS
    // then compares them character by character:
    //
    //   new "19900" cur  "9900" -> false  (truth: true)  a real UPGRADE allowed
    //   new   "500" cur "1000"  -> true   (truth: false) a real downgrade refused
    //
    // So it failed both ways on real money: the first case puts a $199 plan
    // through the downgrade path, which skips proration and schedules at
    // period end, so the customer gets the upgrade without paying the
    // difference; the second refuses a legitimate $10 -> $5 downgrade with a
    // message asserting the cheaper plan costs more.
    //
    // Same two-stored-operands shape as #1892's ScheduledTrigger finding:
    // coerce both sides, never just one.
    if (numericField(newPlan.price) >= numericField(currentPlan.price)) {
      throw new Error('Cannot downgrade to a more expensive plan');
    }

    // If subscription is linked to Stripe, schedule downgrade via Stripe
    if (subscription.stripeSubscriptionId && stripeService.isConfigured() && newPlan.stripePriceId) {
      // Stripe handles proration; schedule change at period end
      const stripe = stripeService.getStripe();
      const stripeSub = await stripe.subscriptions.retrieve(subscription.stripeSubscriptionId);
      // Issue #2367: current_period_start/end live on the subscription ITEM
      // in the pinned API version, not on the Subscription object itself —
      // a bare stripeSub.current_period_start is undefined there.
      const currentItem = stripeSub.items.data[0];
      const periodStart = currentItem?.current_period_start ?? stripeSub.current_period_start;
      const periodEnd = currentItem?.current_period_end ?? stripeSub.current_period_end;

      await stripe.subscriptionSchedules.create({
        from_subscription: subscription.stripeSubscriptionId,
        phases: [
          {
            items: [{ price: currentItem.price.id, quantity: 1 }],
            start_date: periodStart,
            end_date: periodEnd
          },
          {
            items: [{ price: newPlan.stripePriceId, quantity: 1 }]
          }
        ]
      });

      // Record locally
      await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(subscription), {
        metadata: {
          ...(subscription.metadata || {}),
          scheduledDowngrade: newPlanId,
          scheduledDowngradeDate: subscription.currentPeriodEnd
        }
      });

      return {
        success: true,
        scheduledDowngrade: true,
        effectiveDate: subscription.currentPeriodEnd,
        currentPlan: subscription.planId,
        newPlan: newPlanId
      };
    }

    // Fallback: local-only scheduled downgrade
    const updatedSubscription = await databaseAdapter.findByIdAndUpdate(
      'Subscription',
      billingRowKey(subscription),
      {
        metadata: {
          ...(subscription.metadata || {}),
          scheduledDowngrade: newPlanId,
          scheduledDowngradeDate: subscription.currentPeriodEnd
        },
        $push: {
          history: {
            action: 'plan_changed',
            fromPlanId: subscription.planId,
            toPlanId: newPlanId,
            performedAt: new Date(),
            metadata: { scheduled: true }
          }
        }
      },
      { new: true }
    );

    return {
      success: true,
      scheduledDowngrade: true,
      effectiveDate: subscription.currentPeriodEnd,
      currentPlan: subscription.planId,
      newPlan: newPlanId
    };
  }

  // ============================================================
  // Stripe-Integrated Methods
  // ============================================================

  /**
   * Get or create a Stripe customer for a company
   * @param {string} companyId
   * @param {string} email
   * @param {string} name
   * @returns {Object} Stripe customer mapping
   */
  static async getOrCreateStripeCustomer(companyId, email, name) {
    if (!stripeService.isConfigured()) {
      throw new Error('Stripe is not configured');
    }

    // Check local mapping first
    const existing = await databaseAdapter.findOne('StripeCustomer', { companyId });
    if (existing) {
      return existing;
    }

    // Create in Stripe
    const stripeCustomer = await stripeService.createCustomer({
      email,
      name,
      metadata: { companyId }
    });

    // Save mapping in ZeroDB
    const mapping = await databaseAdapter.create('StripeCustomer', {
      mappingId: `scm_${uuidv4()}`,
      companyId,
      stripeCustomerId: stripeCustomer.id,
      email,
      name
    });

    return mapping;
  }

  /**
   * Create a Stripe Checkout session
   * @param {string} companyId
   * @param {string} priceId - Stripe Price ID
   * @param {string} successUrl
   * @param {string} cancelUrl
   * @param {Object} userInfo - { email, name, userId }
   * @returns {Object} { sessionId, url }
   */
  static async createCheckoutSession(companyId, priceId, successUrl, cancelUrl, userInfo = {}) {
    const customer = await this.getOrCreateStripeCustomer(
      companyId,
      userInfo.email,
      userInfo.name
    );

    const session = await stripeService.createCheckoutSession({
      customerId: customer.stripeCustomerId,
      priceId,
      successUrl,
      cancelUrl,
      metadata: {
        companyId,
        userId: userInfo.userId || ''
      }
    });

    return { sessionId: session.id, url: session.url };
  }

  /**
   * Verify and activate a checkout session
   * @param {string} sessionId - Stripe Checkout Session ID
   * @returns {Object} Subscription details
   */
  static async verifyCheckoutSession(sessionId) {
    const session = await stripeService.retrieveCheckoutSession(sessionId);

    if (session.payment_status !== 'paid') {
      throw new Error('Payment not completed');
    }

    const companyId = session.metadata?.companyId;
    if (!companyId) {
      throw new Error('Invalid session: missing companyId');
    }

    // Sync subscription from Stripe to ZeroDB
    if (session.subscription) {
      const stripeSub = typeof session.subscription === 'string'
        ? await stripeService.getSubscription(session.subscription)
        : session.subscription;

      await this._syncSubscriptionFromStripe(companyId, stripeSub);
    }

    return { success: true, companyId };
  }

  /**
   * Cancel a subscription via Stripe
   * @param {string} companyId
   * @param {boolean} atPeriodEnd
   * @returns {Object} Result
   */
  static async cancelSubscription(companyId, atPeriodEnd = true) {
    // Issue #1991: ordered + status-ranked, not an arbitrary row.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId);

    if (!subscription) {
      throw new Error('No active subscription');
    }

    // Cancel in Stripe if linked
    if (subscription.stripeSubscriptionId && stripeService.isConfigured()) {
      await stripeService.cancelSubscription(subscription.stripeSubscriptionId, { atPeriodEnd });
    }

    // Update local record
    const updateData = {
      cancelAtPeriodEnd: atPeriodEnd,
      canceledAt: new Date().toISOString()
    };
    if (!atPeriodEnd) {
      updateData.status = 'canceled';
    }

    await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(subscription), updateData);

    return { success: true, cancelAtPeriodEnd: atPeriodEnd };
  }

  /**
   * Reactivate a cancelled subscription
   * @param {string} companyId
   * @returns {Object} Result
   */
  static async reactivateSubscription(companyId) {
    // Issue #1991: `cancelAtPeriodEnd` is a STICKY boolean — a long-dead
    // cancelled row still carries it, so an unordered read could reactivate
    // that one instead of the subscription the customer just cancelled. No
    // status filter: the eligible row here is precisely one that is NOT
    // currently serving, so the rank's recency tiebreak does the work.
    const subscription = await findCurrentSubscription(databaseAdapter, companyId, {
      statuses: null,
      extraFilter: { cancelAtPeriodEnd: true },
    });

    if (!subscription) {
      throw new Error('No subscription to reactivate');
    }

    // Reactivate in Stripe if linked
    if (subscription.stripeSubscriptionId && stripeService.isConfigured()) {
      await stripeService.reactivateSubscription(subscription.stripeSubscriptionId);
    }

    await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(subscription), {
      cancelAtPeriodEnd: false,
      canceledAt: null,
      cancellationReason: null
    });

    return { success: true };
  }

  /**
   * Create a SetupIntent for adding a payment method
   * @param {string} companyId
   * @param {string} email
   * @param {string} name
   * @returns {Object} { clientSecret }
   */
  static async createSetupIntent(companyId, email, name) {
    const customer = await this.getOrCreateStripeCustomer(companyId, email, name);
    const setupIntent = await stripeService.createSetupIntent(customer.stripeCustomerId);
    return { clientSecret: setupIntent.client_secret };
  }

  /**
   * Sync a payment method from Stripe to ZeroDB
   * @param {string} companyId
   * @param {string} stripePaymentMethodId
   * @param {boolean} setAsDefault
   * @returns {Object} Payment method
   */
  static async syncPaymentMethodFromStripe(companyId, stripePaymentMethodId, setAsDefault = false) {
    if (!stripeService.isConfigured()) {
      throw new Error('Stripe is not configured');
    }

    // Lazily create the Stripe customer if one does not exist yet
    let customer = await databaseAdapter.findOne('StripeCustomer', { companyId });
    if (!customer) {
      customer = await this.getOrCreateStripeCustomer(companyId);
    }

    // Attach to customer in Stripe
    await stripeService.attachPaymentMethod(stripePaymentMethodId, customer.stripeCustomerId);

    if (setAsDefault) {
      await stripeService.setDefaultPaymentMethod(customer.stripeCustomerId, stripePaymentMethodId);
    }

    // Fetch details from Stripe
    const stripePMs = await stripeService.listPaymentMethods(customer.stripeCustomerId);
    const pm = stripePMs.data.find(p => p.id === stripePaymentMethodId);

    if (!pm) {
      throw new Error('Payment method not found in Stripe');
    }

    // Save to ZeroDB
    return await this.addPaymentMethod(companyId, {
      type: pm.type === 'card' ? 'card' : 'bank_account',
      last4: pm.card?.last4 || '0000',
      brand: pm.card?.brand || 'unknown',
      expiryMonth: pm.card?.exp_month,
      expiryYear: pm.card?.exp_year,
      isDefault: setAsDefault,
      stripePaymentMethodId: pm.id,
      billingDetails: pm.billing_details ? {
        name: pm.billing_details.name,
        email: pm.billing_details.email
      } : undefined
    });
  }

  /**
   * Remove a payment method via Stripe
   * @param {string} companyId
   * @param {string} methodId - Local payment method ID
   * @returns {Object} Result
   */
  static async removePaymentMethodViaStripe(companyId, methodId) {
    const method = await databaseAdapter.findOne('PaymentMethod', {
      methodId,
      customerId: companyId
    });

    if (!method) {
      throw new Error('Payment method not found');
    }

    // Detach from Stripe if linked
    if (method.stripePaymentMethodId && stripeService.isConfigured()) {
      await stripeService.detachPaymentMethod(method.stripePaymentMethodId);
    }

    return await this.removePaymentMethod(companyId, methodId);
  }

  /**
   * Set default payment method via Stripe
   * @param {string} companyId
   * @param {string} methodId - Local payment method ID
   * @returns {Object} Result
   */
  static async setDefaultPaymentMethod(companyId, methodId) {
    const method = await databaseAdapter.findOne('PaymentMethod', {
      methodId,
      customerId: companyId
    });

    if (!method) {
      throw new Error('Payment method not found');
    }

    // Set default in Stripe if linked
    if (method.stripePaymentMethodId && stripeService.isConfigured()) {
      const customer = await databaseAdapter.findOne('StripeCustomer', { companyId });
      if (customer) {
        await stripeService.setDefaultPaymentMethod(customer.stripeCustomerId, method.stripePaymentMethodId);
      }
    }

    // Update local records - unset others, set this one
    const allMethods = await databaseAdapter.find('PaymentMethod', {
      customerId: companyId,
      status: 'active'
    });

    for (const m of allMethods) {
      if (m.isDefault && m.methodId !== methodId) {
        await databaseAdapter.findByIdAndUpdate('PaymentMethod', billingRowKey(m), { isDefault: false });
      }
    }

    await databaseAdapter.findByIdAndUpdate('PaymentMethod', billingRowKey(method), { isDefault: true });

    return { success: true };
  }

  /**
   * Handle incoming Stripe webhook event
   * @param {Object} event - Verified Stripe event
   * @returns {Object} Processing result
   */
  static async handleWebhookEvent(event) {
    const WebhookEvent = require('../models/WebhookEvent');

    // Idempotency check
    const alreadyProcessed = await WebhookEvent.isProcessed(event.id);
    if (alreadyProcessed) {
      return { status: 'already_processed' };
    }

    // Record the event
    await WebhookEvent.recordEvent(event.id, event.type);

    try {
      switch (event.type) {
        case 'checkout.session.completed':
          await this._handleCheckoutCompleted(event.data.object);
          break;
        case 'customer.subscription.created':
        case 'customer.subscription.updated':
          await this._handleSubscriptionUpdated(event.data.object);
          break;
        case 'customer.subscription.deleted':
          await this._handleSubscriptionDeleted(event.data.object);
          break;
        case 'invoice.paid':
          await this._handleInvoicePaid(event.data.object, event.id);
          break;
        case 'invoice.payment_failed':
          await this._handleInvoicePaymentFailed(event.data.object);
          break;
        default:
          console.log(`Unhandled webhook event type: ${event.type}`);
      }

      await WebhookEvent.markProcessed(event.id);
      return { status: 'processed' };
    } catch (error) {
      await WebhookEvent.markFailed(event.id, error.message);
      throw error;
    }
  }

  // ============================================================
  // Private Stripe Sync Helpers
  // ============================================================

  /**
   * Sync a Stripe subscription to ZeroDB
   * @private
   */
  static async _syncSubscriptionFromStripe(companyId, stripeSub) {
    // Map Stripe status to local status
    const statusMap = {
      active: 'active',
      trialing: 'trialing',
      past_due: 'past_due',
      canceled: 'canceled',
      unpaid: 'past_due',
      incomplete: 'trialing',
      incomplete_expired: 'canceled',
      paused: 'paused'
    };

    const status = statusMap[stripeSub.status] || 'active';
    const priceId = stripeSub.items?.data?.[0]?.price?.id;

    // Find plan by Stripe price ID
    let plan = null;
    if (priceId) {
      plan = await databaseAdapter.findOne('SubscriptionPlan', { stripePriceId: priceId });
    }

    // Check if subscription already exists
    const existing = await databaseAdapter.findOne('Subscription', {
      stripeSubscriptionId: stripeSub.id
    });

    const periods = resolveSubscriptionPeriod(stripeSub, existing);

    const subData = {
      status,
      stripeSubscriptionId: stripeSub.id,
      stripeCustomerId: stripeSub.customer,
      stripePriceId: priceId || null,
      planId: plan?.planId || existing?.planId || 'unknown',
      currentPeriodStart: periods.currentPeriodStart,
      currentPeriodEnd: periods.currentPeriodEnd,
      cancelAtPeriodEnd: stripeSub.cancel_at_period_end || false
    };

    if (existing) {
      await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(existing), subData);
    } else {
      await databaseAdapter.create('Subscription', {
        subscriptionId: `sub_${uuidv4()}`,
        companyId,
        ...subData,
        history: [{
          action: 'created',
          toStatus: status,
          performedAt: new Date().toISOString()
        }]
      });
    }
  }

  /**
   * Handle checkout.session.completed webhook
   * @private
   */
  static async _handleCheckoutCompleted(session) {
    const companyId = session.metadata?.companyId;
    if (!companyId) return;

    // ── 409A one-time payment ────────────────────────────────────────────────
    const valuationId = session.metadata?.valuationId;
    if (valuationId && session.mode === 'payment') {
      const Valuation409A = require('../models/Valuation409A');
      let val = await Valuation409A.findOne({ valuationId });
      if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
      if (val) {
        // Retry safety (post-#2362, Stripe can now genuinely retry this
        // event): a previous delivery may have already marked this
        // valuation paid and launched the agent. Re-running the update is
        // harmless on its own, but re-sending the confirmation email and
        // re-launching the AI agent on every retry is not — so a retry of
        // an already-paid valuation is a clean no-op here.
        if (val.paymentStatus === 'paid') {
          console.log(`[Webhook] 409A valuation ${valuationId} already paid — skipping duplicate processing on retry`);
          return;
        }

        const fk = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
        const now = new Date().toISOString();

        // Mark paid. Deliberately NOT caught here: a write failure (e.g. a
        // transient ZeroDB error) must propagate to handleWebhookEvent's own
        // try/catch so the event is marked failed and Stripe retries —
        // swallowing it here previously let a genuinely paid session never
        // start its valuation, with no retry and no visible failure.
        await Valuation409A.updateOne(fk, {
          $set: {
            paymentStatus: 'paid',
            paidAt: now,
            stripeSessionId: session.id,
            status: 'ai_processing',
            aiStatus: 'researching',
            updatedAt: now
          }
        });

        const resolvedId = val.valuationId || valuationId;

        // Send payment confirmation email to the requesting user's email
        // (best-effort — don't throw if email fails; the payment is already
        // durably recorded above, so a retry from here on is the
        // already-paid no-op branch, not a duplicate email).
        try {
          const User = require('../models/User');
          const user = await User.findOne({ userId: val.requestedBy });
          if (user?.email) {
            const emailSvc = require('./valuation409AEmailService');
            await emailSvc.sendPaymentConfirmed({
              to: user.email,
              companyId: val.companyId,
              valuationId: resolvedId,
            });
          }
        } catch (emailErr) {
          console.warn('[409A webhook] Email send failed:', emailErr.message);
        }

        // Fire AI agent asynchronously
        const { runValuationAgent } = require('./valuation409AAgentService');
        runValuationAgent(resolvedId).catch(err =>
          console.error(`[409A webhook] Agent failed for ${resolvedId}:`, err.message)
        );

        console.log(`[Webhook] 409A payment confirmed, AI started for ${resolvedId}`);
        return; // done — skip subscription sync
      }
    }
    // ── Subscription checkout (existing path) ────────────────────────────────
    if (session.subscription) {
      const stripeSub = await stripeService.getSubscription(session.subscription);
      await this._syncSubscriptionFromStripe(companyId, stripeSub);
    }
  }

  /**
   * Handle customer.subscription.updated webhook
   * @private
   */
  static async _handleSubscriptionUpdated(stripeSub) {
    // Find company by Stripe customer ID
    const customerMapping = await databaseAdapter.findOne('StripeCustomer', {
      stripeCustomerId: stripeSub.customer
    });

    if (!customerMapping) {
      console.warn(`No company mapping found for Stripe customer: ${stripeSub.customer}`);
      return;
    }

    await this._syncSubscriptionFromStripe(customerMapping.companyId, stripeSub);
  }

  /**
   * Handle customer.subscription.deleted webhook
   * @private
   */
  static async _handleSubscriptionDeleted(stripeSub) {
    const existing = await databaseAdapter.findOne('Subscription', {
      stripeSubscriptionId: stripeSub.id
    });

    if (existing) {
      await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(existing), {
        status: 'canceled',
        canceledAt: new Date().toISOString()
      });
    }
  }

  /**
   * Handle invoice.paid webhook
   * @private
   */
  static async _handleInvoicePaid(stripeInvoice, stripeEventId) {
    const customerMapping = await databaseAdapter.findOne('StripeCustomer', {
      stripeCustomerId: stripeInvoice.customer
    });

    if (!customerMapping) return;

    // Issue #2374 (prep for #2370): behind a default-off flag, a new
    // invoice is created through the AINative invoicing service instead of
    // the local Invoice table. The Stripe EVENT id is the idempotencyKey
    // (#2370 decision 1) -- a retried delivery of the SAME event resolves to
    // the SAME invoice there, which is what makes "a payment closes exactly
    // one invoice, also when Stripe repeats an event" hold without a second
    // dedup layer here. Existing local Invoice rows are read unchanged
    // regardless of this flag (#2370 decision 3: read both, don't migrate)
    // -- this branch only concerns NEW invoices from this point forward.
    const ainativeInvoicing = require('../config/ainativeInvoicing');
    if (ainativeInvoicing.isAinativeInvoicingEnabled()) {
      const ainativeInvoicingClient = require('./ainativeInvoicingClient');
      await ainativeInvoicingClient.createInvoice({
        companyId: customerMapping.companyId,
        idempotencyKey: stripeEventId,
        currency: (stripeInvoice.currency || 'usd').toUpperCase(),
        subtotal: (stripeInvoice.subtotal || 0) / 100,
        taxAmount: resolveInvoiceTaxAmount(stripeInvoice),
        total: (stripeInvoice.total || 0) / 100,
        dueDate: stripeInvoice.due_date
          ? new Date(stripeInvoice.due_date * 1000).toISOString()
          : null,
        source: { type: 'stripe_payment', stripePaymentIntentId: stripeInvoice.payment_intent || null },
      });
      return;
    }

    // Check if we already have this invoice
    const existing = await databaseAdapter.findOne('Invoice', {
      stripeInvoiceId: stripeInvoice.id
    });

    if (existing) {
      await databaseAdapter.findByIdAndUpdate('Invoice', billingRowKey(existing), {
        status: 'paid',
        paidAt: new Date().toISOString(),
        amountPaid: stripeInvoice.amount_paid / 100,
        amountDue: 0,
        hostedInvoiceUrl: stripeInvoice.hosted_invoice_url
      });
    } else {
      // Create new invoice record from Stripe data
      const invoiceId = `INV-${uuidv4().slice(0, 8).toUpperCase()}`;
      const now = new Date();
      const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
      const count = await databaseAdapter.count('Invoice', {});
      const invoiceNumber = `${yearMonth}-${String(count + 1).padStart(4, '0')}`;

      await databaseAdapter.create('Invoice', {
        invoiceId,
        invoiceNumber,
        companyId: customerMapping.companyId,
        stripeInvoiceId: stripeInvoice.id,
        hostedInvoiceUrl: stripeInvoice.hosted_invoice_url,
        status: 'paid',
        currency: (stripeInvoice.currency || 'usd').toUpperCase(),
        subtotal: (stripeInvoice.subtotal || 0) / 100,
        total: (stripeInvoice.total || 0) / 100,
        amount: (stripeInvoice.amount_paid || 0) / 100,
        amountPaid: (stripeInvoice.amount_paid || 0) / 100,
        amountDue: 0,
        taxAmount: resolveInvoiceTaxAmount(stripeInvoice),
        paidAt: new Date().toISOString(),
        issueDate: new Date().toISOString(),
        dueDate: stripeInvoice.due_date
          ? new Date(stripeInvoice.due_date * 1000).toISOString()
          : new Date().toISOString()
      });
    }
  }

  /**
   * Handle invoice.payment_failed webhook
   * @private
   */
  static async _handleInvoicePaymentFailed(stripeInvoice) {
    const customerMapping = await databaseAdapter.findOne('StripeCustomer', {
      stripeCustomerId: stripeInvoice.customer
    });

    if (!customerMapping) return;

    // Issue #1991: a FOURTEENTH site, and a wrong-row WRITE — a Stripe payment
    // failure marked an ARBITRARY one of the company's active subscriptions
    // `past_due`. Found by grepping the file after fixing the thirteen the
    // audit named, which is why the sweep is by file rather than by list.
    //
    // Still resolved by companyId rather than by `stripeInvoice.subscription`:
    // narrowing it to the invoice's own subscription id would be more precise
    // but is a BEHAVIOUR change (that field is nullable on one-off invoices,
    // where today's code still flips the company's live subscription). Ordering
    // the existing read is the fix for #1991; retargeting it is a separate
    // decision for whoever owns the webhook semantics.
    const subscription = await findCurrentSubscription(
      databaseAdapter,
      customerMapping.companyId
    );

    if (subscription) {
      await databaseAdapter.findByIdAndUpdate('Subscription', billingRowKey(subscription), {
        status: 'past_due'
      });
    }
  }

  /**
   * Calculate due date (30 days from now)
   * @private
   */
  static _calculateDueDate() {
    const date = new Date();
    date.setDate(date.getDate() + 30);
    return date;
  }
}

module.exports = BillingService;
