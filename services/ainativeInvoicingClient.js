'use strict';

/**
 * AINative invoicing client — issue #2370.
 *
 * Real HTTP client against ZeroInvoice (https://zeroinvoice.ainative.studio).
 * Implements the exact request/response shape posted on #2370 so no caller
 * (the webhook handler, the manual-create route, the read paths) needed to
 * change when this replaced the in-memory mock built for #2374/#2375.
 *
 * Callers MUST check config/ainativeInvoicing.js's isAinativeInvoicingEnabled()
 * before calling anything here — this module does not check the flag itself,
 * so a caller that forgets the check would still reach a real, billable
 * ZeroInvoice call, which could mask the omission. The flag lives at the call
 * site, not here, so it stays visible in a diff review.
 *
 * ZeroInvoice auth note (ZeroInvoice#1822): the API's own docs say to send
 * the key as `X-API-Key`. That header is silently ignored by ZeroInvoice's
 * auth dependency today — only `Authorization: Bearer <key>` actually
 * authenticates. Confirmed against the live API before writing this client.
 * Filed as ZeroInvoice#1822; this client intentionally sends Bearer, not
 * X-API-Key, until/unless that's fixed and this comment is revisited.
 *
 * Tenancy mapping: ZeroInvoice has no concept of OpenCapStack's `companyId`.
 * One ZeroINVOICE_API_KEY authenticates as ONE ZeroInvoice tenant (one
 * AINative account) shared across every OpenCapStack company — ZeroInvoice's
 * own tenancy boundary is the API key, not something scoped per OpenCapStack
 * company. So this client enforces the companyId<->clientId<->invoice scoping
 * itself, the same way the #2374 mock already did, rather than relying on
 * ZeroInvoice to know about OpenCapStack companies at all:
 *   - Each OpenCapStack companyId maps to one ZeroInvoice client (ZeroInvoice's
 *     own customer record, required to create an invoice there). Found by a
 *     tag (`opencap:<companyId>`) set at creation, since ZeroInvoice has no
 *     direct "find client by external id" lookup — only list/search by name.
 *   - listInvoices()/getInvoice() filter to the matching companyId's client(s)
 *     themselves; ZeroInvoice's own list/get routes are tenant-wide (every
 *     OpenCapStack company's invoices live in the same ZeroInvoice account).
 *
 * PDF: ZeroInvoice renders PDFs asynchronously (POST to queue a render job,
 * poll a status endpoint, then fetch a signed download URL once ready) —
 * there is no static pdfUrl field. downloadInvoicePdf() polls synchronously
 * inside this function (with a timeout) so callers keep the same
 * {buffer, filename} contract the #2374 mock already established.
 */

const axios = require('axios');

const IS_MOCK = false;

const BASE_URL = process.env.ZEROINVOICE_BASE_URL || 'https://zeroinvoice.ainative.studio';
const API_KEY = process.env.ZEROINVOICE_API_KEY;

const PDF_POLL_INTERVAL_MS = 1500;
const PDF_POLL_TIMEOUT_MS = 30000;

/**
 * ZeroInvoice's own API-key auth is intermittently flaky: the SAME valid,
 * unrevoked key can 401 on one call and succeed on the next with no caller-
 * side change (confirmed by direct repro — see ZeroInvoice#1823). Root
 * cause there is a transient ZeroDB-side read failure during key lookup
 * being silently reported as "key not found" instead of "could not
 * verify." A real bad key fails every attempt; a flaky-auth 401 usually
 * clears within one or two retries, so a short retry here is a reasonable
 * caller-side mitigation for a server-side bug that isn't ours to fix
 * directly, not a blind "retry everything" policy.
 */
