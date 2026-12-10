/**
 * EquityGrant Controller Unit Tests
 * Issue #77: Create Equity Grant Model and Workflow
 * TDD Red Phase: Tests written before implementation
 */
process.env.SKIP_DB_SETUP = 'true';

// Mock must be before any requires
jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findOneAndDelete: jest.fn(),
  aggregate: jest.fn(),
  count: jest.fn()
}));

jest.mock('../../../services/grantAgreementService', () => ({
  buildGrantAgreement: jest.fn(),
  // Issue #2261: the controller now also stores a ZeroDB artifact for the
  // agreement; default to null (no artifact) so the pre-existing suite, which
  // only asserts inline content, keeps passing.
  storeGrantAgreementArtifact: jest.fn().mockResolvedValue(null)
}));

// Issue #1261: exerciseGrant no longer writes the ledger itself — it delegates
// to EquityGrant.recordExercise, which owns the ceiling check, the price (always
// the grant's own strikePrice, never the caller's), the append-merge of
// exerciseHistory and the retry/verify loop. The model is therefore the right
// boundary to stub in a controller unit test; the real concurrency behaviour is
// covered against the actual read-then-PUT store in
// tests/security/exerciseLedgerLostUpdate.test.js.
jest.mock('../../../models/EquityGrant', () => ({
  recordExercise: jest.fn()
}));

const httpMocks = require('node-mocks-http');
const equityGrantController = require('../../../controllers/equityGrantController');
const databaseAdapter = require('../../../services/databaseAdapter');
const EquityGrant = require('../../../models/EquityGrant');
const grantAgreementService = require('../../../services/grantAgreementService');

