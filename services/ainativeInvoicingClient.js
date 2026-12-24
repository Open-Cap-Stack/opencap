'use strict';

/**
 * AINative invoicing client — issue #2374, prep for #2370.
 *
 * MOCK. Core's invoicing route (core#12737) does not exist yet. Every
 * function here implements the exact request/response shape posted on #2370
 * so the rest of OpenCapStack (the webhook handler, the manual-create route,
 * the read paths) can be built and tested against a stable interface now.
 * Swapping this for a real HTTP client later should require no change to any
 * caller — only this file's internals.
 *
 * Callers MUST check config/ainativeInvoicing.js's isAinativeInvoicingEnabled()
 * before calling anything here — this module does not check the flag itself,
 * so a caller that forgets the check would still reach a mock, not a real
 * route, which could mask the omission. The flag lives at the call site, not
 * here, so it stays visible in a diff review.
 *
 * In-memory store only. Restarts the process = empty. That is fine for a
 * flag that defaults off and backs no real caller yet; it is NOT a
 * substitute for core's own persistence once the real route exists.
 */

const { v4: uuidv4 } = require('uuid');

/**
 * True for as long as this module is the in-memory mock. config's
 * isAinativeInvoicingEnabled() reads this to refuse enabling the flag in
 * production while it is true — a paid invoice written to this in-memory
 * store would be silently lost at the next process restart, which is a
 * real-money correctness bug, not a cosmetic one. Flip to false (delete
 * this export, or set it false) only when this file is swapped for a real
 * HTTP client against core#12737.
 */
const IS_MOCK = true;

/** @type {Map<string, object>} invoiceId -> invoice record */
const invoicesById = new Map();
/** @type {Map<string, string>} idempotencyKey -> invoiceId, so a repeat create resolves to the SAME invoice. */
const invoiceIdByIdempotencyKey = new Map();

function nextInvoiceNumber() {
  const now = new Date();
  const yearMonth = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const countThisMonth = [...invoicesById.values()].filter((inv) =>
    inv.invoiceNumber.startsWith(`${yearMonth}-`)
  ).length;
  return `${yearMonth}-${String(countThisMonth + 1).padStart(4, '0')}`;
}

/**
 * Strips pdfUrl/hostedInvoiceUrl before an invoice is handed back from
 * listInvoices()/getInvoice() (review of #2375): #2370 decision 2 already
 * keeps the raw URL out of the dedicated download path, but the read paths
 * (list/get) were still handing the full record straight to the controller,
 * which JSONs it straight to the browser — the same leak through a
 * different door. The raw URL stays on the record kept in `invoicesById`
 * (a real client's internals may still need it for the download fetch);
 * only the COPY returned to a caller here is missing it.
 * @param {object} invoice
 * @returns {object} a shallow copy without pdfUrl/hostedInvoiceUrl
 */
function stripPdfUrls(invoice) {
  const { pdfUrl, hostedInvoiceUrl, ...rest } = invoice;
  return rest;
}

/**
 * Create an invoice. Idempotent on `idempotencyKey` (#2370 decision 1): a
 * second call with the same key returns the SAME invoice, not a duplicate —
 * the property that makes "a payment closes exactly one invoice, also when
 * Stripe repeats an event" achievable without a second dedup layer in
 * OpenCapStack.
 * @param {object} input - see #2370's posted create request shape
 * @returns {Promise<object>} the created (or already-existing) invoice
 */