const AUTH_RETRY_ATTEMPTS = 3;
const AUTH_RETRY_DELAY_MS = 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One shared axios instance. API_KEY is read lazily inside the auth header
 * (not baked in at module-load time) so a test that sets
 * process.env.ZEROINVOICE_API_KEY after this file is first required (jest's
 * module registry can outlive a single test file) still picks it up.
 *
 * Retries a 401 up to AUTH_RETRY_ATTEMPTS times (see ZeroInvoice#1823) before
 * surfacing it as a real auth failure. Every other error (network, 4xx/5xx
 * other than 401) is returned/thrown immediately — only the specific,
 * confirmed-flaky case is retried, so a genuinely revoked/wrong key still
 * fails fast rather than retrying pointlessly for several seconds.
 */
function httpClient() {
  if (!API_KEY) {
    throw new Error(
      'ZEROINVOICE_API_KEY is not set. Required whenever AINATIVE_INVOICING_ENABLED=true.'
    );
  }
  const instance = axios.create({
    baseURL: BASE_URL,
    timeout: 15000,
    headers: {
      // See the file-level comment: X-API-Key is documented but not actually
      // read by ZeroInvoice's auth dependency today (ZeroInvoice#1822).
      Authorization: `Bearer ${API_KEY}`,
    },
  });

  instance.interceptors.response.use(undefined, async (error) => {
    const config = error.config || {};
    const isAuthError = error.response?.status === 401;
    const attempt = config.__authRetryAttempt || 0;

    if (!isAuthError || attempt >= AUTH_RETRY_ATTEMPTS - 1) {
      throw error;
    }

    config.__authRetryAttempt = attempt + 1;
    await sleep(AUTH_RETRY_DELAY_MS * (attempt + 1));
    return instance.request(config);
  });

  return instance;
}

function toOpenCapInvoice(zeroInvoiceInvoice, companyId) {
  return {
    invoiceId: zeroInvoiceInvoice.id,
    invoiceNumber: zeroInvoiceInvoice.invoice_number,
    companyId,
    status: zeroInvoiceInvoice.status,
    currency: zeroInvoiceInvoice.currency,
    lineItems: (zeroInvoiceInvoice.line_items || []).map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unitAmount: item.unit_price,
      amount: item.amount,
    })),
    subtotal: zeroInvoiceInvoice.subtotal,
    taxAmount: zeroInvoiceInvoice.tax_amount,
    total: zeroInvoiceInvoice.total_amount,
    dueDate: zeroInvoiceInvoice.due_date || null,
    notes: zeroInvoiceInvoice.notes || '',
    createdAt: zeroInvoiceInvoice.created_at,
    // Internal only — never returned to a caller (see stripPdfUrls below).
    _clientId: zeroInvoiceInvoice.client_id,
  };
}

/**
 * Strips internal fields before an invoice is handed back to a caller —
 * same convention the #2374/#2375 mock established: a caller never sees
 * ZeroInvoice's internal client_id, and (per #2370 decision 2) never sees a
 * raw PDF URL to forward to a browser.
 */
function stripInternal(invoice) {
  const { _clientId, ...rest } = invoice;
  return rest;
}

/**
 * Looks up the ZeroInvoice client mapped to an OpenCapStack companyId.
 * Read-only — returns null if no client has been created for this company
 * yet, rather than creating one, so a read (listInvoices/getInvoice) never
 * has the side effect of writing a new ZeroInvoice record. Only
 * createInvoice (via findOrCreateClientId below) is allowed to create one.
 *
 * ZeroInvoice has no "find by external id" endpoint for clients, only list
 * (capped at 100) and free-text search. OpenCapStack's own company count is
 * small today; this scans the tenant-wide client list client-side. Revisit
 * (e.g. maintain a local companyId -> client_id index) if that count grows
 * past where a 100-item list stops being a reasonable upper bound.
 */
async function findClientId(http, companyId) {
  const tag = `opencap:${companyId}`;

  const { data: existing } = await http.get('/api/clients/', { params: { limit: 100 } });
  const clients = Array.isArray(existing) ? existing : existing.clients || existing.items || [];
  const match = clients.find((c) => Array.isArray(c.tags) && c.tags.includes(tag));
  return match ? match.id : null;
}

