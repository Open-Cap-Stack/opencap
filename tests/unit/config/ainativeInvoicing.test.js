const { isAinativeInvoicingEnabled } = require('../../../config/ainativeInvoicing');

describe('config/ainativeInvoicing', () => {
  const original = process.env.AINATIVE_INVOICING_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = original;
  });

  it('defaults to false (unset)', () => {
    delete process.env.AINATIVE_INVOICING_ENABLED;
    expect(isAinativeInvoicingEnabled()).toBe(false);
  });

  it('is true only for the exact string "true"', () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    expect(isAinativeInvoicingEnabled()).toBe(true);
  });

  it('a typo or truthy-but-wrong value fails SAFE (false), never true', () => {
    process.env.AINATIVE_INVOICING_ENABLED = 'TRUE';
    expect(isAinativeInvoicingEnabled()).toBe(false);
    process.env.AINATIVE_INVOICING_ENABLED = '1';
    expect(isAinativeInvoicingEnabled()).toBe(false);
  });
});
