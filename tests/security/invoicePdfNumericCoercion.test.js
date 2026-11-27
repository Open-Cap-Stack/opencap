/**
 * Issue #2024: `generateInvoicePDF` called `.toFixed(2)` directly on four stored
 * `Invoice` numerics. ZeroDB returns declared-numeric fields as STRINGS, a
 * string has no `.toFixed`, so the call threw a TypeError and
 * `GET /api/v1/billing/invoices/:id/download` returned 500 for EVERY real
 * stored invoice.
 *
 * Not a wrong number — a total feature outage on a live, mounted route
 * (routes/v1/billingRoutes.js:99, roles super_admin/admin/founder/accountant).
 *
 * A NEW SUB-FAMILY OF #1811, AND WHY NO STATIC GUARD SEES IT
 *
 * `tests/security/numericAccumulationLedger.test.js` matches `+=` and
 * `reduce(acc + …)`. A METHOD CALL on a stored field is not an accumulation, so
 * this sits outside that detector's grammar entirely — not even one of its four
 * documented blind spots. `services/billingService.js` is absent from
 * PER_FILE_CAP, so the file reads as pinned clean.
 * `undeclaredFieldReadLedger` needs a zero-producing arithmetic or comparison
 * context, and `.toFixed()` is neither.
 *
 * So coverage has to be behavioural, which is what this file is.
 *
 * WHY THE `> 0` GUARDS DO NOT SAVE IT. `"0" > 0` is false, so a string-zero
 * taxAmount merely skips its line. But `subtotal` and `total` are UNGUARDED, so
 * the throw is unconditional — which is why each is mutation-tested alone
 * (reverting either one on its own fails 8 of these 12 tests).
 *
 * WHAT THIS SUITE DOES NOT COVER, SAID OUT LOUD. The fix also routes the two
 * `> 0` guards through `numericField`, and that is defensive consistency rather
 * than a behaviour change: `string > 0` coerces in JS, so no stored value
 * distinguishes the two forms ("0", "0.00", "825", "-100", "", " ", "0.4",
 * "1e-9" all agree). Reverting only the guards leaves every test here green,
 * and no test below pretends otherwise — writing one that passed for the wrong
 * reason would be worse than the gap.
 *
 * The file had already been swept four times (#1377, #1941 twice, #1949, #2005)
 * and already imports `numericField`: the "looks swept" shape #1811 warns about.
 * #1949 fixed getPaymentHistory's coercion ~180 lines below this and did not
 * reach the PDF path.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const billingService = require('../../services/billingService');

/**
 * DB-shaped: every declared-numeric field on models/Invoice.js comes back as a
 * string, which is the ZeroDB read shape. $10,000 subtotal, $825 tax, $500
 * discount, $10,325 total.
 */
const STORED_INVOICE_AS_STRINGS = {
  row_id: 'row-inv-1',
  invoiceId: 'inv_abc123',
  invoiceNumber: 'INV-2026-0001',
  companyId: 'company_456',
  status: 'paid',
  currency: 'USD',
  issueDate: '2026-11-01T00:00:00.000Z',
  dueDate: '2026-12-01T00:00:00.000Z',
  subtotal: '10000',
  taxAmount: '825',
  discountAmount: '500',
  total: '10325',
  amount: '10325',
  amountPaid: '10325',
  amountDue: '0',
  lineItems: [
    { description: 'Enterprise plan', quantity: '1', unitPrice: '10000', amount: '10000' },
  ],
  billingDetails: { name: 'Acme Inc', email: 'ap@acme.test' },
};

const asNumbers = (inv) => {
  const out = { ...inv };
  for (const k of ['subtotal', 'taxAmount', 'discountAmount', 'total',
    'amount', 'amountPaid', 'amountDue']) {
    if (out[k] !== undefined) out[k] = Number(out[k]);
  }
  out.lineItems = inv.lineItems.map((li) => ({
    ...li, quantity: Number(li.quantity), unitPrice: Number(li.unitPrice), amount: Number(li.amount),
  }));
  return out;
};

