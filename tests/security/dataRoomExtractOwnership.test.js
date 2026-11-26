'use strict';

/**
 * Issue #1048 — data room extraction and analysis had no company scoping
 *
 * A grep for every ownership primitive in dataRoomExtractController and
 * dataRoomAnalyzeController returned ZERO. The route gates established a role;
 * nothing established a company. Both controllers loaded a data room by id and
 * checked only that it EXISTED.
 *
 * WHY THIS IS AN INTEGRITY BUG, NOT ONLY A CONFIDENTIALITY ONE
 *
 * extractRecords built each pending row with
 *
 *     companyId: companyId || dataRoom.ownerCompany,   // companyId = req.user's
 *
 * so extracting from ANOTHER company's data room stamped the AI-extracted
 * records with the CALLER's company — the fallback only applied to a scopeless
 * caller, making the common case the wrong one. approveExtraction then resolved
 * a pending row by id with no ownership check, and commitRecord wrote it into
 * the REAL cap-table tables (Stakeholder, ShareClass, EquityGrant, SAFE).
 *
 * So the full chain was: read company B's data room -> rows attributed to A ->
 * approve -> B's confidential cap-table data durably written into A's tables,
 * where it is indistinguishable from A's own records to every downstream reader.
 *
 * That is why the assertions below check WHAT companyId was written, not only
 * that a request was refused. A fix that scoped the reads but left the
 * attribution backwards would pass a refusal-only suite.
 *
 * TENANCY FIELD
 *
 * Data rooms carry tenancy under `ownerCompany`, NOT `companyId` — one of the
 * aliases #970 added after 19 real spacetime-industries rooms proved readable
 * by everyone. The fixtures therefore use `ownerCompany`, and a dedicated case
 * asserts alias resolution rather than trusting it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/DataRoom', () => ({ findByDataRoomId: jest.fn() }));
jest.mock('../../models/PendingExtraction', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../../models/Stakeholder', () => ({ create: jest.fn() }));
jest.mock('../../models/ShareClass', () => ({ create: jest.fn() }));
jest.mock('../../models/EquityGrant', () => ({ create: jest.fn() }));
jest.mock('../../models/SAFE', () => ({ create: jest.fn() }));
jest.mock('../../models/Document', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../services/ainativeAgentService', () => ({
  ainativeChatWithRetry: jest.fn(),
}));

const DataRoom = require('../../models/DataRoom');
const PendingExtraction = require('../../models/PendingExtraction');
const Stakeholder = require('../../models/Stakeholder');
const { ainativeChatWithRetry } = require('../../services/ainativeAgentService');
const extractController = require('../../controllers/dataRoomExtractController');
const { analyzeDataRoom } = require('../../controllers/dataRoomAnalyzeController');

const VICTIM_CO = 'spacetime-industries';
const ATTACKER_CO = 'ainative-studio';

// ownerCompany, not companyId — the #970 alias.
const VICTIM_ROOM = {
  dataRoomId: 'dr-victim',
  name: 'VICTIM_ROOM_MARKER',
  ownerCompany: VICTIM_CO,
  status: 'active',
  documents: [{ documentId: 'doc-1', addedAt: '2026-01-01' }],
};

const VICTIM_EXTRACTION = {
  extractionId: 'ext-victim',
  dataRoomId: 'dr-victim',
  companyId: VICTIM_CO,
  recordType: 'stakeholder',
  extractedData: { name: 'VICTIM_STAKEHOLDER_MARKER' },
  status: 'pending',
};

// 'founder' is a role these routes admit and is not a platform tier.
const ATTACKER = { userId: 'atk', role: 'founder', companyId: ATTACKER_CO };
const OWNER = { userId: 'own', role: 'founder', companyId: VICTIM_CO };
const SCOPELESS = { userId: 'nil', role: 'founder', companyId: null };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: ATTACKER_CO };

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const call = async (handler, user, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await handler({ params, query, body, user }, res);
  return res;
};

beforeEach(() => {
  jest.resetAllMocks();
  DataRoom.findByDataRoomId.mockResolvedValue(VICTIM_ROOM);
  PendingExtraction.findOne.mockResolvedValue(VICTIM_EXTRACTION);
  PendingExtraction.find.mockResolvedValue([VICTIM_EXTRACTION]);
  PendingExtraction.create.mockResolvedValue({ extractionId: 'new' });
  PendingExtraction.updateOne.mockResolvedValue({ modifiedCount: 1 });
  ainativeChatWithRetry.mockResolvedValue({
    parsed: { stakeholders: [{ name: 'X', confidence: 0.9 }], shareClasses: [], equityGrants: [], safes: [] },
  });
});

describe('Issue #1048 — data room extraction ownership', () => {
  describe('cross-company access is refused', () => {
    it('extractRecords refuses and runs NO extraction', async () => {
      const res = await call(extractController.extractRecords, ATTACKER, {
        params: { id: 'dr-victim' },
      });

      // 404 not 403: data room ids appear in shared URLs, so existence is a signal.
      expect(res.statusCode).toBe(404);
      // The decisive assertion: the AI was never invoked on another company's
      // documents, and no pending rows were created.
      expect(ainativeChatWithRetry).not.toHaveBeenCalled();
      expect(PendingExtraction.create).not.toHaveBeenCalled();
    });

    it('listExtractions does not return another company\'s queue', async () => {
      const res = await call(extractController.listExtractions, ATTACKER, {
        params: { id: 'dr-victim' },
      });

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_STAKEHOLDER_MARKER');
      expect(PendingExtraction.find).not.toHaveBeenCalled();
    });

    it('approveExtraction COMMITS NOTHING to the cap table', async () => {
      const res = await call(extractController.approveExtraction, ATTACKER, {
        params: { extractionId: 'ext-victim' },
      });

      expect(res.statusCode).toBe(404);
      // The severe case: a refusal that arrives after commitRecord has run
      // would already have written another company's data into real tables.
      expect(Stakeholder.create).not.toHaveBeenCalled();
      expect(PendingExtraction.updateOne).not.toHaveBeenCalled();
    });

    it('rejectExtraction does not mutate another company\'s queue', async () => {
      const res = await call(extractController.rejectExtraction, ATTACKER, {
        params: { extractionId: 'ext-victim' },
        body: { reason: 'x' },
      });

      expect(res.statusCode).toBe(404);
      expect(PendingExtraction.updateOne).not.toHaveBeenCalled();
    });

    it('analyzeDataRoom refuses, so no AI gap analysis of a rival\'s documents', async () => {
      const res = await call(analyzeDataRoom, ATTACKER, { params: { id: 'dr-victim' } });

      expect(res.statusCode).toBe(404);
      expect(ainativeChatWithRetry).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_ROOM_MARKER');
    });
  });

  describe('attribution: records belong to the data room\'s company', () => {
    it('stamps extracted rows with the ROOM\'s company, not the caller\'s', async () => {
      // This is the integrity half. Before the fix this wrote ATTACKER_CO
      // whenever the caller had a company — which is the common case.
      await call(extractController.extractRecords, PLATFORM, { params: { id: 'dr-victim' } });

      expect(PendingExtraction.create).toHaveBeenCalled();
      const [record] = PendingExtraction.create.mock.calls[0];
      expect(record.companyId).toBe(VICTIM_CO);
      expect(record.companyId).not.toBe(ATTACKER_CO);
    });

    it('refuses to extract from a room with no determinable tenancy', async () => {
      // #970: an unattributable room must not have its records attributed to
      // the caller by default.
      DataRoom.findByDataRoomId.mockResolvedValue({
        dataRoomId: 'dr-orphan', name: 'ORPHAN', status: 'active',
        documents: [{ documentId: 'd', addedAt: '2026-01-01' }],
      });

      const res = await call(extractController.extractRecords, PLATFORM, {
        params: { id: 'dr-orphan' },
      });

      expect(res.statusCode).toBe(409);
      expect(PendingExtraction.create).not.toHaveBeenCalled();
    });
  });

  describe('the #970 alias is actually resolved', () => {
    it('recognises ownerCompany as tenancy for the owning caller', async () => {
      // If ownership compared `companyId` directly, the owner would be refused
      // on their own room — which is how the 19 spacetime rooms got exposed.
      const res = await call(extractController.listExtractions, OWNER, {
        params: { id: 'dr-victim' },
      });

      expect(res.statusCode).toBe(200);
      expect(PendingExtraction.find).toHaveBeenCalled();
    });
  });

  describe('scopeless and platform callers', () => {
    it('refuses a scopeless caller', async () => {
      const res = await call(extractController.listExtractions, SCOPELESS, {
        params: { id: 'dr-victim' },
      });

      expect(res.statusCode).toBe(404);
      expect(PendingExtraction.find).not.toHaveBeenCalled();
    });

    it('still allows a platform operator across companies', async () => {
      const res = await call(extractController.listExtractions, PLATFORM, {
        params: { id: 'dr-victim' },
      });

      expect(res.statusCode).toBe(200);
    });
  });

  describe('anti-vacuity', () => {
    it('the owning company genuinely reaches its own extraction', async () => {
      // If every case above passed because the handlers refuse everything,
      // this fails.
      const res = await call(extractController.approveExtraction, OWNER, {
        params: { extractionId: 'ext-victim' },
      });

      expect(res.statusCode).not.toBe(404);
      expect(Stakeholder.create).toHaveBeenCalled();
    });
  });
});
