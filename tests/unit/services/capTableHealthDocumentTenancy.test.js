/**
 * Issue #1411: the Cap Table Health score's document-completeness component is
 * wrong for every company whose documents were synced from Clerky.
 *
 * #1411 is the root-cause issue for the `documents` table carrying tenancy
 * under TWO field names. Its QA comment named a fourth affected reader that the
 * issue body missed — capTableHealthService.gatherCompanyData — and this file
 * fixes that reader. The migration #1411 actually proposes (normalise the write
 * paths onto `ownerCompany` and backfill the live table) is NOT done here; see
 * the issue thread for why that is a separate, human-approved change.
 *
 * THREE INDEPENDENT DEFECTS, all in one scorer, all producing a confidently
 * wrong number rather than an error:
 *
 * 1. THE TENANCY FILTER MISSES HALF THE WRITERS.
 *    `gatherCompanyData` does `safeFind('Document', { companyId })`.
 *    documentController.createDocument writes `companyId`;
 *    clerkyIntegrationController writes `ownerCompany` (and models/Document.js
 *    declares only `ownerCompany`). ZeroDB has no OR, so one filter cannot
 *    select both — every Clerky-synced document is invisible to this read.
 *
 * 2. THE SCORER READS A FIELD CLERKY NEVER WRITES.
 *    `scoreDocumentCompleteness` does `documents.map(d => d.type)`. Clerky's
 *    insert sets `category` and no `type` at all. So even once the tenancy
 *    filter finds those rows, every one of them contributes `undefined`,
 *    gets dropped by `.filter(Boolean)`, and scores as missing.
 *
 * 3. THE VOCABULARIES DO NOT MATCH.
 *    REQUIRED_DOCUMENT_TYPES is snake_case ('bylaws', 'board_consents');
 *    CLERKY_DOCUMENT_TYPES writes title-case categories ('Bylaws',
 *    'Board Consent'). Even comparing category to type directly would miss.
 *
 * Net effect: a company that has uploaded its bylaws, certificate of
 * incorporation and board consents through the Clerky integration is told its
 * document completeness is 0/100 and that all five required documents are
 * missing. That is the #1220 failure mode (the score reading 0 for a company
 * with real data) in a second, narrower form — and it is worse than a blank
 * widget, because a specific, actionable, false claim invites the founder to
 * go re-upload documents they already have.
 */