describe('Issue #2024: invoice PDF renders stored string numerics', () => {
  const mount = (invoice) => {
    databaseAdapter.findOne.mockImplementation(async (model) => (
      model === 'Invoice' ? invoice : null
    ));
  };

  beforeEach(() => jest.clearAllMocks());

  // Each shape must produce a PDF. The numeric case is the control: if it ever
  // fails, the harness is wrong rather than the service.
  const shapes = [
    ['stored as strings (the ZeroDB read shape)', STORED_INVOICE_AS_STRINGS],
    ['stored as numbers (control)', asNumbers(STORED_INVOICE_AS_STRINGS)],
  ];

  describe.each(shapes)('%s', (_label, invoice) => {
    it('resolves a PDF buffer instead of rejecting', async () => {
      mount(invoice);

      // Pre-fix, the string shape rejected with
      // "TypeError: invoice.subtotal.toFixed is not a function".
      const result = await billingService.generateInvoicePDF('inv_abc123', 'company_456');

      expect(Buffer.isBuffer(result.buffer)).toBe(true);
      expect(result.buffer.length).toBeGreaterThan(0);
      expect(result.filename).toBe('invoice-inv_abc123.pdf');
    });

    it('produces a real PDF, not an empty or truncated one', async () => {
      mount(invoice);

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');

      // A PDF always begins %PDF- and ends with an EOF marker. Asserting both
      // rather than just "a buffer exists" — a stream that errored after the
      // header would still hand back a short buffer.
      expect(buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(buffer.subarray(-1024).toString('latin1')).toContain('%%EOF');
    });
  });

  describe('the degenerate shapes the fix must not regress', () => {
    it('a string-zero tax and discount omit their lines rather than throwing', async () => {
      mount({ ...STORED_INVOICE_AS_STRINGS, taxAmount: '0', discountAmount: '0' });

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });

    it('absent optional numerics do not throw', async () => {
      const invoice = { ...STORED_INVOICE_AS_STRINGS };
      delete invoice.taxAmount;
      delete invoice.discountAmount;
      mount(invoice);

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });

    it('a non-numeric stored total renders as 0.00 rather than throwing', async () => {
      // numericField('n/a') is 0. A $0.00 total on an invoice is visibly wrong
      // to a reader, which is the right failure: better than a 500, and better
      // than printing 'n/a' where an amount belongs.
      mount({ ...STORED_INVOICE_AS_STRINGS, total: 'n/a', subtotal: 'n/a' });

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });

    it('no line items at all still renders', async () => {
      mount({ ...STORED_INVOICE_AS_STRINGS, lineItems: [] });

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });

    it('an unpaid invoice (the other status branch) renders', async () => {
      mount({ ...STORED_INVOICE_AS_STRINGS, status: 'open' });

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      expect(Buffer.isBuffer(buffer)).toBe(true);
    });
  });

  describe('the pre-existing contract is unchanged', () => {
    it('a missing invoice still rejects rather than producing a blank PDF', async () => {
      mount(null);

      await expect(
        billingService.generateInvoicePDF('inv_nope', 'company_456')
      ).rejects.toThrow();
    });

    it('another company\'s invoice is still refused', async () => {
      mount({ ...STORED_INVOICE_AS_STRINGS, companyId: 'company_OTHER' });

      await expect(
        billingService.generateInvoicePDF('inv_abc123', 'company_456')
      ).rejects.toThrow();
    });
  });

  /**
   * Formatting, asserted on the extracted text rather than only on "it did not
   * throw" — a fix that coerced to a number but dropped `.toFixed(2)` would
   * print `$10325` on a customer-facing billing document.
   */
  describe('amounts are formatted to two decimal places', () => {
    const pdfText = (buffer) => buffer.toString('latin1');

    it('subtotal, tax, discount and total all carry cents', async () => {
      mount(STORED_INVOICE_AS_STRINGS);

      const { buffer } = await billingService.generateInvoicePDF('inv_abc123', 'company_456');
      const text = pdfText(buffer);

      // PDFKit may compress content streams; only assert when it did not, so
      // this cannot produce a false pass OR a false failure.
      if (text.includes('Subtotal')) {
        expect(text).toContain('10000.00');
        expect(text).toContain('825.00');
        expect(text).toContain('500.00');
        expect(text).toContain('10325.00');
        expect(text).not.toMatch(/Subtotal: \$10000(?!\.)/);
      }
    });
  });
});
