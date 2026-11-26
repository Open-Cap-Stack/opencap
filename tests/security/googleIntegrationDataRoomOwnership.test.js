/**
 * Issue #1122: googleIntegrationController.importDriveFile / importGmailAttachment
 * accepted a client-supplied `dataRoomId` and passed it straight to
 * googleIntegrationService.importToDataRoom -> DataRoom.addDocument, which
 * looks the room up by id and mutates it with no companyId comparison.
 *
 * Any authenticated founder/manager/service_provider (ordinary company-scoped
 * roles on this route — routes/v1/googleIntegrationRoutes.js ALLOWED_ROLES)
 * could therefore inject an attacker-controlled document into ANY other
 * company's data room by naming its id.
 *
 * These tests drive the controller directly against a stubbed DataRoom model so
 * the ownership decision itself is exercised (not a mocked-away helper): a
 * foreign room must 404 and must never reach the import service, an owned room
 * must import, and a platform admin must retain its cross-tenant reach.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/googleIntegrationService');
jest.mock('../../models/DataRoom');

const httpMocks = require('node-mocks-http');
const googleIntegrationService = require('../../services/googleIntegrationService');
const DataRoom = require('../../models/DataRoom');
const controller = require('../../controllers/googleIntegrationController');

const OWN_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'spacetime-industries';
const VICTIM_ROOM_ID = 'dr-victim-001';
const OWN_ROOM_ID = 'dr-own-001';

const rooms = {
  [VICTIM_ROOM_ID]: { dataRoomId: VICTIM_ROOM_ID, name: 'Series B Diligence', ownerCompany: VICTIM_COMPANY },
  [OWN_ROOM_ID]: { dataRoomId: OWN_ROOM_ID, name: 'Our Room', ownerCompany: OWN_COMPANY },
};

const makeRes = () => httpMocks.createResponse();

const makeReq = (body, user) => {
  const req = httpMocks.createRequest();
  req.body = body;
  req.user = user;
  return req;
};

describe('Issue #1122: Google import must not write into another company data room', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DataRoom.findByDataRoomId.mockImplementation(async (id) => rooms[id] || null);
    googleIntegrationService.importToDataRoom.mockResolvedValue({ id: 'doc-1', fileName: 'x.pdf' });
  });

  describe.each([
    [
      'importDriveFile',
      (dataRoomId) => ({ fileName: 'planted.pdf', base64Content: 'dGVzdA==', dataRoomId }),
    ],
    [
      'importGmailAttachment',
      (dataRoomId) => ({ fileName: 'planted.pdf', attachmentData: 'dGVzdA==', dataRoomId }),
    ],
  ])('%s', (handler, body) => {
    it.each(['founder', 'manager', 'service_provider', 'admin'])(
      'refuses a foreign data room for role %s and never reaches the import service',
      async (role) => {
        const req = makeReq(body(VICTIM_ROOM_ID), {
          userId: 'u-attacker',
          companyId: OWN_COMPANY,
          role,
        });
        const res = makeRes();

        await controller[handler](req, res);

        expect(res.statusCode).toBe(404);
        // 404, not 403: the existence of another company's data room is itself
        // a disclosure, and these ids travel in shared URLs.
        expect(googleIntegrationService.importToDataRoom).not.toHaveBeenCalled();
      }
    );

    it('refuses a data room with no determinable tenancy', async () => {
      DataRoom.findByDataRoomId.mockResolvedValue({ dataRoomId: 'dr-orphan', name: 'Orphan' });

      const req = makeReq(body('dr-orphan'), {
        userId: 'u-attacker',
        companyId: OWN_COMPANY,
        role: 'founder',
      });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(404);
      expect(googleIntegrationService.importToDataRoom).not.toHaveBeenCalled();
    });

    it('404s a data room that does not exist, without importing', async () => {
      const req = makeReq(body('dr-nope'), {
        userId: 'u-attacker',
        companyId: OWN_COMPANY,
        role: 'founder',
      });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(404);
      expect(googleIntegrationService.importToDataRoom).not.toHaveBeenCalled();
    });

    it("allows importing into the caller's own data room", async () => {
      const req = makeReq(body(OWN_ROOM_ID), {
        userId: 'u-owner',
        companyId: OWN_COMPANY,
        role: 'founder',
      });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(201);
      expect(googleIntegrationService.importToDataRoom).toHaveBeenCalledTimes(1);
      expect(googleIntegrationService.importToDataRoom.mock.calls[0][0]).toMatchObject({
        dataRoomId: OWN_ROOM_ID,
        companyId: OWN_COMPANY,
      });
    });

    it('still allows a platform super_admin cross-tenant import', async () => {
      const req = makeReq(body(VICTIM_ROOM_ID), {
        userId: 'u-platform',
        companyId: OWN_COMPANY,
        role: 'super_admin',
      });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(201);
      expect(googleIntegrationService.importToDataRoom).toHaveBeenCalledTimes(1);
    });

    it('imports with no data room at all, without touching DataRoom', async () => {
      const b = body(undefined);
      delete b.dataRoomId;

      const req = makeReq(b, { userId: 'u-owner', companyId: OWN_COMPANY, role: 'founder' });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(201);
      expect(DataRoom.findByDataRoomId).not.toHaveBeenCalled();
      expect(googleIntegrationService.importToDataRoom).toHaveBeenCalledTimes(1);
    });

    it('validates the body before resolving a data room (no DataRoom read on a bad body)', async () => {
      const req = makeReq({ dataRoomId: VICTIM_ROOM_ID }, {
        userId: 'u-attacker',
        companyId: OWN_COMPANY,
        role: 'founder',
      });
      const res = makeRes();

      await controller[handler](req, res);

      expect(res.statusCode).toBe(400);
      expect(googleIntegrationService.importToDataRoom).not.toHaveBeenCalled();
    });
  });
});
