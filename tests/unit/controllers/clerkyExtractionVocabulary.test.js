'use strict';

/**
 * Issue #2050 — the Clerky parser's output vocabulary matches neither the
 * PendingExtraction enum nor commitRecord.
 *
 * These are the RED-BEFORE-GREEN controls, driven through the real public seam
 * (`approveExtraction`), because `commitRecord` is module-private and the
 * vocabulary boundary only exists on that path. Three independent defects:
 *
 *   D1 — the parser maps two document types to recordTypes that are not in
 *        PendingExtraction's enum (`boardConsent`, `generic`). The row still
 *        lands (schema enforcement is opt-in and no model opts in), so the
 *        extraction sits in the queue looking normal and then fails at
 *        APPROVAL time with commitRecord's opaque `Unknown record type`.
 *
 *   D2 — the parser emits `discountRate` as a PERCENTAGE (20) while SAFE
 *        declares a FRACTION (max 1), and SAFEConversion computes
 *        `seriesPrice * (1 - discountRate)`. So 20 yields a NEGATIVE
 *        conversion price. This is the only one of the three that silently
 *        persists corrupt data, which makes it the most severe.
 *
 *   D3 — none of the parser's grant field names match what commitRecord
 *        reads: `sharesGranted`/`exercisePrice`/`granteeName` vs
 *        `shares|numberOfShares`/`strikePrice`/`grantee|employeeId`.
 *
 * NOTE on D3's real symptom. The issue says an approved grant is created with
 * "0 shares, a $0 strike price and employeeId 'unknown'". Verified against the
 * real model: `EquityGrant.create` throws `Number of shares must be positive`
 * on `numberOfShares < 1`, so the grant does NOT persist — approval fails with
 * an opaque error instead. That is a different (and less bad) symptom than
 * filed, and these tests assert the measured truth rather than the issue text.
 * Both are defects; only the SAFE path corrupts data silently.
 *
 * Fixtures are DB-shaped: `extractedData` is exactly what the parser emits.
 */

process.env.NODE_ENV = 'test';

jest.mock('../../../models/DataRoom', () => ({ findByDataRoomId: jest.fn() }));
jest.mock('../../../models/PendingExtraction', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  updateOne: jest.fn(),
}));
jest.mock('../../../models/Stakeholder', () => ({ create: jest.fn() }));
jest.mock('../../../models/ShareClass', () => ({ create: jest.fn() }));
jest.mock('../../../models/EquityGrant', () => ({ create: jest.fn() }));
jest.mock('../../../models/SAFE', () => ({ create: jest.fn() }));
jest.mock('../../../models/Document', () => ({ find: jest.fn(), findOne: jest.fn() }));
jest.mock('../../../services/ainativeAgentService', () => ({
  ainativeChatWithRetry: jest.fn(),
}));

const DataRoom = require('../../../models/DataRoom');
const PendingExtraction = require('../../../models/PendingExtraction');
const EquityGrant = require('../../../models/EquityGrant');
const SAFE = require('../../../models/SAFE');
const extractController = require('../../../controllers/dataRoomExtractController');

// requireActual, not the mock: the mock above replaces the whole module, so
// the plain require returns no RECORD_TYPES and the enum assertion below would
// throw on undefined instead of comparing the two real vocabularies.
const { RECORD_TYPES } = jest.requireActual('../../../models/PendingExtraction');

const CO = 'spacetime-industries';
const USER = { userId: 'rev-1', role: 'founder', companyId: CO };

const ROOM = {
  dataRoomId: 'dr-1',
  name: 'Clerky Room',
  ownerCompany: CO,
  status: 'active',
  documents: [{ documentId: 'doc-1', addedAt: '2026-01-01' }],
};

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const approve = async (extraction) => {
  PendingExtraction.findOne.mockResolvedValue(extraction);
  const res = mkRes();
  await extractController.approveExtraction(
    { params: { extractionId: extraction.extractionId }, query: {}, body: {}, user: USER },
    res
  );
  return res;
};

const extractionOf = (recordType, extractedData) => ({
  extractionId: `ext-${recordType}`,
  dataRoomId: 'dr-1',
  companyId: CO,
  recordType,
  extractedData,
  status: 'pending',
});

// Exactly what OPTION_GRANT_SYSTEM_PROMPT instructs the model to return.
const PARSER_GRANT = {
  granteeName: 'Ada Lovelace',
  granteeEmail: 'ada@example.com',
  sharesGranted: 5000,
  exercisePrice: 0.25,
  grantDate: '2026-01-01',
  vestingCliffMonths: 12,
  vestingTotalMonths: 48,
  expirationYears: 10,
};

