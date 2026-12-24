/**
 * invoice.paid routing behind the AINative-invoicing flag (issue #2374).
 *
 * When the flag is OFF (default): behavior is byte-identical to today —
 * writes to the local Invoice table via databaseAdapter, exactly as before
 * this issue.
 *
 * When the flag is ON: the Stripe event id becomes the AINative invoicing
 * client's idempotencyKey (#2370 decision 1), and NOTHING is written to the
 * local Invoice table for a new invoice created this way — the local table
 * stays the source of truth only for invoices that already existed before
 * the flag was ever turned on (#2370 decision 3: read both, don't migrate).
 */

const databaseAdapter = require('../../../services/databaseAdapter');
const stripeService = require('../../../services/stripeService');

jest.mock('../../../services/databaseAdapter');
jest.mock('../../../services/stripeService');
jest.mock('../../../models/WebhookEvent');
jest.mock('../../../services/ainativeInvoicingClient');

const BillingService = require('../../../services/billingService');
const WebhookEvent = require('../../../models/WebhookEvent');
const ainativeInvoicingClient = require('../../../services/ainativeInvoicingClient');

describe('invoice.paid — AINATIVE_INVOICING_ENABLED flag (#2374)', () => {
  const originalFlag = process.env.AINATIVE_INVOICING_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    stripeService.isConfigured.mockReturnValue(true);
    WebhookEvent.isProcessed.mockResolvedValue(false);
    WebhookEvent.recordEvent.mockResolvedValue(true);
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = originalFlag;
  });

  const makeEvent = (overrides = {}) => ({
    id: 'evt_invoice_paid_1',
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_test_1',
        customer: 'cus_1',
        amount_paid: 14900,
        subtotal: 14900,
        total: 14900,
        currency: 'usd',
        hosted_invoice_url: 'https://invoice.stripe.com/in_test_1',
        ...overrides,
      },
    },
  });

  it('FLAG OFF (default): writes to the local Invoice table exactly as before, never calls the AINative client', async () => {
    delete process.env.AINATIVE_INVOICING_ENABLED;
    databaseAdapter.findOne
      .mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' })
      .mockResolvedValueOnce(null);
    databaseAdapter.count.mockResolvedValue(0);
    databaseAdapter.create.mockResolvedValue({});

    await BillingService.handleWebhookEvent(makeEvent());

    expect(databaseAdapter.create).toHaveBeenCalledWith('Invoice', expect.any(Object));
    expect(ainativeInvoicingClient.createInvoice).not.toHaveBeenCalled();
  });

  it('FLAG ON: calls the AINative client with the Stripe EVENT id as idempotencyKey, and does NOT write a new local Invoice row', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValueOnce({ companyId: 'comp_1', stripeCustomerId: 'cus_1' });
    ainativeInvoicingClient.createInvoice.mockResolvedValue({
      invoiceId: 'ainv_123',
      invoiceNumber: '202612-0001',
      status: 'paid',
      total: 149,
      currency: 'USD',
      pdfUrl: 'https://invoicing.ainative.studio/mock/ainv_123.pdf',
    });

    await BillingService.handleWebhookEvent(makeEvent());

    expect(ainativeInvoicingClient.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'comp_1',
        idempotencyKey: 'evt_invoice_paid_1',
        source: expect.objectContaining({ type: 'stripe_payment' }),
      })
    );
    expect(databaseAdapter.create).not.toHaveBeenCalledWith('Invoice', expect.any(Object));
  });
});

describe('getInvoiceById — reads BOTH local and AINative-sourced invoices (#2370 decision 3)', () => {
  const originalFlag = process.env.AINATIVE_INVOICING_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = originalFlag;
  });

  it('FLAG OFF: an unknown invoiceId still throws "Invoice not found" (unchanged behavior)', async () => {
    delete process.env.AINATIVE_INVOICING_ENABLED;
    databaseAdapter.findOne.mockResolvedValue(null);

    await expect(BillingService.getInvoiceById('nope', 'comp_1')).rejects.toThrow('Invoice not found');
    expect(ainativeInvoicingClient.getInvoice).not.toHaveBeenCalled();
  });

  it('FLAG ON: an invoiceId not in the local table falls back to the AINative client before giving up', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValue(null);
    ainativeInvoicingClient.getInvoice.mockResolvedValue({
      invoiceId: 'ainv_123',
      companyId: 'comp_1',
      status: 'paid',
      total: 149,
    });

    const result = await BillingService.getInvoiceById('ainv_123', 'comp_1');

    expect(result.invoiceId).toBe('ainv_123');
    expect(ainativeInvoicingClient.getInvoice).toHaveBeenCalledWith({ invoiceId: 'ainv_123', companyId: 'comp_1' });
  });

  it('FLAG ON: an invoice present in the LOCAL table is still returned from there without calling the AINative client', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValue({ invoiceId: 'INV-LOCAL', companyId: 'comp_1', status: 'paid' });

    const result = await BillingService.getInvoiceById('INV-LOCAL', 'comp_1');

    expect(result.invoiceId).toBe('INV-LOCAL');
    expect(ainativeInvoicingClient.getInvoice).not.toHaveBeenCalled();
  });

  it('FLAG ON: genuinely nowhere (neither source) still throws "Invoice not found"', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValue(null);
    ainativeInvoicingClient.getInvoice.mockResolvedValue(null);

    await expect(BillingService.getInvoiceById('nope', 'comp_1')).rejects.toThrow('Invoice not found');
  });
});