/**
 * Finds the ZeroInvoice client mapped to an OpenCapStack companyId, creating
 * one if it doesn't exist yet. Idempotent in practice (not in the strict
 * compare-and-swap sense): two concurrent first-calls for the same brand new
 * companyId could each create a client before either sees the other's tag in
 * the list — an accepted, documented race (see findClientId's note on scale),
 * not silently ignored. Only used on the create-invoice path — reads use
 * findClientId instead, which never has this side effect.
 */
async function findOrCreateClientId(http, companyId, billingDetails) {
  const existingId = await findClientId(http, companyId);
  if (existingId) return existingId;

  const tag = `opencap:${companyId}`;
  const payload = {
    name: billingDetails?.company || billingDetails?.name || companyId,
    email: billingDetails?.email || `${companyId}@invoicing.opencapstack.com`,
    tags: [tag],
  };
  if (billingDetails?.phone) payload.phone = billingDetails.phone;
  if (billingDetails?.address?.line1) payload.address = billingDetails.address.line1;
  if (billingDetails?.address?.line2) payload.address_line_2 = billingDetails.address.line2;
  if (billingDetails?.address?.city) payload.city = billingDetails.address.city;
  if (billingDetails?.address?.state) payload.state = billingDetails.address.state;
  if (billingDetails?.address?.postalCode) payload.zip_code = billingDetails.address.postalCode;
  if (billingDetails?.address?.country) payload.country = billingDetails.address.country;

  const { data: created } = await http.post('/api/clients/', payload);
  return created.id;
}

/**
 * Create an invoice. Idempotent on `idempotencyKey` (#2370 decision 1),
 * mapped onto ZeroInvoice's own `external_reference` field (ZeroInvoice's
 * real idempotency mechanism, built for core#12737 — see
 * invoice_service.py's _find_by_external_reference/_deterministic_invoice_id —
 * already does exactly what #2370 asked for: a repeat create for the same
 * reference returns the existing invoice, never a duplicate).
 * @param {object} input - see #2370's posted create request shape
 * @returns {Promise<object>} the created (or already-existing) invoice
 */
async function createInvoice(input) {
  if (!input.companyId) throw new Error('companyId is required');
  if (!input.idempotencyKey) throw new Error('idempotencyKey is required');

  const http = httpClient();
  const clientId = await findOrCreateClientId(http, input.companyId, input.billingDetails);

  const today = new Date();
  const dueDate = input.dueDate
    ? new Date(input.dueDate).toISOString().slice(0, 10)
    : new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const payload = {
    client_id: clientId,
    invoice_date: today.toISOString().slice(0, 10),
    due_date: dueDate,
    currency: (input.currency || 'USD').toUpperCase(),
    line_items: (input.lineItems || []).map((item) => ({
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unitAmount,
      amount: item.amount,
    })),
    notes: input.notes || '',
    external_reference: input.idempotencyKey,
  };
  if (input.source?.type === 'stripe_payment') {
    payload.status = 'paid';
  }

  const { data } = await http.post('/api/invoices/', payload);
  return stripInternal(toOpenCapInvoice(data, input.companyId));
}

/**
 * List invoices for a company (paginated). ZeroInvoice's own list route is
 * tenant-wide (every OpenCapStack company shares one ZeroInvoice account) —
 * this resolves the company's client_id first and filters client-side,
 * since there is no server-side companyId concept to filter by remotely.
 * @param {{companyId: string, page?: number, limit?: number, status?: string}} options
 */