jest.mock('../../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

const databaseAdapter = require('../../../services/databaseAdapter');
const service = require('../../../services/capTableHealthService');

const COMPANY = 'ainative-studio';
const RIVAL = 'spacetime-industries';

/** Written by documentController.createDocument: companyId + type. */
const NATIVE_DOCS = [
  { _id: 'n1', companyId: COMPANY, type: 'articles_of_incorporation', name: 'Articles.pdf' },
  { _id: 'n2', companyId: COMPANY, type: 'stock_plan', name: 'Stock Plan.pdf' },
];

/**
 * Written by clerkyIntegrationController: ownerCompany + category, NO type.
 * Categories are the real CLERKY_DOCUMENT_TYPES values.
 */
const CLERKY_DOCS = [
  { _id: 'c1', ownerCompany: COMPANY, category: 'Bylaws', name: 'Bylaws' },
  { _id: 'c2', ownerCompany: COMPANY, category: 'Board Consent', name: 'Board Consent' },
  { _id: 'c3', ownerCompany: COMPANY, category: 'Certificate of Incorporation', name: 'Certificate of Incorporation' },
];

/**
 * The adapter mock models ZeroDB honestly: an equality filter on one key, no
 * OR. A mock that returned every row regardless of filter would hide defect 1
 * entirely, which is the whole point of this file.
 */
function mockAdapter({ docs = [...NATIVE_DOCS, ...CLERKY_DOCS], others = {} } = {}) {
  databaseAdapter.find.mockImplementation(async (model, query) => {
    if (model === 'Document') {
      return docs.filter((d) => {
        if ('companyId' in (query || {})) return d.companyId === query.companyId;
        if ('ownerCompany' in (query || {})) return d.ownerCompany === query.ownerCompany;
        return false;
      });
    }
    return others[model] ?? [];
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAdapter();
});

describe('#1411 gatherCompanyData must find documents under BOTH tenancy spellings', () => {
  it('returns the Clerky-synced documents, not only the natively-created ones', async () => {
    const data = await service.gatherCompanyData(COMPANY);

    const ids = (data.documents || []).map((d) => d._id).sort();
    expect(ids).toEqual(['c1', 'c2', 'c3', 'n1', 'n2']);
  });

  it('queries both keys rather than one', async () => {
    await service.gatherCompanyData(COMPANY);

    const docQueries = databaseAdapter.find.mock.calls
      .filter((c) => c[0] === 'Document')
      .map((c) => Object.keys(c[1] || {}));
    const flat = docQueries.flat();
    expect(flat).toContain('companyId');
    expect(flat).toContain('ownerCompany');
  });

  it('does not double-count a row carrying both keys', async () => {
    mockAdapter({ docs: [{ _id: 'both', companyId: COMPANY, ownerCompany: COMPANY, type: 'bylaws' }] });

    const data = await service.gatherCompanyData(COMPANY);
    expect(data.documents).toHaveLength(1);
  });

  it('still excludes another company under either spelling', async () => {
    // The read is widened, so the tenancy boundary has to be re-asserted —
    // widening WHERE a row may be found must not widen WHOSE rows are found.
    mockAdapter({
      docs: [
        { _id: 'mine', companyId: COMPANY, type: 'bylaws' },
        { _id: 'theirs_a', companyId: RIVAL, type: 'bylaws' },
        { _id: 'theirs_b', ownerCompany: RIVAL, category: 'Bylaws' },
      ],
    });

    const data = await service.gatherCompanyData(COMPANY);
    expect((data.documents || []).map((d) => d._id)).toEqual(['mine']);
  });

  it('drops a sibling-prefix tenant (#979 substring matching)', async () => {
    mockAdapter({
      docs: [
        { _id: 'mine', companyId: COMPANY, type: 'bylaws' },
        { _id: 'sibling', companyId: `${COMPANY}-team`, type: 'bylaws' },
      ],
    });

    const data = await service.gatherCompanyData(COMPANY);
    expect((data.documents || []).map((d) => d._id)).toEqual(['mine']);
  });

  it('still degrades gracefully when one document read fails', async () => {
    // The existing contract: a failed read yields [] and scores as "missing"
    // rather than 500ing the dashboard. Widening to two reads must not turn one
    // flaky read into a thrown error.
    databaseAdapter.find.mockImplementation(async (model, query) => {
      if (model === 'Document' && 'ownerCompany' in (query || {})) {
        throw new Error('zerodb down');
      }
      if (model === 'Document') return NATIVE_DOCS;
      return [];
    });

    const data = await service.gatherCompanyData(COMPANY);
    expect((data.documents || []).map((d) => d._id)).toEqual(['n1', 'n2']);
  });
});

describe('#1411 scoreDocumentCompleteness must recognise a Clerky document', () => {
  // Defects 2 and 3. Even with the tenancy filter fixed, a Clerky row carries
  // `category: 'Bylaws'` and no `type`, while the scorer reads `d.type` and
  // compares against snake_case 'bylaws'.
  it('counts a document that carries only a category', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness([{ _id: 'c1', category: 'Bylaws' }]) };

    expect(result.documentCompleteness.presentTypes).toContain('bylaws');
    expect(result.documentCompleteness.missingTypes).not.toContain('bylaws');
  });

  it('maps every Clerky category that corresponds to a required type', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness(CLERKY_DOCS) };

    const present = result.documentCompleteness.presentTypes.sort();
    // Certificate of Incorporation IS the articles of incorporation under the
    // name Delaware uses; Board Consent satisfies board_consents.
    expect(present).toContain('bylaws');
    expect(present).toContain('board_consents');
    expect(present).toContain('articles_of_incorporation');
  });

  it('does not score 0 for a company whose documents all came from Clerky', async () => {
    // THE HEADLINE BUG. Three real governance documents, score 0, all five
    // required types reported missing.
    const result = { documentCompleteness: service.scoreDocumentCompleteness(CLERKY_DOCS) };

    expect(result.documentCompleteness.score).toBeGreaterThan(0);
    expect(result.documentCompleteness.missingTypes).toHaveLength(2); // stock_plan, shareholder_agreement
  });

  it('still prefers an explicit type over a category', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness([{ _id: 'x', type: 'stock_plan', category: 'Bylaws' }]) };

    expect(result.documentCompleteness.presentTypes).toContain('stock_plan');
  });

  it('still reports 0 and all types missing for a company with no documents', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness([]) };

    expect(result.documentCompleteness.score).toBe(0);
    expect(result.documentCompleteness.missingTypes).toHaveLength(5);
  });

  it('does not invent a type from an unrelated category', async () => {
    // The mapping must be an allowlist. Scoring an IP Assignment as a required
    // governance document would be a false pass — the opposite failure, and
    // worse, since it tells a founder they are compliant when they are not.
    const result = { documentCompleteness: service.scoreDocumentCompleteness([{ _id: 'ip', category: 'IP Assignment' }, { _id: 'safe', category: 'SAFE' }]) };

    expect(result.documentCompleteness.score).toBe(0);
    expect(result.documentCompleteness.missingTypes).toHaveLength(5);
  });

  it('ignores case and separator drift in a category', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness([{ _id: 'a', category: 'bylaws' }, { _id: 'b', category: 'board consent' }]) };

    const present = result.documentCompleteness.presentTypes;
    expect(present).toContain('bylaws');
    expect(present).toContain('board_consents');
  });

  it('tolerates a document row that is null or carries neither field', async () => {
    const result = { documentCompleteness: service.scoreDocumentCompleteness([null, {}, { _id: 'ok', type: 'bylaws' }]) };

    expect(result.documentCompleteness.presentTypes).toEqual(['bylaws']);
  });
});
