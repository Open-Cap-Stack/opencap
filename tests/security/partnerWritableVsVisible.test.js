/**
 * Regression tests for #1166 — a gap in my own #894/#1128 fix.
 *
 * "MAY THIS CALLER SEE THIS ROW" AND "MAY THIS CALLER WRITE THIS ROW" ARE
 * DIFFERENT QUESTIONS, and for platform-wide partners they diverge completely.
 *
 * `resolveVisiblePartner` deliberately treats a partner with no `companyId` as
 * visible to EVERY tenant — correct, because those are shared directory entries
 * that `getPartners` merges into every company's list by design, and applying
 * #970's deny-on-null would hide them all. But eight MUTATING handlers used
 * that same helper as their only gate, so any founder or accountant at any
 * company could edit a shared row every other company sees.
 *
 * WHY THIS ONE IS WORTH RECORDING RATHER THAN JUST PATCHING. I introduced the
 * null-company exception in #894 deliberately, and documented it carefully —
 * the comment explains why #970's rule would be wrong there. That reasoning was
 * correct FOR THE READ PATH, and I then reused the helper on write paths
 * without re-asking the question.
 *
 *   A carefully-justified exception is easier to over-apply than an
 *   unjustified one, because the justification travels with the name.
 *
 * It is also the same error as #1140, where I guarded which trigger could be
 * FIRED but not who it was SENT TO. Both are "the guard answers a narrower
 * question than the call site needs" — and in both cases the guard I wrote was
 * correct for the case I had in mind.
 *
 * THE ISSUE NAMED ONE HANDLER; AUDITING EVERY CALL SITE FOUND EIGHT.
 * updatePartner, addContact, setPrimaryContact, scheduleCall, updateCallStatus,
 * addCommunication, activatePartner, deactivatePartner. The four genuine reads
 * (getPartner, getUpcomingCalls, getCommunicationHistory, getPartnerSummary)
 * keep the visible helper, and that split is asserted structurally below so a
 * future handler has to pick a side rather than inheriting whichever helper is
 * nearest.
 *
 * ON THE STATUS CODE: the platform-wide write refusal is 403, not the 404 used
 * everywhere else in this sweep. That is deliberate — the row's existence is
 * not a secret, since every tenant can see it in their own partner list, so
 * there is nothing to conceal and a 404 would be actively misleading about why
 * the write failed. Anti-enumeration only applies where the id's existence is
 * itself the leak.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/ValuationPartner', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findActive: jest.fn().mockResolvedValue([]),
  searchPartners: jest.fn().mockResolvedValue([]),
  create: jest.fn((d) => Promise.resolve(d)),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  addContact: jest.fn().mockResolvedValue({}),
  setPrimaryContact: jest.fn().mockResolvedValue({}),
  scheduleCall: jest.fn().mockResolvedValue({}),
  updateCallStatus: jest.fn().mockResolvedValue({}),
  addCommunication: jest.fn().mockResolvedValue({}),
  activate: jest.fn().mockResolvedValue({}),
  deactivate: jest.fn().mockResolvedValue({}),
  getPartnerSummary: jest.fn().mockResolvedValue({})
}));

const partners = require('../../controllers/valuationPartnerController');
const ValuationPartner = require('../../models/ValuationPartner');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { params = {}, body = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query: {},
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

// Every handler that MUTATES and therefore needs the writable gate.
const WRITE_HANDLERS = [
  'updatePartner',
  'addContact',
  'setPrimaryContact',
  'scheduleCall',
  'updateCallStatus',
  'addCommunication',
  'activatePartner',
  'deactivatePartner'
];

// The genuine reads, which keep the visible gate.
const READ_HANDLERS = [
  'getPartner',
  'getUpcomingCalls',
  'getCommunicationHistory',
  'getPartnerSummary'
];

// Every mutator the helper must prevent reaching.
const MUTATORS = [
  'updateOne',
  'addContact',
  'setPrimaryContact',
  'scheduleCall',
  'updateCallStatus',
  'addCommunication',
  'activate',
  'deactivate'
];

const noMutation = () => {
  for (const m of MUTATORS) {
    expect(ValuationPartner[m]).not.toHaveBeenCalled();
  }
};

const platformWide = (o = {}) => ({
  partnerId: 'P-GLOBAL',
  companyId: null,
  name: 'Shared Valuation Firm',
  status: 'active',
  contacts: [],
  ...o
});

const body = { name: 'edited', status: 'active', email: 'x@y.example', scheduledAt: new Date(Date.now() + 86400000).toISOString(), notes: 'n' };

describe('platform-wide partners are READ-ONLY for a tenant (#1166)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ValuationPartner.findOne.mockResolvedValue(platformWide());
  });

  describe.each(WRITE_HANDLERS)('%s', (handler) => {
    it.each(['admin', 'founder', 'accountant', 'manager', 'service_provider'])(
      'refuses a %s writing to a shared row',
      async (role) => {
        const res = makeRes();
        await partners[handler](req(role, { params: { partnerId: 'P-GLOBAL' }, body }), res);

        expect(res.status).toHaveBeenCalledWith(403);
        noMutation();
      }
    );

    it('allows a platform role to maintain the shared row', async () => {
      // The feature must keep working: someone has to be able to curate the
      // shared directory. Failing closed on everything is how #1007 broke SPV
      // lifecycle transitions.
      const res = makeRes();
      await partners[handler](
        req('super_admin', { params: { partnerId: 'P-GLOBAL' }, body, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(403);
    });

    it('answers 403, not 404, for the shared-row refusal', async () => {
      // Deliberate: the row's existence is not a secret — every tenant sees it
      // in their own partner list — so there is nothing to conceal and a 404
      // would be misleading about WHY the write failed. Anti-enumeration
      // applies only where the id's existence is itself the leak.
      const res = makeRes();
      await partners[handler](req('founder', { params: { partnerId: 'P-GLOBAL' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.status).not.toHaveBeenCalledWith(404);
    });
  });

  describe.each(READ_HANDLERS)('%s still reads a shared row', (handler) => {
    it('serves any tenant', async () => {
      // The null-company exception is correct for reads and must survive: these
      // are shared directory entries, and #970's deny-on-null would hide every
      // one of them.
      const res = makeRes();
      await partners[handler](req('founder', { params: { partnerId: 'P-GLOBAL' } }), res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(res.status).not.toHaveBeenCalledWith(404);
    });
  });
});

describe("a company's OWN partner stays writable (#1166)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ValuationPartner.findOne.mockResolvedValue(platformWide({ partnerId: 'P-OWN', companyId: OWN }));
  });

  it.each(WRITE_HANDLERS)('%s serves the owning company', async (handler) => {
    const res = makeRes();
    await partners[handler](req('manager', { params: { partnerId: 'P-OWN' }, body }), res);

    expect(res.status).not.toHaveBeenCalledWith(403);
    expect(res.status).not.toHaveBeenCalledWith(404);
  });

  it.each(WRITE_HANDLERS)("%s still refuses ANOTHER company's partner with 404", async (handler) => {
    // The #894 behaviour must not regress: a foreign company-owned row answers
    // 404 so partner ids cannot be enumerated across tenants. Only the
    // platform-wide case answers 403.
    ValuationPartner.findOne.mockResolvedValue(platformWide({ partnerId: 'P-V', companyId: VICTIM }));

    const res = makeRes();
    await partners[handler](req('manager', { params: { partnerId: 'P-V' }, body }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    noMutation();
  });

  it.each(WRITE_HANDLERS)('%s still answers 404 for a missing partner', async (handler) => {
    ValuationPartner.findOne.mockResolvedValue(null);

    const res = makeRes();
    await partners[handler](req('manager', { params: { partnerId: 'NOPE' }, body }), res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('updatePartner still strips companyId, so #894 has not regressed', async () => {
    await partners.updatePartner(
      req('manager', {
        params: { partnerId: 'P-OWN' },
        body: { name: 'ok', companyId: 'COMP-ELSEWHERE' }
      }),
      makeRes()
    );

    expect(ValuationPartner.updateOne).toHaveBeenCalled();
    const [, update] = ValuationPartner.updateOne.mock.calls[0];
    const fields = update.$set || update;
    expect(fields).not.toHaveProperty('companyId');
  });
});

describe('the two questions have two names (#1166)', () => {
  it('every mutating handler uses the WRITABLE helper and no read handler does', () => {
    // Structural, because the real failure was a reusable helper whose name did
    // not say which question it answered. A future handler must pick a side
    // rather than inheriting whichever helper is nearest.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'valuationPartnerController.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    const bodyOf = (name) => {
      const start = code.indexOf(`exports.${name} = async`);
      expect(start).toBeGreaterThan(-1);
      return code.slice(start, code.indexOf('\n};', start));
    };

    for (const h of WRITE_HANDLERS) {
      expect(bodyOf(h)).toContain('resolveWritablePartner');
      expect(bodyOf(h)).not.toContain('resolveVisiblePartner');
    }
    for (const h of READ_HANDLERS) {
      expect(bodyOf(h)).toContain('resolveVisiblePartner');
      expect(bodyOf(h)).not.toContain('resolveWritablePartner');
    }

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('const resolveWritablePartner');
    expect(code).toContain('const resolveVisiblePartner');
  });

  it('the writable helper does not simply delegate to the visible one', () => {
    // If it did, the whole distinction would be cosmetic — two names over one
    // rule is worse than one name, because it implies a guarantee it does not
    // provide.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'valuationPartnerController.js'),
      'utf8'
    );

    const start = src.indexOf('const resolveWritablePartner');
    const fnBody = src.slice(start, src.indexOf('\n};', start));

    expect(fnBody).not.toContain('resolveVisiblePartner');
    expect(fnBody).toContain('isPlatformRole');
  });

  it('stays greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');
    expect(
      fs.readFileSync(
        path.join(__dirname, '..', '..', 'controllers', 'valuationPartnerController.js')
      ).includes(0)
    ).toBe(false);
  });
});
