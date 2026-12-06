'use strict';

/**
 * Issue #2242 — exercises the REAL TermsAcceptance model (only the ZeroDB
 * transport seam is mocked) to prove the append-only create, the per-document
 * uniqueness read, and the field set actually round-trip through the store.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

// In-memory ZeroDB transport.
const store = { rows: [] };

jest.mock('../../services/zerodbService', () => ({
  projectId: 'test-project',
  initialize: jest.fn().mockResolvedValue(true),
  async insertRow(table, doc) {
    store.rows.push(doc);
    return { data: [{ row_id: `rid_${store.rows.length}`, row_data: doc }] };
  },
  async queryTable(table, { filter = {} } = {}) {
    // Server-side filter only matches top-level fields present in the row.
    const matched = store.rows.filter((r) =>
      Object.entries(filter).every(([k, v]) => r[k] === v)
    );
    return { data: matched.map((r, i) => ({ row_id: `rid_${i}`, row_data: r })) };
  },
}));

const TermsAcceptance = require('../../models/TermsAcceptance');

beforeEach(() => { store.rows = []; });

describe('#2242 TermsAcceptance model (real, store mocked)', () => {
  it('create writes a row with the full field set', async () => {
    const row = await TermsAcceptance.create({
      user_id: 'u1',
      document: 'terms',
      version: '2026-12-05',
      ip: '1.2.3.4',
      user_agent: 'jest',
      source: 'register',
    });
    expect(row.acceptanceId).toMatch(/^terms_/);
    expect(row.user_id).toBe('u1');
    expect(row.document).toBe('terms');
    expect(row.version).toBe('2026-12-05');
    expect(row.accepted_at).toEqual(expect.any(String));
    expect(row.ip).toBe('1.2.3.4');
    expect(row.user_agent).toBe('jest');
    expect(row.source).toBe('register');
    expect(store.rows).toHaveLength(1);
  });

  it('create throws when required fields are missing', async () => {
    await expect(TermsAcceptance.create({ document: 'terms', version: 'v' }))
      .rejects.toThrow('user_id is required');
    await expect(TermsAcceptance.create({ user_id: 'u', version: 'v' }))
      .rejects.toThrow('document is required');
    await expect(TermsAcceptance.create({ user_id: 'u', document: 'terms' }))
      .rejects.toThrow('version is required');
  });

  it('is append-only — two accepts of the same doc keep both rows', async () => {
    await TermsAcceptance.create({ user_id: 'u1', document: 'terms', version: 'v1' });
    await TermsAcceptance.create({ user_id: 'u1', document: 'terms', version: 'v1' });
    expect(store.rows).toHaveLength(2);
  });

  it('findByUser returns only that user\'s rows', async () => {
    await TermsAcceptance.create({ user_id: 'u1', document: 'terms', version: 'v1' });
    await TermsAcceptance.create({ user_id: 'u2', document: 'terms', version: 'v1' });
    const rows = await TermsAcceptance.findByUser('u1');
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe('u1');
  });

  it('findByUser returns [] for a falsy userId', async () => {
    expect(await TermsAcceptance.findByUser(null)).toEqual([]);
  });

  it('hasAccepted is true only for the exact user+document+version', async () => {
    await TermsAcceptance.create({ user_id: 'u1', document: 'terms', version: 'v1' });
    expect(await TermsAcceptance.hasAccepted('u1', 'terms', 'v1')).toBe(true);
    expect(await TermsAcceptance.hasAccepted('u1', 'terms', 'v2')).toBe(false);
    expect(await TermsAcceptance.hasAccepted('u1', 'privacy', 'v1')).toBe(false);
    expect(await TermsAcceptance.hasAccepted('u2', 'terms', 'v1')).toBe(false);
  });

  it('hasAccepted returns false on missing args', async () => {
    expect(await TermsAcceptance.hasAccepted(null, 'terms', 'v1')).toBe(false);
    expect(await TermsAcceptance.hasAccepted('u1', null, 'v1')).toBe(false);
    expect(await TermsAcceptance.hasAccepted('u1', 'terms', null)).toBe(false);
  });
});