// Exactly what SAFE_SYSTEM_PROMPT instructs the model to return.
const PARSER_SAFE = {
  investorName: 'Acme Ventures',
  investmentAmount: 250000,
  valuationCap: 10000000,
  discountRate: 20, // percentage, per the prompt
  mfnClause: true,
  proRataRights: true,
  signedDate: '2026-02-01',
};

beforeEach(() => {
  jest.resetAllMocks();
  DataRoom.findByDataRoomId.mockResolvedValue(ROOM);
  PendingExtraction.updateOne.mockResolvedValue({ modifiedCount: 1 });
  EquityGrant.create.mockImplementation(async (d) => ({ grantId: 'g-1', ...d }));
  SAFE.create.mockImplementation(async (d) => ({ safeId: 's-1', ...d }));
});

describe('#2050 Clerky parser output vocabulary vs the models that consume it', () => {
  // ───────────────────────────────────────────────────────────────────────────
  describe('D1: every recordType the parser can emit is approvable', () => {
    const { DOC_TYPE_TO_RECORD_TYPE } = require('../../../services/clerkyDocumentParser');

    it('exposes its document-type to record-type map for this check', () => {
      // If this ever stops being exported the coupling below goes unchecked.
      expect(DOC_TYPE_TO_RECORD_TYPE).toBeTruthy();
      expect(Object.keys(DOC_TYPE_TO_RECORD_TYPE).length).toBeGreaterThan(0);
    });

    it('PINS the still-undeclared recordTypes, whose resolution belongs to #2076', () => {
      const emitted = [...new Set(Object.values(DOC_TYPE_TO_RECORD_TYPE))];
      const undeclared = emitted.filter(t => !RECORD_TYPES.includes(t));

      // This asserts the CURRENT, still-wrong state deliberately. #2050 does
      // NOT widen RECORD_TYPES: that is #2076's option (1), and #2076 argues
      // against it — `recordType` is read when an extraction is approved, so
      // carrying "we could not classify this document" in the same field as
      // "this is a SAFE" conflates two states that need to stay distinct. The
      // classification already lives in `metadata.documentType`.
      //
      // Pinning it rather than leaving it silent means whoever resolves #2076
      // gets a failing test pointing straight at the decision, instead of
      // discovering it from #1189 warning noise. Update this list there.
      expect(undeclared).toEqual(['boardConsent', 'generic']);
    });

    it.each([
      ['board_consent'],
      ['generic'],
    ])('a %s extraction can be approved rather than dying in commitRecord', async (docType) => {
      const recordType = DOC_TYPE_TO_RECORD_TYPE[docType];
      const res = await approve(extractionOf(recordType, { note: 'signed' }));

      // Pre-fix: commitRecord's `default:` throws `Unknown record type`, the
      // handler catches it and answers 500 with no indication of the cause —
      // the reviewer sees an opaque failure on a row that looked fine.
      expect(res.statusCode).not.toBe(500);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('D2: discountRate reaches SAFE as a fraction, not a percentage', () => {
    it('converts the parser percentage 20 into 0.2', async () => {
      await approve(extractionOf('safe', PARSER_SAFE));

      expect(SAFE.create).toHaveBeenCalledTimes(1);
      const written = SAFE.create.mock.calls[0][0];

      // SAFE declares `discountRate: { min: 0, max: 1 }` and SAFEConversion
      // computes `seriesPrice * (1 - discountRate)`. Storing 20 makes that
      // `10 * (1 - 20)` = -190: a NEGATIVE conversion price.
      expect(written.discountRate).toBe(0.2);
      expect(written.discountRate).toBeLessThanOrEqual(1);
    });

    it('leaves a value already expressed as a fraction alone', async () => {
      // Guards against a blanket /100 that would corrupt correct input: a
      // hand-entered 0.2 must not become 0.002.
      await approve(extractionOf('safe', { ...PARSER_SAFE, discountRate: 0.2 }));

      expect(SAFE.create.mock.calls[0][0].discountRate).toBe(0.2);
    });

    it('keeps a zero discount at zero rather than making it falsy-defaulted', async () => {
      await approve(extractionOf('safe', { ...PARSER_SAFE, discountRate: 0 }));

      expect(SAFE.create.mock.calls[0][0].discountRate).toBe(0);
    });

    it('never writes a discountRate above the schema maximum', async () => {
      // 150 rather than 100 deliberately: 100/100 is exactly 1, which
      // satisfies both a clamped and an unclamped implementation, so a 100
      // fixture cannot tell them apart. 150/100 is 1.5, which only a real
      // clamp brings back inside `{ max: 1 }`.
      await approve(extractionOf('safe', { ...PARSER_SAFE, discountRate: 150 }));

      const written = SAFE.create.mock.calls[0][0].discountRate;
      expect(written).toBeLessThanOrEqual(1);
      expect(written).toBe(1);
    });

    it('treats a negative discount as zero rather than inflating the price', async () => {
      // `seriesPrice * (1 - negative)` is GREATER than the series price — a
      // discount that raises the conversion price.
      await approve(extractionOf('safe', { ...PARSER_SAFE, discountRate: -20 }));

      expect(SAFE.create.mock.calls[0][0].discountRate).toBe(0);
    });

    it('carries the parser investorName and amount through unchanged', async () => {
      await approve(extractionOf('safe', PARSER_SAFE));
      const written = SAFE.create.mock.calls[0][0];

      // These already matched, and must keep matching — the fix must not
      // regress the fields that were fine.
      expect(written.investorName).toBe('Acme Ventures');
      expect(written.investmentAmount).toBe(250000);
      expect(written.valuationCap).toBe(10000000);
    });

    it('maps the parser mfnClause boolean onto a declared safeType', async () => {
      await approve(extractionOf('safe', PARSER_SAFE));
      const written = SAFE.create.mock.calls[0][0];

      // `mfnClause` is declared by no schema; SAFE expresses it as a safeType
      // enum member. Spreading it raw left the MFN fact unrepresented.
      expect(written.safeType).toBe('mfn');
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('D3: grant field names reach EquityGrant under the names it declares', () => {
    it('maps sharesGranted onto numberOfShares', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));

      expect(EquityGrant.create).toHaveBeenCalledTimes(1);
      const written = EquityGrant.create.mock.calls[0][0];

      // Pre-fix this was `data.shares || data.numberOfShares || 0` = 0, and
      // the real model then throws 'Number of shares must be positive' — so
      // approval failed rather than writing a 0-share grant.
      expect(written.numberOfShares).toBe(5000);
    });

    it('maps exercisePrice onto strikePrice', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));

      expect(EquityGrant.create.mock.calls[0][0].strikePrice).toBe(0.25);
    });

    it('maps granteeName/granteeEmail onto the identity fields', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));
      const written = EquityGrant.create.mock.calls[0][0];

      // Pre-fix: employeeId was the literal string 'unknown' on a schema that
      // declares it required — the grant was unattributable.
      expect(written.employeeId).not.toBe('unknown');
      expect(String(written.employeeId)).toContain('ada@example.com');
    });

    it('maps the vesting durations into vestingSchedule, not undeclared keys', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));
      const written = EquityGrant.create.mock.calls[0][0];

      // `vestingCliffMonths`/`vestingTotalMonths` are declared by no schema, so
      // every vesting calculation silently fell back to the 48/12 defaults.
      expect(written.vestingSchedule).toMatchObject({
        cliffMonths: 12,
        vestingPeriodMonths: 48,
      });
    });

    it('converts expirationYears (a duration) into expirationDate (a date)', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));
      const written = EquityGrant.create.mock.calls[0][0];

      // grantDate 2026-01-01 + 10 years.
      expect(String(written.expirationDate)).toContain('2036');
    });

    it('does not leave the parser-only key names on the written record', async () => {
      await approve(extractionOf('equityGrant', PARSER_GRANT));
      const written = EquityGrant.create.mock.calls[0][0];

      // commitRecord spreads `...data`, so undeclared keys rode along as junk.
      for (const k of ['sharesGranted', 'exercisePrice', 'granteeName',
        'vestingCliffMonths', 'vestingTotalMonths', 'expirationYears']) {
        expect(written).not.toHaveProperty(k);
      }
    });

    it('still honours an already-correct payload (no regression for other producers)', async () => {
      // commitRecord is shared with the non-Clerky extract path, which emits
      // the model's own names. Those must keep working untouched.
      await approve(extractionOf('equityGrant', {
        numberOfShares: 777,
        strikePrice: 1.5,
        employeeId: 'emp-9',
        grantDate: '2026-03-01',
        grantType: 'NSO',
      }));
      const written = EquityGrant.create.mock.calls[0][0];

      expect(written.numberOfShares).toBe(777);
      expect(written.strikePrice).toBe(1.5);
      expect(written.employeeId).toBe('emp-9');
      expect(written.grantType).toBe('NSO');
    });
  });
});