async function createInvoice(input) {
  if (!input.companyId) throw new Error('companyId is required');
  if (!input.idempotencyKey) throw new Error('idempotencyKey is required');

  // Review of #2375 (second pass): the manual-create controller
  // (POST /invoices) does res.json(invoice) with this function's return
  // directly, same leak shape listInvoices()/getInvoice() had. Stripped on
  // BOTH return paths below -- the idempotent-replay branch here returns
  // the raw stored record just as directly as the freshly-created one
  // does, so stripping only one of them would have left the URL reachable
  // on a retried create.
  const existingId = invoiceIdByIdempotencyKey.get(input.idempotencyKey);
  if (existingId) {
    return stripPdfUrls(invoicesById.get(existingId));
  }

  const invoiceId = `ainv_${uuidv4()}`;
  const invoice = {
    invoiceId,
    invoiceNumber: nextInvoiceNumber(),
    companyId: input.companyId,
    status: input.source?.type === 'stripe_payment' ? 'paid' : 'draft',
    currency: input.currency || 'USD',
    lineItems: input.lineItems || [],
    subtotal: input.subtotal,
    taxAmount: input.taxAmount || 0,
    discountAmount: input.discountAmount || 0,
    total: input.total,
    billingDetails: input.billingDetails || null,
    dueDate: input.dueDate || null,
    notes: input.notes || '',
    pdfUrl: `https://invoicing.ainative.studio/mock/${invoiceId}.pdf`,
    hostedInvoiceUrl: `https://invoicing.ainative.studio/mock/${invoiceId}`,
    createdAt: new Date().toISOString(),
  };

  invoicesById.set(invoiceId, invoice);
  invoiceIdByIdempotencyKey.set(input.idempotencyKey, invoiceId);

  return stripPdfUrls(invoice);
}

/**
 * List invoices for a company (paginated). Scoped to `companyId` — #2370's
 * tenancy ask is that this enforcement lives on core's side; this mock
 * enforces it here as a stand-in so a caller written against this interface
 * cannot accidentally rely on client-side filtering it forgets to do.
 * @param {{companyId: string, page?: number, limit?: number, status?: string}} options
 */
async function listInvoices({ companyId, page = 1, limit = 10, status } = {}) {
  if (!companyId) throw new Error('companyId is required');

  let matching = [...invoicesById.values()].filter((inv) => inv.companyId === companyId);
  if (status) matching = matching.filter((inv) => inv.status === status);

  const start = (page - 1) * limit;
  const invoices = matching.slice(start, start + limit).map(stripPdfUrls);

  return { invoices, total: matching.length, page, limit };
}

/**
 * Get one invoice. Returns null (not a thrown error) when the invoice
 * belongs to a DIFFERENT company — same 404-not-403 shape OpenCapStack
 * already uses everywhere for cross-tenant lookups (controllers/Company.js's
 * denyForeignCompany, issue #1091), so a caller cannot distinguish "wrong
 * company" from "does not exist" by catching an error vs. reading null.
 * @param {{invoiceId: string, companyId: string}} params
 */
async function getInvoice({ invoiceId, companyId }) {
  if (!invoiceId) throw new Error('invoiceId is required');
  if (!companyId) throw new Error('companyId is required');

  const invoice = invoicesById.get(invoiceId);
  if (!invoice || invoice.companyId !== companyId) return null;
  return stripPdfUrls(invoice);
}

/**
 * Fetch an invoice's PDF bytes. #2370 decision 2: this NEVER returns a raw
 * URL for a caller to hand to the browser — the caller (the OpenCapStack
 * download route) must have already confirmed the requesting user may see
 * this invoice BEFORE calling this function; this function enforces the
 * same company check again as a second layer, and throws (does not silently
 * return null) because a download call reaching the wrong company at this
 * point is a bug in the caller, not an expected "not found" outcome.
 * @param {{invoiceId: string, companyId: string}} params
 * @returns {Promise<{buffer: Buffer, filename: string}>}
 */
async function downloadInvoicePdf({ invoiceId, companyId }) {
  // Reads the RAW record (not the public getInvoice(), which now strips
  // pdfUrl per the #2375 review) — this is the one function that is
  // actually allowed to see pdfUrl internally, since fetching it
  // server-side is the whole point. It still re-checks ownership itself
  // rather than trusting the caller.
  const invoice = invoicesById.get(invoiceId);
  if (!invoice || invoice.companyId !== companyId) {
    throw new Error('Invoice not found or does not belong to this company');
  }

  // Mock PDF bytes. A real client would fetch invoice.pdfUrl server-side here
  // and return the response body — never forwarding pdfUrl itself to the
  // original caller.
  const buffer = Buffer.from(`Mock AINative invoice PDF for ${invoice.invoiceId}`, 'utf8');
  return { buffer, filename: `invoice-${invoice.invoiceNumber}.pdf` };
}

module.exports = {
  IS_MOCK,
  createInvoice,
  listInvoices,
  getInvoice,
  downloadInvoicePdf,
};
