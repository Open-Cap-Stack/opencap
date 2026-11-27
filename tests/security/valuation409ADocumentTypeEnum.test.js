'use strict';

/**
 * Issue #1867 — `POST /api/v1/valuations/:valuationId/documents` stored an
 * unvalidated `documents[].type`, and that one free-text string decides an IRS
 * §409A compliance answer.
 *
 * `services/valuationAuditService.js:238`:
 *
 *     case 2: // Documentation
 *       compliant = v.documents?.some(d => d.type === 'valuation_report');
 *       evidence = compliant ? 'Valuation report on file' : 'No valuation report found';
 *
 * and `checks.overallCompliant = Object.values(...).every(r => r.compliant)` —
 * so a `===` on an unchecked string is a NECESSARY condition for a 409A being
 * reported IRS-compliant, in a function called `generateIRSComplianceReport`.
 * Both error directions are real:
 *
 *   - over-claiming: attach any document, label it `valuation_report`, and
 *     criterion 2 flips to compliant. #1861 made the cited document real and
 *     same-company, which makes the false "compliant" MORE credible, not less.
 *   - under-claiming (likelier, and it hits honest customers): send
 *     `valuation-report` or `Valuation_Report` and a genuinely uploaded
 *     valuation report is recorded NON-compliant. A hyphen is enough.
 *
 * ## WHY A CONTROLLER CHECK AND NOT JUST THE SCHEMA FIX
 *
 * #1867's other half taught `validateSchema` to descend into `items`, which
 * makes this constraint evaluable. But #1189's rollout is report-only until a
 * model sets `enforceSchema: true`, and none does — so the schema fix LOGS this
 * violation and stores it anyway. Rejection has to be explicit here.
 *
 * ## THE ENUM IS READ FROM THE SCHEMA
 *
 * The handler reads `Valuation409A.schema.documents.items.type.enum` rather
 * than a retyped literal, so there is one source of truth. This suite therefore
 * mocks the model WITH its real schema — a bare `{findOne, addDocument}` mock
 * (as the sibling #1852 suite uses) leaves the enum undefined and the check
 * passes everything, which would make every assertion below vacuous. The
 * "unreadable schema" case is tested deliberately and separately.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const REAL_DOCUMENT_TYPES = [
  'valuation_report',
  'draft_report',
  'supporting_data',
  'board_approval',
  'other',
];

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  addDocument: jest.fn(),
  schema: {
    documents: {
      type: 'array',
      items: {
        documentId: { type: 'string' },
        type: {
          type: 'string',
          enum: [
            'valuation_report',
            'draft_report',
            'supporting_data',
            'board_approval',
            'other',
          ],
          required: true,
        },
        name: { type: 'string' },
      },
    },
  },
}));
jest.mock('../../models/Document', () => ({
  findOne: jest.fn(),
  findByDocumentId: jest.fn(),
}));
jest.mock('../../services/valuationAuditService', () => ({}));

const Valuation409A = require('../../models/Valuation409A');
const Document = require('../../models/Document');
const controller = require('../../controllers/valuation409AController');

const OWNER_CO = 'ainative-studio';
const FOUNDER = { _id: 'u-f', userId: 'u-f', role: 'founder', companyId: OWNER_CO };
const VALUATION = { valuationId: 'VAL-1', companyId: OWNER_CO };
const DOC_ID = 'doc-legit';

const mkRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = jest.fn((c) => { res.statusCode = c; return res; });
  res.json = jest.fn((b) => { res.body = b; return res; });
  return res;
};

const addDoc = async (body) => {
  Valuation409A.findOne.mockResolvedValue(VALUATION);
  const res = mkRes();
  await controller.addDocument(
    {
      params: { valuationId: VALUATION.valuationId },
      query: {},
      body,
      user: FOUNDER,
      resolvedCompanyId: OWNER_CO,
    },
    res
  );
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  Valuation409A.addDocument.mockResolvedValue({ valuationId: 'VAL-1', documents: [] });
  // A legitimate, same-company document, so #1852's guard passes and the `type`
  // check is what the assertions are actually measuring.
  Document.findOne.mockImplementation(async (filter) =>
    filter.id === DOC_ID ? { id: DOC_ID, companyId: OWNER_CO } : null
  );
  Document.findByDocumentId.mockResolvedValue(null);
});

describe('#1867 addDocument refuses an undeclared documents[].type', () => {
  it('CONTROL: a declared type is accepted and stored (the guard is not fail-closed)', async () => {
    // Load-bearing: this is the #1798/#1852 trap — a guard that refuses every
    // legitimate write reads as a working control. Asserted FIRST.
    const res = await addDoc({ documentId: DOC_ID, type: 'valuation_report', name: 'n' });
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Valuation409A.addDocument).toHaveBeenCalledWith(
      'VAL-1',
      { documentId: DOC_ID, type: 'valuation_report', name: 'n' },
      'u-f'
    );
  });

  it.each(REAL_DOCUMENT_TYPES)('CONTROL: declared type %s is accepted', async (type) => {
    const res = await addDoc({ documentId: DOC_ID, type, name: 'n' });
    expect(res.statusCode).toBe(200);
    expect(Valuation409A.addDocument).toHaveBeenCalled();
  });

  it('refuses a wholly bogus type with 400, and does not write', async () => {
    const res = await addDoc({ documentId: DOC_ID, type: 'TOTALLY_BOGUS_TYPE', name: 'n' });
    expect(res.statusCode).toBe(400);
    expect(res.body.success).toBe(false);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('names the permitted values in the error, so a caller can fix the request', async () => {
    const res = await addDoc({ documentId: DOC_ID, type: 'nope', name: 'n' });
    expect(res.body.error).toContain('valuation_report');
    expect(res.body.error).toContain('board_approval');
    expect(res.body.error).toContain('nope');
  });

  /**
   * The under-claiming direction, which is the likelier real-world accident and
   * the one that harms an honest customer: these are all near-misses for
   * `valuation_report` that `===` rejects silently today, recording a real
   * valuation report as "No valuation report found".
   */
  it.each([
    'valuation-report',
    'Valuation_Report',
    'VALUATION_REPORT',
    'report',
    'valuation report',
    ' valuation_report',
    'valuation_report ',
  ])('refuses the near-miss %p instead of silently storing it', async (type) => {
    const res = await addDoc({ documentId: DOC_ID, type, name: 'n' });
    expect(res.statusCode).toBe(400);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  /**
   * The over-claiming direction is NOT fixed by this check and must not be
   * claimed as fixed: a caller may still attach any legitimately-owned document
   * and label it `valuation_report`. What the check removes is the ability to
   * store a value the schema never declared. Pinned so the limit is explicit.
   */
  it('does NOT prevent mislabelling a real document as a valuation_report', async () => {
    const res = await addDoc({ documentId: DOC_ID, type: 'valuation_report', name: 'unrelated.pdf' });
    expect(res.statusCode).toBe(200);
    // Documented limitation, not an oversight: distinguishing a genuine
    // valuation report from a mislabelled one needs document content review,
    // which is out of scope for a field validator.
  });

  it('accepts a request that omits type entirely (this endpoint allows it)', async () => {
    const res = await addDoc({ documentId: DOC_ID, name: 'n' });
    expect(res.statusCode).toBe(200);
    expect(Valuation409A.addDocument).toHaveBeenCalled();
  });

  it('accepts an empty-string type as "not supplied" rather than 400', async () => {
    const res = await addDoc({ documentId: DOC_ID, type: '', name: 'n' });
    expect(res.statusCode).toBe(200);
  });

  it('refuses a non-string type', async () => {
    const res = await addDoc({ documentId: DOC_ID, type: { evil: true }, name: 'n' });
    expect(res.statusCode).toBe(400);
    expect(Valuation409A.addDocument).not.toHaveBeenCalled();
  });

  it('runs AFTER the #1852 document-ownership guard, so it cannot weaken it', async () => {
    // An unresolvable document is still a 404, not a type 400 — the ordering
    // matters because a 400 naming the enum would otherwise confirm the
    // valuation exists to a caller probing with a foreign documentId.
    const res = await addDoc({ documentId: 'doc-unknown', type: 'BOGUS', name: 'n' });
    expect(res.statusCode).toBe(404);
    expect(res.body.error).toBe('Document not found');
  });
});

