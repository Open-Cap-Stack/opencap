/**
 * Grant Agreement Service unit tests
 * Issue #2256: auto-generated grant agreement has empty content + "Unknown"
 * grantee name.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  find: jest.fn()
}));

jest.mock('../../../services/documentTemplateService', () => ({
  generateDocument: jest.fn()
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const documentTemplateService = require('../../../services/documentTemplateService');
const grantAgreementService = require('../../../services/grantAgreementService');

const COMPANY_ID = 'COMP-001';

// find() is called twice inside buildGrantAgreement: first for 'Stakeholder',
// then for 'Company'. This helper routes the mock by model name.
function routeFind({ stakeholders = [], companies = [] }) {
  databaseAdapter.find.mockImplementation(async (model) => {
    if (model === 'Stakeholder') return stakeholders;
    if (model === 'Company') return companies;
    return [];
  });
}

describe('grantAgreementService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('resolveGranteeName', () => {
    it('resolves by stakeholderId', async () => {
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'SH-1');
      expect(name).toBe('Elena Petrov');
    });

    it('resolves when employeeId holds the stakeholder _id (#1064 shape)', async () => {
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', _id: 'internal-abc', companyId: COMPANY_ID, name: 'Ayori Selassie' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'internal-abc');
      expect(name).toBe('Ayori Selassie');
    });

    it('resolves when employeeId holds the ZeroDB row_id (#1784 shape)', async () => {
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', row_id: 'row-xyz', companyId: COMPANY_ID, name: 'Karsten Wade' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'row-xyz');
      expect(name).toBe('Karsten Wade');
    });

    it('does NOT cross companies even when ZeroDB substring-matches the read', async () => {
      // ZeroDB returns a different company's row; the exact-company guard must
      // keep it out of the index so its name never leaks.
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', companyId: 'OTHER-CO', name: 'Rival Person' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'SH-1');
      expect(name).toBe('');
    });

    it('falls back to legalName when name is absent', async () => {
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', companyId: COMPANY_ID, legalName: 'Elena V. Petrov' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'SH-1');
      expect(name).toBe('Elena V. Petrov');
    });

    it('falls back to firstName + lastName when name is absent', async () => {
      databaseAdapter.find.mockResolvedValue([
        { stakeholderId: 'SH-1', companyId: COMPANY_ID, firstName: 'Elena', lastName: 'Petrov' }
      ]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'SH-1');
      expect(name).toBe('Elena Petrov');
    });

    it('returns empty string when the stakeholder cannot be found', async () => {
      databaseAdapter.find.mockResolvedValue([]);
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'MISSING');
      expect(name).toBe('');
    });

    it('returns empty string (never throws) when the lookup errors', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('db down'));
      const name = await grantAgreementService.resolveGranteeName(COMPANY_ID, 'SH-1');
      expect(name).toBe('');
    });

    it('returns empty string when companyId or employeeId is missing', async () => {
      expect(await grantAgreementService.resolveGranteeName('', 'SH-1')).toBe('');
      expect(await grantAgreementService.resolveGranteeName(COMPANY_ID, '')).toBe('');
    });
  });

  describe('resolveCompanyName', () => {
    it('resolves the CompanyName field', async () => {
      databaseAdapter.find.mockResolvedValue([
        { companyId: COMPANY_ID, CompanyName: 'Acme, Inc.' }
      ]);
      const name = await grantAgreementService.resolveCompanyName(COMPANY_ID);
      expect(name).toBe('Acme, Inc.');
    });

    it('returns empty string when the company cannot be found', async () => {
      databaseAdapter.find.mockResolvedValue([]);
      expect(await grantAgreementService.resolveCompanyName(COMPANY_ID)).toBe('');
    });

    it('returns empty string (never throws) when the lookup errors', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('db down'));
      expect(await grantAgreementService.resolveCompanyName(COMPANY_ID)).toBe('');
    });
  });

  describe('describeVesting', () => {
    it('summarises period, cliff and frequency', () => {
      const text = grantAgreementService.describeVesting({
        vestingPeriodMonths: 48,
        cliffMonths: 12,
        vestingFrequency: 'monthly'
      });
      expect(text).toContain('48 months');
      expect(text).toContain('12-month cliff');
      expect(text).toContain('monthly');
    });

    it('returns "Not specified" for an empty schedule', () => {
      expect(grantAgreementService.describeVesting(null)).toBe('Not specified');
      expect(grantAgreementService.describeVesting({})).toBe('Not specified');
    });
  });

  describe('formatPrice', () => {
    it('formats a numeric price', () => {
      expect(grantAgreementService.formatPrice(1.5)).toBe('$1.50');
    });
    it('returns empty for no price (RSU)', () => {
      expect(grantAgreementService.formatPrice(undefined)).toBe('');
      expect(grantAgreementService.formatPrice(null)).toBe('');
      expect(grantAgreementService.formatPrice('')).toBe('');
    });
  });

  describe('buildGrantAgreement', () => {
    const grant = {
      companyId: COMPANY_ID,
      employeeId: 'SH-1',
      grantType: 'ISO',
      numberOfShares: 10000,
      strikePrice: 1.5,
      grantDate: '2026-01-15',
      vestingSchedule: { vestingPeriodMonths: 48, cliffMonths: 12, vestingFrequency: 'monthly' }
    };

    it('renders the DB template when it produces a non-empty body', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });
      documentTemplateService.generateDocument.mockResolvedValue({
        content: 'Rendered by template',
        htmlContent: '<p>Rendered by template</p>'
      });

      const result = await grantAgreementService.buildGrantAgreement(grant, { templateId: 'TMPL-X' });

      expect(result.granteeName).toBe('Elena Petrov');
      expect(result.companyName).toBe('Acme Inc');
      expect(result.usedFallback).toBe(false);
      expect(result.content).toBe('Rendered by template');
      expect(result.htmlContent).toBe('<p>Rendered by template</p>');

      // The variables handed to the template carry the real substituted values.
      const [, vars] = documentTemplateService.generateDocument.mock.calls[0];
      expect(vars.granteeName).toBe('Elena Petrov');
      expect(vars.companyName).toBe('Acme Inc');
      expect(vars.numberOfShares).toBe(10000);
      expect(vars.strikePrice).toBe('$1.50');
    });

    it('falls back to the built-in agreement when the template is missing', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });
      documentTemplateService.generateDocument.mockRejectedValue(new Error('Template not found'));

      const result = await grantAgreementService.buildGrantAgreement(grant, { templateId: 'TMPL-MISSING' });

      expect(result.usedFallback).toBe(true);
      // Non-empty body containing the substituted grant values.
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.htmlContent.length).toBeGreaterThan(0);
      expect(result.content).toContain('Elena Petrov');
      expect(result.content).toContain('Acme Inc');
      expect(result.content).toContain('10000');
      expect(result.content).toContain('$1.50');
      expect(result.content).toContain('48 months');
      expect(result.htmlContent).toContain('Elena Petrov');
    });

    it('falls back when the template renders an empty body (the live bug)', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });
      documentTemplateService.generateDocument.mockResolvedValue({ content: '', htmlContent: '' });

      const result = await grantAgreementService.buildGrantAgreement(grant, { templateId: 'TMPL-EMPTY' });

      expect(result.usedFallback).toBe(true);
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.htmlContent.length).toBeGreaterThan(0);
    });

    it('resolves the grantee name even when employeeId holds the row_id', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', row_id: 'row-xyz', companyId: COMPANY_ID, name: 'Ayori Selassie' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });
      documentTemplateService.generateDocument.mockResolvedValue({ content: '', htmlContent: '' });

      const result = await grantAgreementService.buildGrantAgreement(
        { ...grant, employeeId: 'row-xyz' },
        { templateId: 'TMPL-EMPTY' }
      );

      expect(result.granteeName).toBe('Ayori Selassie');
      expect(result.content).toContain('Ayori Selassie');
    });

    it('still renders a usable body when the grantee cannot be resolved', async () => {
      routeFind({ stakeholders: [], companies: [] });
      documentTemplateService.generateDocument.mockResolvedValue({ content: '', htmlContent: '' });

      const result = await grantAgreementService.buildGrantAgreement(grant, { templateId: 'TMPL-EMPTY' });

      expect(result.granteeName).toBe('');
      expect(result.usedFallback).toBe(true);
      expect(result.content.length).toBeGreaterThan(0);
    });

    it('handles an RSU grant with no strike price', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });
      documentTemplateService.generateDocument.mockResolvedValue({ content: '', htmlContent: '' });

      const rsu = { ...grant, grantType: 'RSU', strikePrice: undefined };
      const result = await grantAgreementService.buildGrantAgreement(rsu, { templateId: 'TMPL-EMPTY' });

      expect(result.content).not.toContain('$undefined');
      expect(result.content).toContain('Restricted Stock Unit');
    });

    it('does not call the template service when no templateId is given', async () => {
      routeFind({
        stakeholders: [{ stakeholderId: 'SH-1', companyId: COMPANY_ID, name: 'Elena Petrov' }],
        companies: [{ companyId: COMPANY_ID, CompanyName: 'Acme Inc' }]
      });

      const result = await grantAgreementService.buildGrantAgreement(grant, {});

      expect(documentTemplateService.generateDocument).not.toHaveBeenCalled();
      expect(result.usedFallback).toBe(true);
      expect(result.content.length).toBeGreaterThan(0);
    });
  });

  describe('renderBuiltInAgreement', () => {
    it('escapes HTML in interpolated values', () => {
      const out = grantAgreementService.renderBuiltInAgreement({
        granteeName: '<script>x</script>',
        companyName: 'A & B',
        grantTypeText: 'ISO',
        numberOfShares: 100,
        priceText: '$1.00',
        grantDate: '2026-01-01',
        vestingText: '48 months'
      });
      expect(out.htmlContent).toContain('&lt;script&gt;');
      expect(out.htmlContent).toContain('A &amp; B');
      expect(out.htmlContent).not.toContain('<script>x</script>');
    });
  });
});
