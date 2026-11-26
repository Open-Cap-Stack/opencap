'use strict';

/**
 * Issue #1081 — nine plain-`admin` bypasses #1007 left behind in one file
 *
 * #1007/#1008 narrowed the platform tier to super_admin and corrected two sites
 * in dataRoomController.js. Nine more in the SAME FILE survived, because they
 * compare the role as a bare string (`req.user?.role !== 'admin'`) rather than
 * through a role set — invisible to the grep that drove that fix.
 *
 * TWO DISTINCT SHAPES, AND THEY DESERVE DIFFERENT TREATMENT
 *
 * 1. TENANCY BYPASS (getActivityLog, getAccessLog). These read:
 *
 *        if (!hasAccess && room.ownerCompany !== caller && role !== 'admin')
 *
 *    The middle clause IS the company check. The trailing clause means a plain
 *    admin at ANY company makes the whole condition falsy and reads the log
 *    regardless of ownership. Now routed through isCompanyScopeSatisfied, which
 *    also resolves the `ownerCompany` alias (#970) — data_rooms being the exact
 *    table where assuming `companyId` left 19 real rooms exposed.
 *
 * 2. PER-ROOM ACL BYPASS (update, delete, addDocument, exportAsZip,
 *    generateExternalLink, +2). These gate `DataRoom.hasPermission(room, uid,
 *    'admin'|'upload'|'download')` — a per-room access list, NOT the platform
 *    role — with the same escape hatch. So a plain admin at Company A bypassed
 *    Company B's document-level ACL on their own room.
 *
 * The distinction matters because conflating a per-room ACL with a platform
 * role is the #1007 SPV.js mistake in miniature: one check answering two
 * questions. The ACL stays; only the role escape hatch narrows.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/DataRoom', () => ({
  findByDataRoomId: jest.fn(),
  hasPermission: jest.fn(),
  getActivityLog: jest.fn(),
  updateDataRoom: jest.fn(),
  deleteDataRoom: jest.fn(),
  addDocument: jest.fn(),
}));

const DataRoom = require('../../models/DataRoom');
const controller = require('../../controllers/dataRoomController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// ownerCompany, not companyId — the #970 alias.
const VICTIM_ROOM = {
  dataRoomId: 'dr-victim',
  name: 'VICTIM_ROOM_MARKER',
  ownerCompany: VICTIM_CO,
  status: 'active',
  accessLog: [{ accessedBy: 'someone', marker: 'VICTIM_ACCESS_MARKER' }],
  documents: [],
};

const ADMIN_OTHER_CO = { userId: 'atk', role: 'admin', companyId: ATTACKER_CO };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await controller[handler]({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  DataRoom.findByDataRoomId.mockResolvedValue(VICTIM_ROOM);
  // No per-room permission — the role clause was the only thing letting a
  // plain admin through, which is what these tests isolate.
  DataRoom.hasPermission.mockReturnValue(false);
  DataRoom.getActivityLog.mockResolvedValue([{ marker: 'VICTIM_ACTIVITY_MARKER' }]);
});

describe('Issue #1081 — plain admin no longer bypasses data room checks', () => {
  describe('shape 1: tenancy bypass', () => {
    it('getActivityLog refuses a plain admin from another company', async () => {
      const res = await call('getActivityLog', ADMIN_OTHER_CO, { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_ACTIVITY_MARKER');
      expect(DataRoom.getActivityLog).not.toHaveBeenCalled();
    });

    it('getAccessLog refuses a plain admin from another company', async () => {
      const res = await call('getAccessLog', ADMIN_OTHER_CO, { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(403);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_ACCESS_MARKER');
    });

    it('still serves the OWNING company its own activity log', async () => {
      // Anti-vacuity, and proof the ownerCompany alias resolves: comparing
      // `companyId` directly would refuse the legitimate owner here.
      const res = await call('getActivityLog', OWNER, { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(200);
      expect(DataRoom.getActivityLog).toHaveBeenCalled();
    });

    it('still serves a platform operator across companies', async () => {
      const res = await call('getActivityLog', PLATFORM, { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('shape 2: per-room ACL bypass', () => {
    it.each([
      ['updateDataRoom', { name: 'renamed' }],
      ['deleteDataRoom', {}],
      ['exportAsZip', {}],
      ['generateExternalLink', {}],
    ])('%s refuses a plain admin who holds no room permission', async (handler, body) => {
      const res = await call(handler, ADMIN_OTHER_CO, { params: { id: 'dr-victim' }, body });

      expect(res.statusCode).toBe(403);
    });

    it('the per-room ACL still grants access when actually held', async () => {
      // The ACL is NOT what changed — only the role escape hatch narrowed.
      // Conflating a per-room ACL with a platform role is the #1007 SPV.js
      // mistake, so this pins that the ACL path still works.
      DataRoom.hasPermission.mockReturnValue(true);
      DataRoom.updateDataRoom.mockResolvedValue({ ...VICTIM_ROOM, name: 'renamed' });

      const res = await call('updateDataRoom', ADMIN_OTHER_CO, {
        params: { id: 'dr-victim' }, body: { name: 'renamed' },
      });

      expect(res.statusCode).not.toBe(403);
    });

    it('a platform operator still bypasses the ACL', async () => {
      DataRoom.updateDataRoom.mockResolvedValue({ ...VICTIM_ROOM });

      const res = await call('updateDataRoom', PLATFORM, {
        params: { id: 'dr-victim' }, body: { name: 'x' },
      });

      expect(res.statusCode).not.toBe(403);
    });
  });

  describe('case normalisation', () => {
    it('a stored "SUPER_ADMIN" is not refused platform access', async () => {
      // Roles come from a DB user record, not a validated enum. isPlatformRole
      // lowercases; a bare PLATFORM_ROLES.has() would have denied this.
      const res = await call('getActivityLog',
        { userId: 'sa', role: 'SUPER_ADMIN', companyId: ATTACKER_CO },
        { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(200);
    });

    it('a stored "Admin" is still confined', async () => {
      const res = await call('getActivityLog',
        { userId: 'a', role: 'Admin', companyId: ATTACKER_CO },
        { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(403);
    });
  });
});