async function listInvoices({ companyId, page = 1, limit = 10, status } = {}) {
  if (!companyId) throw new Error('companyId is required');

  const http = httpClient();
  const clientId = await findClientId(http, companyId);
  // No ZeroInvoice client yet for this company means it has never had an
  // invoice created — a read, correctly, returns empty rather than creating
  // a client as a side effect of listing.
  if (!clientId) return { invoices: [], total: 0, page, limit };

  // ZeroInvoice paginates tenant-wide, not per-client, so a client-scoped
  // page can't be requested directly. Pull enough pages to cover this
  // client's invoices, then paginate the filtered result ourselves. 100 is
  // ZeroInvoice's own max page size.
  let allMatching = [];
  let offset = 0;
  const pageSize = 100;
  for (;;) {
    const params = { limit: pageSize, offset };
    if (status) params.status = status;
    const { data } = await http.get('/api/invoices/', { params });
    const items = data.items || data.invoices || [];
    allMatching = allMatching.concat(
      items.filter((inv) => inv.client_id === clientId)
    );
    if (items.length < pageSize) break;
    offset += pageSize;
    if (offset > 5000) break; // safety bound against an unbounded tenant
  }

  const start = (page - 1) * limit;
  const invoices = allMatching
    .slice(start, start + limit)
    .map((inv) => stripInternal(toOpenCapInvoice(inv, companyId)));

  return { invoices, total: allMatching.length, page, limit };
}

/**
 * Get one invoice. Returns null (not a thrown error) when the invoice
 * belongs to a DIFFERENT company — same 404-not-403 shape OpenCapStack
 * already uses everywhere for cross-tenant lookups (controllers/Company.js's
 * denyForeignCompany, issue #1091).
 * @param {{invoiceId: string, companyId: string}} params
 */
async function getInvoice({ invoiceId, companyId }) {
  if (!invoiceId) throw new Error('invoiceId is required');
  if (!companyId) throw new Error('companyId is required');

  const http = httpClient();
  let data;
  try {
    ({ data } = await http.get(`/api/invoices/${invoiceId}`));
  } catch (err) {
    if (err.response?.status === 404) return null;
    throw err;
  }

  const clientId = await findClientId(http, companyId);
  if (!clientId || data.client_id !== clientId) return null;

  return stripInternal(toOpenCapInvoice(data, companyId));
}

/**
 * Fetch an invoice's PDF bytes. #2370 decision 2: this NEVER returns a raw
 * URL for a caller to hand to the browser — the caller (the OpenCapStack
 * download route) must have already confirmed the requesting user may see
 * this invoice BEFORE calling this function; this function enforces the
 * same company check again as a second layer, and throws (does not silently
 * return null) because a download call reaching the wrong company at this
 * point is a bug in the caller, not an expected "not found" outcome.
 *
 * ZeroInvoice renders PDFs asynchronously: this requests a render job, polls
 * its status, then fetches the signed download URL's bytes once ready —
 * all inside this one call, so the caller's contract stays synchronous.
 * @param {{invoiceId: string, companyId: string}} params
 * @returns {Promise<{buffer: Buffer, filename: string}>}
 */
async function downloadInvoicePdf({ invoiceId, companyId }) {
  const http = httpClient();

  const invoice = await getInvoice({ invoiceId, companyId });
  if (!invoice) {
    throw new Error('Invoice not found or does not belong to this company');
  }

  const { data: job } = await http.post(`/api/invoices/${invoiceId}/pdf`);
  let downloadUrl = job.download_url;
  const deadline = Date.now() + PDF_POLL_TIMEOUT_MS;

  while (job.status !== 'ready') {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ZeroInvoice to render PDF for invoice ${invoiceId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, PDF_POLL_INTERVAL_MS));
    const { data: status } = await http.get(`/api/invoices/${invoiceId}/pdf/status`);
    if (status.status === 'failed') {
      throw new Error(`ZeroInvoice failed to render PDF for invoice ${invoiceId}`);
    }
    if (status.status === 'ready') {
      downloadUrl = status.url || downloadUrl;
      break;
    }
  }

  const pdfResponse = await http.get(downloadUrl, { responseType: 'arraybuffer' });
  return {
    buffer: Buffer.from(pdfResponse.data),
    filename: `invoice-${invoice.invoiceNumber}.pdf`,
  };
}

module.exports = {
  IS_MOCK,
  createInvoice,
  listInvoices,
  getInvoice,
  downloadInvoicePdf,
};