describe('#1867 the check degrades safely when the schema is unreadable', () => {
  /**
   * If a refactor moves or renames the declaration, the handler must not start
   * refusing every write — a validator that rejects what it cannot read is how a
   * hardening change becomes an outage (the same reasoning as `typeMatches`'
   * default branch). It passes through instead, and the schema-side test in
   * nestedEnumValidation.test.js is what catches the declaration going missing.
   */
  it('passes a value through when the declared enum is absent', async () => {
    const original = Valuation409A.schema;
    Valuation409A.schema = { documents: { type: 'array', items: {} } };
    try {
      const res = await addDoc({ documentId: DOC_ID, type: 'ANYTHING_AT_ALL', name: 'n' });
      expect(res.statusCode).toBe(200);
      expect(Valuation409A.addDocument).toHaveBeenCalled();
    } finally {
      Valuation409A.schema = original;
    }
  });

  it('passes a value through when the model exposes no schema at all', async () => {
    const original = Valuation409A.schema;
    delete Valuation409A.schema;
    try {
      const res = await addDoc({ documentId: DOC_ID, type: 'ANYTHING_AT_ALL', name: 'n' });
      expect(res.statusCode).toBe(200);
    } finally {
      Valuation409A.schema = original;
    }
  });

  it('reads the enum from the schema rather than a retyped literal', async () => {
    // Narrow the declared enum and confirm the handler follows it. This is what
    // proves there is a single source of truth: a hardcoded list in the
    // controller would keep accepting the removed value.
    const original = Valuation409A.schema;
    Valuation409A.schema = {
      documents: { type: 'array', items: { type: { type: 'string', enum: ['only_this'] } } },
    };
    try {
      const refused = await addDoc({ documentId: DOC_ID, type: 'valuation_report', name: 'n' });
      expect(refused.statusCode).toBe(400);

      const accepted = await addDoc({ documentId: DOC_ID, type: 'only_this', name: 'n' });
      expect(accepted.statusCode).toBe(200);
    } finally {
      Valuation409A.schema = original;
    }
  });
});
