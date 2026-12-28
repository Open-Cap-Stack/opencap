const { isAinativeInvoicingEnabled } = require('../../../config/ainativeInvoicing');

describe('config/ainativeInvoicing', () => {
  const originalFlag = process.env.AINATIVE_INVOICING_ENABLED;
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.AINATIVE_INVOICING_ENABLED;
    else process.env.AINATIVE_INVOICING_ENABLED = originalFlag;
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('defaults to false (unset)', () => {
    delete process.env.AINATIVE_INVOICING_ENABLED;
    expect(isAinativeInvoicingEnabled()).toBe(false);
  });

  it('is true for the exact string "true" outside production', () => {
    process.env.NODE_ENV = 'test';
    process.env.AINATIVE_INVOICING_ENABLED = 'true';
    expect(isAinativeInvoicingEnabled()).toBe(true);
  });

  it('a typo or truthy-but-wrong value fails SAFE (false), never true', () => {
    process.env.NODE_ENV = 'test';
    process.env.AINATIVE_INVOICING_ENABLED = 'TRUE';
    expect(isAinativeInvoicingEnabled()).toBe(false);
    process.env.AINATIVE_INVOICING_ENABLED = '1';
    expect(isAinativeInvoicingEnabled()).toBe(false);
  });

  describe('production safety: the flag cannot be true while the client is a mock', () => {
    it('THE GUARANTEE: AINATIVE_INVOICING_ENABLED=true in production is refused while ainativeInvoicingClient.IS_MOCK is true', () => {
      jest.resetModules();
      jest.doMock('../../../services/ainativeInvoicingClient', () => ({ IS_MOCK: true }));
      process.env.NODE_ENV = 'production';
      process.env.AINATIVE_INVOICING_ENABLED = 'true';

      // A paid invoice written to a mock's in-memory store would be lost at
      // the next deploy/restart -- real money, not a cosmetic gap. The real
      // client (issue #2370) sets IS_MOCK: false, so this guard is exercised
      // here against an explicitly re-mocked client, not the default export.
      const { isAinativeInvoicingEnabled: isEnabledWithMock } = require('../../../config/ainativeInvoicing');
      expect(isEnabledWithMock()).toBe(false);

      jest.dontMock('../../../services/ainativeInvoicingClient');
      jest.resetModules();
    });

    it('logs a warning when production + the flag is set + the client is still a mock', () => {
      jest.resetModules();
      jest.doMock('../../../services/ainativeInvoicingClient', () => ({ IS_MOCK: true }));
      process.env.NODE_ENV = 'production';
      process.env.AINATIVE_INVOICING_ENABLED = 'true';
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

      const { isAinativeInvoicingEnabled: isEnabledWithMock } = require('../../../config/ainativeInvoicing');
      isEnabledWithMock();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('mock'));
      warnSpy.mockRestore();
      jest.dontMock('../../../services/ainativeInvoicingClient');
      jest.resetModules();
    });

    it('outside production, true + mock is still allowed (how this got built and tested pre-#2370)', () => {
      jest.resetModules();
      jest.doMock('../../../services/ainativeInvoicingClient', () => ({ IS_MOCK: true }));
      process.env.NODE_ENV = 'test';
      process.env.AINATIVE_INVOICING_ENABLED = 'true';

      const { isAinativeInvoicingEnabled: isEnabledWithMock } = require('../../../config/ainativeInvoicing');
      expect(isEnabledWithMock()).toBe(true);

      jest.dontMock('../../../services/ainativeInvoicingClient');
      jest.resetModules();
    });

    it('in production, the flag is allowed once the client is no longer a mock', () => {
      jest.resetModules();
      jest.doMock('../../../services/ainativeInvoicingClient', () => ({ IS_MOCK: false }));
      process.env.NODE_ENV = 'production';
      process.env.AINATIVE_INVOICING_ENABLED = 'true';

      const { isAinativeInvoicingEnabled: isEnabledWithRealClient } = require('../../../config/ainativeInvoicing');
      expect(isEnabledWithRealClient()).toBe(true);

      jest.dontMock('../../../services/ainativeInvoicingClient');
      jest.resetModules();
    });

    it('issue #2370: the SHIPPED ainativeInvoicingClient (no mocking) reports IS_MOCK: false, so production can enable the flag today', () => {
      jest.resetModules();
      const realClient = require('../../../services/ainativeInvoicingClient');
      expect(realClient.IS_MOCK).toBe(false);

      process.env.NODE_ENV = 'production';
      process.env.AINATIVE_INVOICING_ENABLED = 'true';
      const { isAinativeInvoicingEnabled: isEnabledForReal } = require('../../../config/ainativeInvoicing');
      expect(isEnabledForReal()).toBe(true);

      jest.resetModules();
    });
  });
});
