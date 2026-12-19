/**
 * Sila Controller Unit Tests — Issue #2283 (ACH integration phase 2)
 *
 * SANDBOX ONLY. The silaService is fully mocked here — no live Sila calls, no
 * HTTP, no signing — so these tests exercise ONLY the controller's validation,
 * service wiring, response shaping, and the key-leak guarantees.
 */
process.env.SKIP_DB_SETUP = 'true';
// silaService hard-refuses to load unless pointed at the sandbox (#2281 guard).
// Even an auto-mock evaluates the real module once to build its surface, so the
// sandbox env MUST be set before requiring anything that pulls it in.
process.env.SILA_ENV = 'sandbox';
process.env.SILA_BASE_URL = 'https://sandbox.silamoney.com/0.2';
process.env.SILA_APP_HANDLE = 'ainative';
process.env.SILA_PRIVATE_KEY =
  '0000000000000000000000000000000000000000000000000000000000000001';

jest.mock('../../../services/silaService');

const httpMocks = require('node-mocks-http');
const silaService = require('../../../services/silaService');
const controller = require('../../../controllers/silaController');

describe('silaController', () => {
  let req, res;

  beforeEach(() => {
    req = httpMocks.createRequest();
    res = httpMocks.createResponse();
    req.user = { userId: 'user_123', companyId: 'company_456', role: 'admin' };
    jest.clearAllMocks();
  });

  // =========================================================================
  // GET /status — THE key acceptance criterion: a real signed sandbox call.
  // =========================================================================
  describe('getStatus', () => {
    it('returns ok:true env:sandbox when ping succeeds', async () => {
      silaService.ping.mockResolvedValue({
        ok: true,
        env: 'sandbox',
        baseUrl: 'https://sandbox.silamoney.com/0.2',
        status: 'SUCCESS',
      });

      await controller.getStatus(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.ok).toBe(true);
      expect(data.env).toBe('sandbox');
      expect(data.baseUrl).toBe('https://sandbox.silamoney.com/0.2');
      expect(data.status).toBe('SUCCESS');
      expect(silaService.ping).toHaveBeenCalledTimes(1);
    });

    it('returns ok:false with the error (not a 500) when the sandbox call fails', async () => {
      silaService.ping.mockResolvedValue({
        ok: false,
        env: 'sandbox',
        baseUrl: 'https://sandbox.silamoney.com/0.2',
        error: 'Sila API authentication failed (bad signature or app handle)',
      });

      await controller.getStatus(req, res);

      expect(res.statusCode).toBe(200);
      const data = res._getJSONData();
      expect(data.ok).toBe(false);
      expect(data.error).toMatch(/authentication/i);
    });

    it('NEVER exposes key material in the status response', async () => {
      silaService.ping.mockResolvedValue({
        ok: true, env: 'sandbox', baseUrl: 'https://sandbox.silamoney.com/0.2', status: 'SUCCESS',
      });
      await controller.getStatus(req, res);
      const raw = JSON.stringify(res._getJSONData()).toLowerCase();
      expect(raw).not.toContain('private');
      expect(raw).not.toContain('authsignature');
      expect(raw).not.toContain('api_key');
    });

    it('falls back to 500 only if ping itself throws', async () => {
      silaService.ping.mockRejectedValue(new Error('unexpected'));
      await controller.getStatus(req, res);
      expect(res.statusCode).toBe(500);
    });
  });

  // =========================================================================
  // POST /entities — register individual / business + persist + optional KYC.
  // =========================================================================
  describe('registerEntity', () => {
    const indivResult = {
      response: { status: 'SUCCESS', user_handle: 'lp_jane' },
      userHandle: 'lp_jane',
      wallet: { privateKey: 'deadbeef'.repeat(8), address: '0xabc0000000000000000000000000000000000000' },
    };

    it('registers an individual, persists it, and returns NO key material', async () => {
      req.body = {
        type: 'individual',
        user_handle: 'lp_jane',
        first_name: 'IND',
        last_name: 'CVI 10',
        email: 'jane@example.com',
        phone: '1234567890',
        birthdate: '1990-01-01',
        ssn: '123451111',
        address: { street_address_1: '1 A St', city: 'Austin', state: 'TX', postal_code: '78701', country: 'US' },
      };
      silaService.registerUser.mockResolvedValue(indivResult);
      silaService.persistEntity.mockResolvedValue({ userHandle: 'lp_jane' });

      await controller.registerEntity(req, res);

      expect(res.statusCode).toBe(201);
      const data = res._getJSONData();
      expect(data.handle).toBe('lp_jane');
      expect(data.type).toBe('individual');
      expect(data.walletAddress).toBe(indivResult.wallet.address);

      // persisted with the right identity + encrypted-at-rest key handed to service
      expect(silaService.persistEntity).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'user_123',
        companyId: 'company_456',
        userHandle: 'lp_jane',
        entityType: 'individual',
        walletPrivateKey: indivResult.wallet.privateKey,
      }));

      // response must not leak the private key
      const raw = JSON.stringify(data);
      expect(raw).not.toContain(indivResult.wallet.privateKey);
      // KYC not started unless requested
      expect(silaService.requestKyc).not.toHaveBeenCalled();
    });

    it('starts KYC when start_kyc is set, using the generated wallet key', async () => {
      req.body = {
        type: 'individual', user_handle: 'lp_jane', first_name: 'IND', last_name: 'CVI 10',
        ssn: '123451111', start_kyc: true, kyc_level: 'KYC-STANDARD',
        address: { street_address_1: '1 A St', city: 'Austin', state: 'TX', postal_code: '78701', country: 'US' },
      };
      silaService.registerUser.mockResolvedValue(indivResult);
      silaService.persistEntity.mockResolvedValue({});
      silaService.requestKyc.mockResolvedValue({ status: 'SUCCESS', verification_status: 'pending' });

      await controller.registerEntity(req, res);

      expect(silaService.requestKyc).toHaveBeenCalledWith('lp_jane', indivResult.wallet.privateKey, 'KYC-STANDARD');
      expect(res._getJSONData().kyc.verification_status).toBe('pending');
    });

    it('registers a business (SPV) via registerBusiness, passing businessWebsite/registrationDate through (#2328)', async () => {
      req.body = {
        type: 'business', user_handle: 'spv_i', entity_name: 'BUS BVI 10', ein: '123456789',
        business_type: 'corporation', naics_code: 523910,
        business_website: 'https://spv-fund.example', registration_date: '2022-03-01',
        address: { street_address_1: '1 Market', city: 'Wilmington', state: 'DE', postal_code: '19801', country: 'US' },
      };
      silaService.registerBusiness.mockResolvedValue({
        response: { status: 'SUCCESS' },
        userHandle: 'spv_i',
        wallet: { privateKey: 'ab'.repeat(32), address: '0xdef0000000000000000000000000000000000000' },
      });
      silaService.persistEntity.mockResolvedValue({});

      await controller.registerEntity(req, res);

      expect(res.statusCode).toBe(201);
      expect(silaService.registerBusiness).toHaveBeenCalledWith(expect.objectContaining({
        userHandle: 'spv_i', entityName: 'BUS BVI 10', ein: '123456789', naicsCode: 523910,
        businessWebsite: 'https://spv-fund.example', registrationDate: '2022-03-01',
      }));
      expect(silaService.persistEntity).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'business' }));
    });

    it('#2328 relays Sila\'s real validation message as a 400 instead of a generic 500', async () => {
      // Reproduces the exact live failure: a registerBusiness call that
      // throws the formatted error _throwSilaError produces (services/
      // silaService.js) for a real Sila 400 -- this used to fall through
      // every branch of the catch block and land on the generic 500.
      req.body = {
        type: 'business', user_handle: 'spv_dup', entity_name: 'Dup EIN SPV', ein: '999999999',
        business_website: 'https://dup.example', registration_date: '2022-01-01',
        address: { street_address_1: '1 Market', city: 'Wilmington', state: 'DE', postal_code: '19801', country: 'US' },
      };
      silaService.registerBusiness.mockRejectedValue(
        new Error('Sila API error (400) on /register: Bad request.')
      );

      await controller.registerEntity(req, res);

      expect(res.statusCode).toBe(400);
      const body = res._getJSONData();
      expect(JSON.stringify(body)).toContain('Bad request.');
      expect(JSON.stringify(body)).not.toMatch(/Failed to register Sila entity/);
    });

    it('400s when user_handle is missing', async () => {
      req.body = { type: 'individual', first_name: 'A', last_name: 'B' };
      await controller.registerEntity(req, res);
      expect(res.statusCode).toBe(400);
      expect(silaService.registerUser).not.toHaveBeenCalled();
    });

    it('400s on an invalid type', async () => {
      req.body = { type: 'alien', user_handle: 'x' };
      await controller.registerEntity(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('502s when Sila rejects the signature (authentication error)', async () => {
      req.body = { type: 'individual', user_handle: 'h', first_name: 'A', last_name: 'B', ssn: '1' };
      silaService.registerUser.mockRejectedValue(new Error('Sila API authentication failed'));
      await controller.registerEntity(req, res);
      expect(res.statusCode).toBe(502);
    });

    it('500s on an unexpected service error', async () => {
      req.body = { type: 'individual', user_handle: 'h', first_name: 'A', last_name: 'B', ssn: '1' };
      silaService.registerUser.mockRejectedValue(new Error('network down'));
      await controller.registerEntity(req, res);
      expect(res.statusCode).toBe(500);
    });

    it('400s when the service throws a "required field" validation error', async () => {
      req.body = { type: 'individual', user_handle: 'h', first_name: 'A', last_name: 'B' };
      silaService.registerUser.mockRejectedValue(new Error('ssn is required for KYC'));
      await controller.registerEntity(req, res);
      expect(res.statusCode).toBe(400);
    });
  });

  // =========================================================================
  // GET /entities/:handle/kyc — poll KYC/KYB; wallet key used but never leaked.
  // =========================================================================
  describe('getKycStatus', () => {
    it('loads the entity (scoped to the caller) and returns KYC status', async () => {
      req.params = { handle: 'lp_jane' };
      silaService.getEntity.mockResolvedValue({
        userHandle: 'lp_jane', walletPrivateKey: 'secretkey', entityType: 'individual',
      });
      silaService.checkKyc.mockResolvedValue({ status: 'SUCCESS', verification_status: 'passed' });

      await controller.getKycStatus(req, res);

      expect(res.statusCode).toBe(200);
      expect(silaService.getEntity).toHaveBeenCalledWith('lp_jane', { userId: 'user_123' });
      expect(silaService.checkKyc).toHaveBeenCalledWith('lp_jane', 'secretkey');
      const data = res._getJSONData();
      expect(data.verificationStatus).toBe('passed');
      // the wallet key must not leak into the response
      expect(JSON.stringify(data)).not.toContain('secretkey');
    });

    it('404s when the handle is not persisted', async () => {
      req.params = { handle: 'nope' };
      silaService.getEntity.mockResolvedValue(null);
      await controller.getKycStatus(req, res);
      expect(res.statusCode).toBe(404);
      expect(silaService.checkKyc).not.toHaveBeenCalled();
    });

    it('400s when no handle param is present', async () => {
      req.params = {};
      await controller.getKycStatus(req, res);
      expect(res.statusCode).toBe(400);
    });

    it('502s when Sila rejects the check signature', async () => {
      req.params = { handle: 'lp_jane' };
      silaService.getEntity.mockResolvedValue({ userHandle: 'lp_jane', walletPrivateKey: 'k' });
      silaService.checkKyc.mockRejectedValue(new Error('Sila API authentication failed'));
      await controller.getKycStatus(req, res);
      expect(res.statusCode).toBe(502);
    });

    it('500s on an unexpected lookup/service error', async () => {
      req.params = { handle: 'lp_jane' };
      silaService.getEntity.mockRejectedValue(new Error('db unavailable'));
      await controller.getKycStatus(req, res);
      expect(res.statusCode).toBe(500);
    });
  });
});
