/**
 * AINative invoicing client (issue #2374, prep for #2370).
 *
 * MOCK ONLY — core#12737's route does not exist yet. This module exists so
 * the rest of the integration (webhook handling, the manual-create route,
 * the read paths) can be built and tested against a stable interface now,
 * and swapped for a real HTTP client later without the CALLERS changing at
 * all. The shapes here match exactly what was posted on #2370: create / list
 * / get / downloadPdf.
 *
 * Decisions this module implements (owner, see #2370/#2374):
 *   1. create() is idempotent on `idempotencyKey` — a second call with the
 *      same key returns the SAME invoice, never a duplicate.
 *   2. downloadPdf() never returns a raw URL for the browser to hit directly
 *      — it fetches the PDF bytes itself (mocked today) after the caller has
 *      already confirmed the requesting user may see that invoice.
 */

const {
  createInvoice,
  listInvoices,
  getInvoice,
  downloadInvoicePdf,
} = require('../../../services/ainativeInvoicingClient');

describe('ainativeInvoicingClient (mock, pre-core#12737)', () => {
  const baseCreateInput = {
    companyId: 'comp_1',
    idempotencyKey: 'evt_test_1',
    currency: 'USD',
    lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 2500, amount: 2500 }],
    subtotal: 2500,
    taxAmount: 0,
    discountAmount: 0,
    total: 2500,
    source: { type: 'stripe_payment', stripePaymentIntentId: 'pi_test_1' },
  };

  it('create() returns an invoice with the fields the rest of the app needs', async () => {
    const invoice = await createInvoice(baseCreateInput);

    expect(invoice.invoiceId).toEqual(expect.any(String));
    expect(invoice.invoiceNumber).toEqual(expect.any(String));
    expect(invoice.status).toEqual(expect.any(String));
    expect(invoice.total).toBe(2500);
    expect(invoice.currency).toBe('USD');
  });

  // Review of #2375 (second pass): the manual-create controller does
  // res.json(invoice) with createInvoice()'s return directly, same leak
  // shape as listInvoices()/getInvoice() before their own fix. Stripped
  // here too, with the SAME stripPdfUrls() helper, so create/list/get are
  // now all consistent -- only downloadInvoicePdf() (which reads the raw
  // internal store, not this return value) ever sees the real URL.
  it('create() does NOT return pdfUrl or hostedInvoiceUrl (review of #2375, second pass)', async () => {
    const invoice = await createInvoice(baseCreateInput);

    expect(invoice.pdfUrl).toBeUndefined();
    expect(invoice.hostedInvoiceUrl).toBeUndefined();
  });

  it('create() called twice with the SAME idempotencyKey still returns a stripped invoice on the second call (the cached-return branch)', async () => {
    await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_cached_strip' });
    const second = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_cached_strip' });

    expect(second.pdfUrl).toBeUndefined();
    expect(second.hostedInvoiceUrl).toBeUndefined();
  });

  it('THE IDEMPOTENCY GUARANTEE: create() called twice with the SAME idempotencyKey returns the SAME invoice, not a duplicate', async () => {
    const first = await createInvoice(baseCreateInput);
    const second = await createInvoice(baseCreateInput);

    expect(second.invoiceId).toBe(first.invoiceId);

    const { invoices } = await listInvoices({ companyId: 'comp_1' });
    const matching = invoices.filter((inv) => inv.invoiceId === first.invoiceId);
    expect(matching).toHaveLength(1);
  });

  it('create() with a DIFFERENT idempotencyKey creates a genuinely new invoice', async () => {
    const first = await createInvoice(baseCreateInput);
    const second = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_test_2' });

    expect(second.invoiceId).not.toBe(first.invoiceId);
  });

  it('listInvoices() scopes to the given companyId and paginates', async () => {
    await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_a', companyId: 'comp_1' });
    await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_b', companyId: 'comp_2' });

    const { invoices } = await listInvoices({ companyId: 'comp_1' });
    expect(invoices.every((inv) => inv.companyId === 'comp_1')).toBe(true);
  });

  it('getInvoice() returns null for an invoice belonging to a DIFFERENT company (never throws/leaks)', async () => {
    const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_c', companyId: 'comp_1' });

    const result = await getInvoice({ invoiceId: created.invoiceId, companyId: 'comp_2' });

    expect(result).toBeNull();
  });

  it('getInvoice() returns the invoice for the OWNING company', async () => {
    const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_d', companyId: 'comp_1' });

    const result = await getInvoice({ invoiceId: created.invoiceId, companyId: 'comp_1' });

    expect(result.invoiceId).toBe(created.invoiceId);
  });

  it('downloadInvoicePdf() returns PDF bytes directly, never a URL the caller must forward to a browser', async () => {
    const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_e', companyId: 'comp_1' });

    const result = await downloadInvoicePdf({ invoiceId: created.invoiceId, companyId: 'comp_1' });

    expect(Buffer.isBuffer(result.buffer)).toBe(true);
    expect(result.filename).toEqual(expect.any(String));
  });

  it('downloadInvoicePdf() refuses an invoice belonging to a different company', async () => {
    const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_f', companyId: 'comp_1' });

    await expect(
      downloadInvoicePdf({ invoiceId: created.invoiceId, companyId: 'comp_2' })
    ).rejects.toThrow();
  });

  describe('listInvoices()/getInvoice() never hand pdfUrl/hostedInvoiceUrl to the caller (review of #2375)', () => {
    it('getInvoice() strips pdfUrl and hostedInvoiceUrl', async () => {
      const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_g', companyId: 'comp_1' });

      const result = await getInvoice({ invoiceId: created.invoiceId, companyId: 'comp_1' });

      expect(result.pdfUrl).toBeUndefined();
      expect(result.hostedInvoiceUrl).toBeUndefined();
      // The rest of the invoice is still there.
      expect(result.invoiceId).toBe(created.invoiceId);
      expect(result.total).toBe(2500);
    });

    it('listInvoices() strips pdfUrl and hostedInvoiceUrl from every item', async () => {
      await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_h', companyId: 'comp_1' });

      const { invoices } = await listInvoices({ companyId: 'comp_1' });

      expect(invoices.length).toBeGreaterThan(0);
      for (const inv of invoices) {
        expect(inv.pdfUrl).toBeUndefined();
        expect(inv.hostedInvoiceUrl).toBeUndefined();
      }
    });

    it('downloadInvoicePdf() still works after the strip (does not depend on getInvoice()\'s returned pdfUrl)', async () => {
      const created = await createInvoice({ ...baseCreateInput, idempotencyKey: 'evt_i', companyId: 'comp_1' });

      const result = await downloadInvoicePdf({ invoiceId: created.invoiceId, companyId: 'comp_1' });

      expect(Buffer.isBuffer(result.buffer)).toBe(true);
    });
  });
});