describe('EquityGrant Controller', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = { userId: 'user_123', companyId: 'COMP-001', role: 'employee', permissions: [] };
    jest.clearAllMocks();

    // Issue #2273: createEquityGrant now confirms employeeId resolves to a
    // stakeholder in the company via databaseAdapter.find('Stakeholder', …).
    // Default the lookup to a company stakeholder whose stakeholderId matches
    // the EMP-001 used across the valid-flow fixtures, so those keep passing;
    // the "does not resolve" case overrides this with an empty list.
    databaseAdapter.find.mockResolvedValue([
      { stakeholderId: 'EMP-001', companyId: 'COMP-001', name: 'Jane Doe' }
    ]);
  });

  describe('createEquityGrant', () => {
    const validGrantData = {
      grantId: 'GRANT-001',
      employeeId: 'EMP-001',
      companyId: 'COMP-001',
      grantType: 'ISO',
      numberOfShares: 10000,
      strikePrice: 1.50,
      grantDate: '2024-01-15',
      vestingSchedule: {
        vestingStartDate: '2024-01-15',
        vestingPeriodMonths: 48,
        cliffMonths: 12,
        vestingFrequency: 'monthly'
      }
    };

    it('should create an equity grant successfully', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant123', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);

      await equityGrantController.createEquityGrant(req, res);

      expect(databaseAdapter.create).toHaveBeenCalledWith('EquityGrant', expect.objectContaining({
        grantId: validGrantData.grantId,
        employeeId: validGrantData.employeeId
      }));
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData())).toEqual(mockSavedGrant);
    });

    it('should return 400 on validation error', async () => {
      req.body = validGrantData;
      databaseAdapter.create.mockRejectedValue(new Error('Validation error'));

      await equityGrantController.createEquityGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    it('should return 400 when required fields are missing', async () => {
      req.body = { grantId: 'GRANT-001' }; // Missing required fields
      databaseAdapter.create.mockRejectedValue(new Error('Validation error: employeeId is required'));

      await equityGrantController.createEquityGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    // Issue #2273: an empty body must be a 400 that creates NO record — the
    // contract POST /digital-signatures already honours. Before the fix this
    // persisted a junk grant (null employeeId/grantType/numberOfShares) and
    // returned 201.
    describe('required-field validation (#2273)', () => {
      it('returns 400 and creates no grant for an empty body', async () => {
        req.body = {};

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData())).toHaveProperty('error');
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('returns 400 when employeeId is missing', async () => {
        const { employeeId, ...rest } = validGrantData;
        req.body = rest;

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/employeeId/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('returns 400 when grantType is missing', async () => {
        const { grantType, ...rest } = validGrantData;
        req.body = rest;

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/grantType/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('returns 400 for an invalid grantType', async () => {
        req.body = { ...validGrantData, grantType: 'BOGUS' };

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/grantType must be one of/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('accepts every valid grantType', async () => {
        databaseAdapter.create.mockResolvedValue({ _id: 'g', ...validGrantData });
        for (const grantType of require('../../../services/equityGrantService').VALID_GRANT_TYPES) {
          jest.clearAllMocks();
          databaseAdapter.find.mockResolvedValue([{ stakeholderId: 'EMP-001', companyId: 'COMP-001' }]);
          databaseAdapter.create.mockResolvedValue({ _id: 'g', ...validGrantData, grantType });
          res = httpMocks.createResponse();
          req.body = { ...validGrantData, grantType };

          await equityGrantController.createEquityGrant(req, res);

          expect(res.statusCode).toBe(201);
        }
      });

      it('returns 400 when numberOfShares is missing', async () => {
        const { numberOfShares, ...rest } = validGrantData;
        req.body = rest;

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/numberOfShares/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('returns 400 when numberOfShares is zero or negative', async () => {
        for (const bad of [0, -5]) {
          jest.clearAllMocks();
          databaseAdapter.find.mockResolvedValue([{ stakeholderId: 'EMP-001', companyId: 'COMP-001' }]);
          res = httpMocks.createResponse();
          req.body = { ...validGrantData, numberOfShares: bad };

          await equityGrantController.createEquityGrant(req, res);

          expect(res.statusCode).toBe(400);
          expect(JSON.parse(res._getData()).error).toMatch(/numberOfShares must be a positive number/i);
          expect(databaseAdapter.create).not.toHaveBeenCalled();
        }
      });

      it('returns 400 when grantDate is missing', async () => {
        const { grantDate, ...rest } = validGrantData;
        req.body = rest;

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/grantDate/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('returns 400 when employeeId does not resolve to a company stakeholder', async () => {
        databaseAdapter.find.mockResolvedValue([]); // no stakeholders in the company
        req.body = { ...validGrantData, employeeId: 'GHOST-999' };

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/stakeholder/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('surfaces an honest error (400) when the stakeholder lookup itself fails', async () => {
        // A transient DB failure during the resolve check must not be reported
        // as "employee not found" — it is a distinct message, still a 400 via
        // the controller's catch.
        databaseAdapter.find.mockRejectedValue(new Error('zerodb unreachable'));
        req.body = { ...validGrantData };

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(400);
        expect(JSON.parse(res._getData()).error).toMatch(/unable to verify employeeId/i);
        expect(databaseAdapter.create).not.toHaveBeenCalled();
      });

      it('resolves employeeId against the stakeholder row_id shape too (#1064/#1784)', async () => {
        // The grant carries the stakeholder's ZeroDB row_id, not its stakeholderId.
        databaseAdapter.find.mockResolvedValue([
          { stakeholderId: 'stakeholder_abc', row_id: 'row-xyz', companyId: 'COMP-001' }
        ]);
        databaseAdapter.create.mockResolvedValue({ _id: 'g', ...validGrantData, employeeId: 'row-xyz' });
        req.body = { ...validGrantData, employeeId: 'row-xyz' };

        await equityGrantController.createEquityGrant(req, res);

        expect(res.statusCode).toBe(201);
        expect(databaseAdapter.create).toHaveBeenCalledWith('EquityGrant', expect.objectContaining({
          employeeId: 'row-xyz'
        }));
      });
    });
  });

  describe('createEquityGrant - auto-generate document', () => {
    const validGrantData = {
      grantId: 'GRANT-DOC-001',
      employeeId: 'EMP-001',
      companyId: 'COMP-001',
      grantType: 'NSO',
      numberOfShares: 10000,
      strikePrice: 1.50,
      grantDate: '2024-01-15',
      vestingSchedule: {
        vestingStartDate: '2024-01-15',
        vestingPeriodMonths: 48,
        cliffMonths: 12,
        vestingFrequency: 'monthly'
      }
    };

    it('should trigger document generation after grant creation', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-1', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: 'Jane Doe',
        companyName: 'Acme Inc',
        content: 'Agreement text',
        htmlContent: '<p>Agreement text</p>',
        usedFallback: false
      });

      await equityGrantController.createEquityGrant(req, res);

      expect(res.statusCode).toBe(201);

      // Wait for the non-blocking promise to resolve
      await new Promise(resolve => setTimeout(resolve, 50));

      // The grant's own grantType/companyId/templateId are handed to the
      // agreement service (NSO maps to the single hardcoded template).
      expect(grantAgreementService.buildGrantAgreement).toHaveBeenCalledWith(
        mockSavedGrant,
        { templateId: 'TMPL-MPZ0NKFV-41ABB149' }
      );

      // Issue #2256: the persisted document now carries a non-empty rendered
      // body and the grantee's real name — not content:"" / "Unknown".
      expect(databaseAdapter.create).toHaveBeenCalledWith('Document', expect.objectContaining({
        name: 'Stock Option Agreement — Jane Doe',
        type: 'agreement',
        category: 'legal',
        status: 'pending_signature',
        stakeholderId: 'EMP-001',
        companyId: 'COMP-001',
        generatedFrom: 'TMPL-MPZ0NKFV-41ABB149',
        grantId: 'GRANT-DOC-001',
        content: 'Agreement text',
        htmlContent: '<p>Agreement text</p>'
      }));
    });

    it('should use the grantee name resolved by the agreement service', async () => {
      req.body = { ...validGrantData, grantType: 'ISO' };
      const mockSavedGrant = { _id: 'grant-doc-2', ...validGrantData, grantType: 'ISO', status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: 'John Smith',
        companyName: 'Acme Inc',
        content: 'body',
        htmlContent: '<p>body</p>',
        usedFallback: false
      });

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(databaseAdapter.create).toHaveBeenCalledWith('Document', expect.objectContaining({
        name: 'Stock Option Agreement — John Smith'
      }));
    });

    it('should persist the built-in fallback body when the template is missing', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-5', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: 'Elena Petrov',
        companyName: 'Acme Inc',
        content: 'Fallback agreement body for Elena Petrov',
        htmlContent: '<div>Fallback agreement body</div>',
        usedFallback: true
      });

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      const docCall = databaseAdapter.create.mock.calls.find(c => c[0] === 'Document');
      expect(docCall).toBeDefined();
      expect(docCall[1].name).toBe('Stock Option Agreement — Elena Petrov');
      expect(docCall[1].content.length).toBeGreaterThan(0);
      expect(docCall[1].htmlContent.length).toBeGreaterThan(0);
    });

    it('should not generate a document for an unmapped grant type', async () => {
      req.body = { ...validGrantData, grantType: 'WARRANT' };
      const mockSavedGrant = { _id: 'grant-doc-6', ...validGrantData, grantType: 'WARRANT', status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(grantAgreementService.buildGrantAgreement).not.toHaveBeenCalled();
      const docCall = databaseAdapter.create.mock.calls.find(c => c[0] === 'Document');
      expect(docCall).toBeUndefined();
    });

    it('should still create grant when document generation fails', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-3', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockRejectedValue(new Error('Agreement build failed'));

      await equityGrantController.createEquityGrant(req, res);

      // Grant creation should still succeed — document generation is non-blocking.
      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData())).toEqual(mockSavedGrant);
    });

    it('should use Unknown only when no grantee can be resolved', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-4', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: '',
        companyName: '',
        content: 'body',
        htmlContent: '<p>body</p>',
        usedFallback: true
      });

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      expect(databaseAdapter.create).toHaveBeenCalledWith('Document', expect.objectContaining({
        name: 'Stock Option Agreement — Unknown'
      }));
    });

    // Issue #2261: the generated agreement is stored as a real ZeroDB artifact
    // and its reference (fileId/artifactId + size + mimeType) is written onto
    // the document record alongside the inline content.
    it('persists the stored artifact reference on the document record', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-art-1', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: 'Jane Doe',
        companyName: 'Acme Inc',
        content: 'Agreement text',
        htmlContent: '<p>Agreement text</p>',
        usedFallback: false
      });
      grantAgreementService.storeGrantAgreementArtifact.mockResolvedValue({
        fileId: 'file-xyz-789',
        artifactId: 'file-xyz-789',
        fileKey: 'opencap/files/1-agreement.pdf',
        size: 5120,
        mimeType: 'application/pdf',
        fileName: 'stock-option-agreement-Jane-Doe-GRANT-DOC-001.pdf',
        fileContentBase64: 'JVBERi0xLjQK'
      });

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      // The artifact is stored from the built agreement + the saved grant.
      expect(grantAgreementService.storeGrantAgreementArtifact).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'Agreement text' }),
        mockSavedGrant,
        expect.objectContaining({ granteeName: 'Jane Doe' })
      );

      const docCall = databaseAdapter.create.mock.calls.find(c => c[0] === 'Document');
      expect(docCall).toBeDefined();
      expect(docCall[1]).toMatchObject({
        fileId: 'file-xyz-789',
        artifactId: 'file-xyz-789',
        size: 5120,
        fileSize: 5120,
        mimeType: 'application/pdf',
        contentType: 'application/pdf',
        fileName: 'stock-option-agreement-Jane-Doe-GRANT-DOC-001.pdf',
        fileContentBase64: 'JVBERi0xLjQK'
      });
      // Inline content is kept in addition to the artifact.
      expect(docCall[1].content).toBe('Agreement text');
      expect(docCall[1].htmlContent).toBe('<p>Agreement text</p>');
    });

    it('still creates the document with inline content when artifact storage returns null', async () => {
      req.body = validGrantData;
      const mockSavedGrant = { _id: 'grant-doc-art-2', ...validGrantData, status: 'pending' };
      databaseAdapter.create.mockResolvedValue(mockSavedGrant);
      grantAgreementService.buildGrantAgreement.mockResolvedValue({
        granteeName: 'Jane Doe',
        companyName: 'Acme Inc',
        content: 'Agreement text',
        htmlContent: '<p>Agreement text</p>',
        usedFallback: false
      });
      grantAgreementService.storeGrantAgreementArtifact.mockResolvedValue(null);

      await equityGrantController.createEquityGrant(req, res);
      await new Promise(resolve => setTimeout(resolve, 50));

      const docCall = databaseAdapter.create.mock.calls.find(c => c[0] === 'Document');
      expect(docCall).toBeDefined();
      // No artifact fields written (not even as nulls) when storage fails.
      expect(docCall[1].fileId).toBeUndefined();
      expect(docCall[1].artifactId).toBeUndefined();
      expect(docCall[1].content).toBe('Agreement text');
    });
  });

  describe('getEquityGrants', () => {
    // Issue #2259: the full-company list view is a PRIVILEGED-role capability.
    // A plain `employee` now sees only their own grants (employee self-service
    // privacy — covered in equityGrantEmployeeListScope.test.js), so these
    // "whole company" list/filter assertions run as a founder. The file's
    // default `employee` role stays for the getEquityGrantById self-service
    // tests below, which depend on it.
    beforeEach(() => {
      req.user = { userId: 'founder_1', companyId: 'COMP-001', role: 'founder', permissions: [] };
    });

    it('should return all equity grants', async () => {
      const mockGrants = [
        { _id: 'grant1', grantId: 'GRANT-001', employeeId: 'EMP-001', numberOfShares: 10000, companyId: 'COMP-001' },
        { _id: 'grant2', grantId: 'GRANT-002', employeeId: 'EMP-002', numberOfShares: 5000, companyId: 'COMP-001' }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', { companyId: 'COMP-001' });
      expect(res.statusCode).toBe(200);
      // Issue #2270: the list now enriches each grant with its computed vesting
      // position. These mock grants carry no schedule/grantDate, so they take the
      // "no schedule" branch (fully vested). Assert the original fields survive
      // AND the vesting fields are populated (non-null) rather than exact-equals
      // the bare mock, which no longer matches the richer response.
      const body = JSON.parse(res._getData());
      expect(body).toHaveLength(2);
      body.forEach((g, i) => {
        expect(g.grantId).toBe(mockGrants[i].grantId);
        expect(g.numberOfShares).toBe(mockGrants[i].numberOfShares);
        expect(g.vestedShares).not.toBeNull();
        expect(g.vestedPercentage).not.toBeNull();
        expect(g.unvestedShares).not.toBeNull();
      });
    });

    // Issue #2270: the real live grant shape — top-level cliff/vestingDuration/
    // grantDate with a STRING vestingSchedule label — must compute actual vested
    // amounts on the list, not null. This runs the real equityGrantService (the
    // controller suite does not mock it), so it exercises the whole path.
    it('populates ACTUAL vested shares/% for a 36/48-month grant past its cliff (#2270)', async () => {
      const mockGrants = [
        {
          _id: 'g-elena', grantId: 'GRANT-ELENA', companyId: 'COMP-001',
          employeeId: 'stk-elena', numberOfShares: 8000,
          grantDate: '2023-12-01', cliff: 12, vestingDuration: 48,
          vestingSchedule: '4yr-1yr-cliff'
        }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      expect(res.statusCode).toBe(200);
      const [grant] = JSON.parse(res._getData());
      // 2023-12-01 -> at least 36 months ago (test runs 2026-12+), so >= 75%.
      expect(grant.monthsElapsed).toBeGreaterThanOrEqual(36);
      expect(grant.vestedPercentage).toBeGreaterThanOrEqual(75);
      expect(grant.vestedShares).toBeGreaterThanOrEqual(6000);
      expect(grant.vestedShares).toBeLessThan(8000);
      expect(grant.unvestedShares).toBe(8000 - grant.vestedShares);
      // No nulls on any vesting field.
      expect(grant.vestedShares).not.toBeNull();
      expect(grant.vestedPercentage).not.toBeNull();
      expect(grant.monthsElapsed).not.toBeNull();
    });

    it('reports 0 vested before the cliff and 100% past the end date (#2270)', async () => {
      const mockGrants = [
        {
          grantId: 'G-PRECLIFF', companyId: 'COMP-001', employeeId: 'stk-a',
          numberOfShares: 5000, grantDate: '2026-03-01', cliff: 12,
          vestingDuration: 48, vestingSchedule: '4yr-1yr-cliff'
        },
        {
          grantId: 'G-DONE', companyId: 'COMP-001', employeeId: 'stk-b',
          numberOfShares: 1000, grantDate: '2018-01-01', cliff: 12,
          vestingDuration: 48, vestingSchedule: '4yr-1yr-cliff'
        }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      const body = JSON.parse(res._getData());
      const pre = body.find((g) => g.grantId === 'G-PRECLIFF');
      const done = body.find((g) => g.grantId === 'G-DONE');
      expect(pre.vestedShares).toBe(0);
      expect(pre.vestedPercentage).toBe(0);
      expect(pre.unvestedShares).toBe(5000);
      expect(done.vestedShares).toBe(1000);
      expect(done.vestedPercentage).toBe(100);
      expect(done.unvestedShares).toBe(0);
    });

    it('should filter grants by employeeId', async () => {
      req.query = { employeeId: 'EMP-001' };
      const mockGrants = [
        { _id: 'grant1', grantId: 'GRANT-001', employeeId: 'EMP-001', numberOfShares: 10000, companyId: 'COMP-001' }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', { companyId: 'COMP-001', employeeId: 'EMP-001' });
      expect(res.statusCode).toBe(200);
    });

    it('should filter grants by status', async () => {
      req.query = { status: 'active' };
      const mockGrants = [
        { _id: 'grant1', grantId: 'GRANT-001', status: 'active', companyId: 'COMP-001' }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', { companyId: 'COMP-001', status: 'active' });
      expect(res.statusCode).toBe(200);
    });

    it('should filter grants by companyId', async () => {
      req.query = { companyId: 'COMP-001' };
      const mockGrants = [
        { _id: 'grant1', grantId: 'GRANT-001', companyId: 'COMP-001' }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getEquityGrants(req, res);

      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', { companyId: 'COMP-001' });
      expect(res.statusCode).toBe(200);
    });

    it('should return empty array when no grants exist', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await equityGrantController.getEquityGrants(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual([]);
    });

    it('should return 500 on database error', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await equityGrantController.getEquityGrants(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('getEquityGrantById', () => {
    it('should return equity grant by ID', async () => {
      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        // userId matches req.user.userId so employee self-service check passes
        userId: 'user_123',
        // Issue #970: assertCompanyOwnership now denies a resource whose tenancy
        // cannot be determined, so the fixture needs the caller's companyId.
        companyId: 'COMP-001',
        numberOfShares: 10000
      };
      req.params = { id: 'grant123' };
      databaseAdapter.findById.mockResolvedValue(mockGrant);

      await equityGrantController.getEquityGrantById(req, res);

      expect(databaseAdapter.findById).toHaveBeenCalledWith('EquityGrant', 'grant123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockGrant);
    });

    it('should return 404 when grant not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findById.mockResolvedValue(null);

      await equityGrantController.getEquityGrantById(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity grant not found');
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 'grant123' };
      databaseAdapter.findById.mockRejectedValue(new Error('Database error'));

      await equityGrantController.getEquityGrantById(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('updateEquityGrant', () => {
    it('should update equity grant successfully', async () => {
      req.params = { id: 'grant123' };
      req.body = { numberOfShares: 15000 };
      const mockUpdatedGrant = {
        _id: 'grant123',
        grantId: 'GRANT-001',
        numberOfShares: 15000
      };
      // Issue #1202: this fixture used to stub the pre-fetch as `null`, with the
      // comment "ownership guard skips (no existing record to check)" — the
      // bypass written down as though it were the intended contract. An
      // unresolvable id no longer reaches the write at all (#970: tenancy that
      // cannot be established is denied, not assumed), so the happy path must
      // resolve a real grant in the caller's own company, which is what
      // production always has.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001', numberOfShares: 10000,
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedGrant);

      await equityGrantController.updateEquityGrant(req, res);

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalledWith(
        'EquityGrant',
        'grant123',
        req.body,
        { new: true }
      );
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toEqual(mockUpdatedGrant);
    });

    it('should return 404 when grant not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { numberOfShares: 15000 };
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await equityGrantController.updateEquityGrant(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity grant not found');
    });

    it('should return 400 on validation error', async () => {
      req.params = { id: 'grant123' };
      req.body = { numberOfShares: -1000 };
      // Issue #1202: the grant has to RESOLVE for the write to be reached at
      // all, so the validation error this case is about can only come from the
      // write. Previously the pre-fetch was left unstubbed (undefined), which
      // the old conditional guard treated as "skip the check".
      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001',
      });
      databaseAdapter.findByIdAndUpdate.mockRejectedValue(new Error('Validation error'));

      await equityGrantController.updateEquityGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('deleteEquityGrant', () => {
    it('should delete equity grant successfully', async () => {
      req.params = { id: 'grant123' };
      const mockDeletedGrant = { _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001' };
      // Issue #1202: see updateEquityGrant above — the pre-fetch must resolve
      // an owned grant for the delete to be reached, rather than being stubbed
      // null to make the old conditional guard absent itself.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001',
      });
      databaseAdapter.findByIdAndDelete.mockResolvedValue(mockDeletedGrant);

      await equityGrantController.deleteEquityGrant(req, res);

      expect(databaseAdapter.findByIdAndDelete).toHaveBeenCalledWith('EquityGrant', 'grant123');
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity grant deleted');
    });

    it('should return 404 when grant not found', async () => {
      req.params = { id: 'nonexistent' };
      databaseAdapter.findById.mockResolvedValue(null);
      databaseAdapter.findByIdAndDelete.mockResolvedValue(null);

      await equityGrantController.deleteEquityGrant(req, res);

      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res._getData())).toHaveProperty('message', 'Equity grant not found');
    });

    it('should return 500 on database error', async () => {
      req.params = { id: 'grant123' };
      // Issue #1202: the grant must resolve for the delete to be reached, so
      // the database error under test can only come from the delete itself.
      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001',
      });
      databaseAdapter.findByIdAndDelete.mockRejectedValue(new Error('Database error'));

      await equityGrantController.deleteEquityGrant(req, res);

      expect(res.statusCode).toBe(500);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });

  describe('updateGrantStatus', () => {
    // Issue #913: these five handlers now resolve-then-authorize, so the
    // resolution read has to be stubbed with a grant in the caller's own
    // company. Previously updateGrantStatus wrote with no read at all, which is
    // exactly why its tests needed no findById stub — the absence of the stub
    // was a faithful record of the missing check.
    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123', grantId: 'GRANT-001', companyId: 'COMP-001',
        status: 'active', numberOfShares: 10000, exercisedShares: 0,
      });
    });

    it('should update grant status to approved', async () => {
      req.params = { id: 'grant123' };
      req.body = { status: 'approved' };
      const mockUpdatedGrant = {
        _id: 'grant123',
        grantId: 'GRANT-001',
        status: 'approved',
        approvedDate: expect.any(String)
      };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedGrant);

      await equityGrantController.updateGrantStatus(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).status).toBe('approved');
    });

    it('should update grant status to active', async () => {
      req.params = { id: 'grant123' };
      req.body = { status: 'active' };
      const mockUpdatedGrant = {
        _id: 'grant123',
        grantId: 'GRANT-001',
        status: 'active'
      };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedGrant);

      await equityGrantController.updateGrantStatus(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).status).toBe('active');
    });

    it('should update grant status to cancelled', async () => {
      req.params = { id: 'grant123' };
      req.body = { status: 'cancelled', cancellationReason: 'Employee terminated' };
      const mockUpdatedGrant = {
        _id: 'grant123',
        grantId: 'GRANT-001',
        status: 'cancelled',
        cancellationReason: 'Employee terminated'
      };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(mockUpdatedGrant);

      await equityGrantController.updateGrantStatus(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).status).toBe('cancelled');
    });

    it('should return 400 for invalid status', async () => {
      req.params = { id: 'grant123' };
      req.body = { status: 'invalid_status' };

      await equityGrantController.updateGrantStatus(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    it('should return 404 when grant not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { status: 'approved' };
      databaseAdapter.findByIdAndUpdate.mockResolvedValue(null);

      await equityGrantController.updateGrantStatus(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('exerciseGrant', () => {
    // Issue #913: each case below stubs its own grant state, so each needed a
    // companyId added — these fixtures carried none, a shape production never
    // produces since createEquityGrant writes one. Without the company the new
    // ownership check correctly denies them (#970: tenancy that cannot be
    // established is denied, not assumed).

    it('should exercise shares from a grant', async () => {
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 2500, exercisePrice: 5.00 };

      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        numberOfShares: 10000,
        strikePrice: 1.25,
        exercisedShares: 0,
        status: 'active'
      };

      const mockUpdatedGrant = {
        ...mockGrant,
        exercisedShares: 2500
      };

      // First read authorizes the grant; the read after the ledger write
      // answers the client with the grant as it now stands.
      databaseAdapter.findById
        .mockResolvedValueOnce(mockGrant)
        .mockResolvedValueOnce(mockUpdatedGrant);
      EquityGrant.recordExercise.mockResolvedValue({ acknowledged: true, modifiedCount: 1, matchedCount: 1 });

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData()).exercisedShares).toBe(2500);
    });

    it('writes the ledger through the shared model helper, not locally (#1261)', async () => {
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 2500, paymentMethod: 'wire', notes: 'partial' };

      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        numberOfShares: 10000,
        strikePrice: 1.25,
        exercisedShares: 0,
        exerciseHistory: [{ sharesExercised: 100 }],
        status: 'active'
      };

      databaseAdapter.findById.mockResolvedValue(mockGrant);
      EquityGrant.recordExercise.mockResolvedValue({ acknowledged: true, modifiedCount: 1, matchedCount: 1 });

      await equityGrantController.exerciseGrant(req, res);

      // The handler must delegate rather than carry a second read-validate-write
      // against exercisedShares/exerciseHistory — that duplication was both the
      // race and the reason #1234's price fix missed this path.
      expect(EquityGrant.recordExercise).toHaveBeenCalledWith('GRANT-001', expect.objectContaining({
        sharesExercised: 2500,
        paymentMethod: 'wire',
        notes: 'partial'
      }));

      // And it must not write those fields itself any more.
      const ledgerWrites = databaseAdapter.findByIdAndUpdate.mock.calls.filter(([, , update]) =>
        update && ('exercisedShares' in update || 'exerciseHistory' in update)
      );
      expect(ledgerWrites).toHaveLength(0);
    });

    it('never forwards a caller-supplied exercisePrice to the ledger (#1234/#1261)', async () => {
      // This path used to do `exercisePrice || grant.strikePrice`, PREFERRING
      // the caller's figure — #1234 fixed only the model helper. The body value
      // must now be ignored entirely, not merely deprioritised.
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 1000, exercisePrice: 0.01 };

      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        numberOfShares: 10000,
        strikePrice: 10.00,
        exercisedShares: 0,
        status: 'active'
      };

      databaseAdapter.findById.mockResolvedValue(mockGrant);
      EquityGrant.recordExercise.mockResolvedValue({ acknowledged: true, modifiedCount: 1, matchedCount: 1 });

      await equityGrantController.exerciseGrant(req, res);

      const [, passed] = EquityGrant.recordExercise.mock.calls[0];
      expect(passed).not.toHaveProperty('exercisePrice');
      expect(passed).not.toHaveProperty('totalCost');
      expect(JSON.stringify(passed)).not.toContain('0.01');
    });

    it('returns 409 when a contended exercise loses its retries (#1261)', async () => {
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 1000 };

      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        numberOfShares: 10000,
        strikePrice: 1.25,
        exercisedShares: 0,
        status: 'active'
      });

      const conflict = new Error('grant was modified concurrently');
      conflict.code = 'VERSION_CONFLICT';
      EquityGrant.recordExercise.mockRejectedValue(conflict);

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(409);
      expect(JSON.parse(res._getData()).code).toBe('VERSION_CONFLICT');
    });

    it('surfaces the model ceiling check as a 400, not a 500 (#1261)', async () => {
      // The authoritative overshoot refusal now comes from recordExercise,
      // evaluated against the state as re-read at write time.
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 500 };

      databaseAdapter.findById.mockResolvedValue({
        _id: 'grant123',
        companyId: 'COMP-001',
        grantId: 'GRANT-001',
        numberOfShares: 10000,
        strikePrice: 1.25,
        exercisedShares: 0,
        status: 'active'
      });

      EquityGrant.recordExercise.mockRejectedValue(
        new Error('Cannot exercise more shares than available')
      );

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData()).error).toMatch(/more shares than available/);
    });

    it('should return 400 when exercising more shares than available', async () => {
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 15000, exercisePrice: 5.00 };

      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        numberOfShares: 10000,
        exercisedShares: 0,
        status: 'active'
      };

      databaseAdapter.findById.mockResolvedValue(mockGrant);

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    it('should return 400 when grant is not active', async () => {
      req.params = { id: 'grant123' };
      req.body = { sharesToExercise: 2500, exercisePrice: 5.00 };

      const mockGrant = {
        _id: 'grant123',
        companyId: 'COMP-001',
        numberOfShares: 10000,
        exercisedShares: 0,
        status: 'pending'
      };

      databaseAdapter.findById.mockResolvedValue(mockGrant);

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });

    it('should return 404 when grant not found', async () => {
      req.params = { id: 'nonexistent' };
      req.body = { sharesToExercise: 2500, exercisePrice: 5.00 };

      databaseAdapter.findById.mockResolvedValue(null);

      await equityGrantController.exerciseGrant(req, res);

      expect(res.statusCode).toBe(404);
    });
  });

  describe('getGrantsByEmployee', () => {
    it('should return all grants for an employee', async () => {
      req.params = { employeeId: 'EMP-001' };
      const mockGrants = [
        { _id: 'grant1', grantId: 'GRANT-001', employeeId: 'EMP-001', numberOfShares: 10000, companyId: 'COMP-001' },
        { _id: 'grant2', grantId: 'GRANT-002', employeeId: 'EMP-001', numberOfShares: 5000, companyId: 'COMP-001' }
      ];
      databaseAdapter.find.mockResolvedValue(mockGrants);

      await equityGrantController.getGrantsByEmployee(req, res);

      // Issue #913: the query previously carried employeeId ALONE, so any
      // caller the route admits could list another company's grants for an
      // employee id they guessed. The company is now part of the query.
      expect(databaseAdapter.find).toHaveBeenCalledWith('EquityGrant', {
        employeeId: 'EMP-001',
        companyId: 'COMP-001'
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res._getData())).toHaveLength(2);
    });

    it('should return 500 on database error', async () => {
      req.params = { employeeId: 'EMP-001' };
      databaseAdapter.find.mockRejectedValue(new Error('Database error'));

      await equityGrantController.getGrantsByEmployee(req, res);

      expect(res.statusCode).toBe(500);
    });
  });

  describe('getGrantTemplates', () => {
    it('should return available grant templates', async () => {
      await equityGrantController.getGrantTemplates(req, res);

      expect(res.statusCode).toBe(200);
      const templates = JSON.parse(res._getData());
      expect(templates).toBeInstanceOf(Array);
      expect(templates.length).toBeGreaterThan(0);
    });

    it('should include standard templates', async () => {
      await equityGrantController.getGrantTemplates(req, res);

      const templates = JSON.parse(res._getData());
      const templateNames = templates.map(t => t.name);

      expect(templateNames).toContain('Standard ISO - 4 Year Vesting');
      expect(templateNames).toContain('Standard NSO - 4 Year Vesting');
      expect(templateNames).toContain('Standard RSU - 4 Year Vesting');
    });
  });

  describe('createGrantFromTemplate', () => {
    it('should create a grant from template', async () => {
      req.body = {
        templateName: 'Standard ISO - 4 Year Vesting',
        employeeId: 'EMP-001',
        companyId: 'COMP-001',
        numberOfShares: 10000,
        strikePrice: 1.50,
        grantDate: '2024-01-15'
      };

      const mockSavedGrant = {
        _id: 'grant123',
        grantId: expect.any(String),
        employeeId: 'EMP-001',
        companyId: 'COMP-001',
        grantType: 'ISO',
        numberOfShares: 10000,
        strikePrice: 1.50,
        vestingSchedule: {
          vestingPeriodMonths: 48,
          cliffMonths: 12,
          vestingFrequency: 'monthly'
        },
        status: 'pending'
      };

      databaseAdapter.create.mockResolvedValue(mockSavedGrant);

      await equityGrantController.createGrantFromTemplate(req, res);

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res._getData()).grantType).toBe('ISO');
    });

    it('should return 400 for invalid template name', async () => {
      req.body = {
        templateName: 'Invalid Template',
        employeeId: 'EMP-001',
        companyId: 'COMP-001',
        numberOfShares: 10000,
        strikePrice: 1.50,
        grantDate: '2024-01-15'
      };

      await equityGrantController.createGrantFromTemplate(req, res);

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res._getData())).toHaveProperty('error');
    });
  });
});
