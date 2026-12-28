/**
 * AINative invoicing client — real HTTP integration tests (issue #2370).
 *
 * These hit the REAL ZeroInvoice API (https://zeroinvoice.ainative.studio)
 * with a real API key, not a mock. Per CLAUDE.md's TDD rule and because this
 * is exactly the kind of external-service wiring where a mock would hide a
 * real auth/shape mismatch (see ZeroInvoice#1822: the documented X-API-Key
 * header silently doesn't work, only Authorization: Bearer does — a mocked
 * test would never have caught that).
 *
 * Requires ZEROINVOICE_API_KEY to be set. Skipped entirely otherwise, so the
 * normal `npm test` run (no real credentials in CI) doesn't fail or need a
 * network call — this file is meant to be run deliberately, e.g.
 * `ZEROINVOICE_API_KEY=... npx jest ainativeInvoicingClient.real`.
 */

'use strict';

const hasRealKey = !!process.env.ZEROINVOICE_API_KEY;
const describeIfKey = hasRealKey ? describe : describe.skip;

describeIfKey('ainativeInvoicingClient (real ZeroInvoice API)', () => {
  let client;
  const testCompanyId = `test_comp_${Date.now()}`;

  beforeAll(() => {
    jest.resetModules();
    client = require('../../services/ainativeInvoicingClient');
  });

  const baseCreateInput = () => ({
    companyId: testCompanyId,
    idempotencyKey: `evt_test_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    currency: 'USD',
    lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 2500, amount: 2500 }],
    subtotal: 2500,
    taxAmount: 0,
    discountAmount: 0,
    total: 2500,
    billingDetails: { email: 'test1+toby@opencapstack.com', name: 'Test Company' },
    source: { type: 'manual' },
  });

  it('IS_MOCK is false — this is the real client, not the in-memory stand-in', () => {
    expect(client.IS_MOCK).toBe(false);
  });

  it('createInvoice() creates a real invoice via ZeroInvoice and returns the expected shape', async () => {
    const invoice = await client.createInvoice(baseCreateInput());

    expect(invoice.invoiceId).toEqual(expect.any(String));
    expect(invoice.invoiceNumber).toEqual(expect.any(String));
    expect(invoice.status).toEqual(expect.any(String));
    expect(invoice.total).toBe(2500);
    expect(invoice.currency).toBe('USD');
    expect(invoice.companyId).toBe(testCompanyId);
  }, 30000);

  it('createInvoice() does not return pdfUrl or hostedInvoiceUrl', async () => {
    const invoice = await client.createInvoice(baseCreateInput());

    expect(invoice.pdfUrl).toBeUndefined();
    expect(invoice.hostedInvoiceUrl).toBeUndefined();
  }, 30000);

  it('createInvoice() is idempotent: same idempotencyKey returns the SAME invoice', async () => {
    const input = baseCreateInput();

    const first = await client.createInvoice(input);
    const second = await client.createInvoice(input);

    expect(second.invoiceId).toBe(first.invoiceId);
  }, 30000);

  it('createInvoice() with a different idempotencyKey creates a genuinely new invoice', async () => {
    const first = await client.createInvoice(baseCreateInput());
    const second = await client.createInvoice(baseCreateInput());

    expect(second.invoiceId).not.toBe(first.invoiceId);
  }, 30000);

  it('getInvoice() returns the invoice for the owning company', async () => {
    const created = await client.createInvoice(baseCreateInput());

    const result = await client.getInvoice({ invoiceId: created.invoiceId, companyId: testCompanyId });

    expect(result.invoiceId).toBe(created.invoiceId);
    expect(result.pdfUrl).toBeUndefined();
    expect(result.hostedInvoiceUrl).toBeUndefined();
  }, 30000);

  it('getInvoice() returns null for an invoice requested under a DIFFERENT companyId', async () => {
    const created = await client.createInvoice(baseCreateInput());

    const result = await client.getInvoice({ invoiceId: created.invoiceId, companyId: 'some_other_company' });

    expect(result).toBeNull();
  }, 30000);

  it('listInvoices() scopes to the given companyId', async () => {
    await client.createInvoice(baseCreateInput());

    const { invoices } = await client.listInvoices({ companyId: testCompanyId });

    expect(invoices.length).toBeGreaterThan(0);
    expect(invoices.every((inv) => inv.companyId === testCompanyId)).toBe(true);
    for (const inv of invoices) {
      expect(inv.pdfUrl).toBeUndefined();
      expect(inv.hostedInvoiceUrl).toBeUndefined();
    }
  }, 30000);
});