describe('generateInvoicePDF — proxies the AINative PDF, never hands a raw URL to the caller (#2370 decision 2)', () => {
  const originalFlag = process.env.AINATIVE_INVOICING_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = originalFlag;
  });

  it('a LOCAL invoice still renders via pdfkit, unchanged, even with the flag on', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValue({
      invoiceId: 'INV-LOCAL', companyId: 'comp_1', status: 'paid',
      invoiceNumber: '202612-0001', issueDate: new Date().toISOString(), dueDate: new Date().toISOString(),
    });

    const result = await BillingService.generateInvoicePDF('INV-LOCAL', 'comp_1');

    expect(Buffer.isBuffer(result.buffer)).toBe(true);
    expect(ainativeInvoicingClient.downloadInvoicePdf).not.toHaveBeenCalled();
  });

  it('an AINative-sourced invoice is fetched through downloadInvoicePdf, never exposing pdfUrl to the caller', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    databaseAdapter.findOne.mockResolvedValue(null);
    ainativeInvoicingClient.getInvoice.mockResolvedValue({
      invoiceId: 'ainv_123', companyId: 'comp_1', status: 'paid', invoiceNumber: '202612-0002',
      pdfUrl: 'https://invoicing.ainative.studio/mock/ainv_123.pdf',
    });
    ainativeInvoicingClient.downloadInvoicePdf.mockResolvedValue({
      buffer: Buffer.from('mock pdf bytes'),
      filename: 'invoice-202612-0002.pdf',
    });

    const result = await BillingService.generateInvoicePDF('ainv_123', 'comp_1');

    expect(result.buffer.toString()).toBe('mock pdf bytes');
    expect(result.filename).toBe('invoice-202612-0002.pdf');
    expect(ainativeInvoicingClient.downloadInvoicePdf).toHaveBeenCalledWith({ invoiceId: 'ainv_123', companyId: 'comp_1' });
    // The whole point: pdfUrl itself is never part of the RETURNED result —
    // only buffer/filename, so nothing downstream can forward a raw URL to
    // a browser.
    expect(result.pdfUrl).toBeUndefined();
  });
});

describe('createInvoice (manual, admin/accountant-driven) — also goes through the flag (#2370 decision: both callers)', () => {
  const originalFlag = process.env.AINATIVE_INVOICING_ENABLED;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = originalFlag;
  });

  it('FLAG OFF: writes to the local Invoice table exactly as before', async () => {
    delete process.env.AINATIVE_INVOICING_ENABLED;
    databaseAdapter.count.mockResolvedValue(0);
    databaseAdapter.create.mockResolvedValue({ invoiceId: 'INV-ABC', companyId: 'comp_1' });

    await BillingService.createInvoice({ companyId: 'comp_1', amount: 100 });

    expect(databaseAdapter.create).toHaveBeenCalledWith('Invoice', expect.any(Object));
    expect(ainativeInvoicingClient.createInvoice).not.toHaveBeenCalled();
  });

  it('FLAG ON: calls the AINative client with a fresh idempotencyKey (manual creates have no Stripe event id) and source.type="manual"', async () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    ainativeInvoicingClient.createInvoice.mockResolvedValue({
      invoiceId: 'ainv_manual_1', invoiceNumber: '202612-0003', status: 'draft', total: 100, currency: 'USD',
    });

    await BillingService.createInvoice({ companyId: 'comp_1', amount: 100 });

    expect(ainativeInvoicingClient.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        companyId: 'comp_1',
        idempotencyKey: expect.any(String),
        source: expect.objectContaining({ type: 'manual' }),
      })
    );
    expect(databaseAdapter.create).not.toHaveBeenCalledWith('Invoice', expect.any(Object));
  });
});
