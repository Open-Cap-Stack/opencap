'use strict';

/**
 * Issue #942 — materialEventController had NO company scoping anywhere
 *
 * A grep for every ownership primitive in this controller returned zero. The
 * route gates established a role (down to `service_provider`) and nothing ever
 * established a company. Four distinct gaps, two of which were not in the
 * original report:
 *
 *   1. `/company/:companyId` endpoints took the company from the URL.
 *   2. All `:eventId` handlers resolved by id alone.
 *   3. NOT REPORTED — createEvent and both detectFrom* endpoints wrote a
 *      client-supplied companyId, so a caller could PLANT material events in
 *      another company. Material events drive 409A valuation triggers and
 *      compliance deadlines, so a fabricated event manufactures a compliance
 *      obligation for a tenant the caller has no relationship with, and a
 *      resolved/dismissed one can suppress a real trigger.
 *   4. NOT REPORTED, and the worst — getActionRequired and
 *      getValuationTriggers read companyId from the QUERY STRING and passed
 *      `companyId || null` to model statics that do
 *      `if (companyId) query.companyId = companyId`. So OMITTING the parameter
 *      returned every company's rows. No id guessing: just leave it off.
 *
 * Gap 4 is why this suite asserts the no-parameter case explicitly — a test
 * that only ever supplies a companyId would pass against the vulnerable code.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../models/MaterialEvent', () => ({
  create: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  countDocuments: jest.fn(),
  updateOne: jest.fn(),
  acknowledge: jest.fn(),
  markActionRequired: jest.fn(),
  resolve: jest.fn(),
  dismiss: jest.fn(),
  addActionItem: jest.fn(),
  completeActionItem: jest.fn(),
  findActionRequired: jest.fn(),
  findValuationTriggers: jest.fn(),
  getCompanySummary: jest.fn(),
  detectFromFinancingRound: jest.fn(),
  detectFromEmployeeChange: jest.fn(),
}));

const MaterialEvent = require('../../models/MaterialEvent');
const controller = require('../../controllers/materialEventController');

const OWNER_CO = 'ainative-studio';
const OTHER_CO = 'spacetime-industries';

const VICTIM_EVENT = {
  eventId: 'evt-victim',
  companyId: OWNER_CO,
  eventType: 'financing_round',
  description: 'VICTIM_EVENT_MARKER',
  triggersValuation: true,
};

// service_provider is the lowest role the routes admit, so it is the right
// probe: if it is refused, every higher non-admin role is too.
const OUTSIDER = { userId: 'sp-1', role: 'service_provider', companyId: OTHER_CO };
const OWNER = { userId: 'f-1', role: 'founder', companyId: OWNER_CO };
const SCOPELESS = { userId: 'n-1', role: 'founder', companyId: null };
const ADMIN = { userId: 'sa', role: 'super_admin', companyId: OTHER_CO };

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
  MaterialEvent.findOne.mockResolvedValue(VICTIM_EVENT);
});

describe('Issue #942 — material event company scoping', () => {
  describe('gap 4: query-string list endpoints leaked the whole platform', () => {
    it.each([
      ['getActionRequired', 'findActionRequired'],
      ['getValuationTriggers', 'findValuationTriggers'],
    ])('%s confines a non-admin who supplies NO companyId', async (handler, stat) => {
      MaterialEvent[stat].mockResolvedValue([]);

      await call(handler, OUTSIDER, { query: {} });

      // The vulnerable code called this with null, which the model static
      // treats as "every company". It must now receive the caller's company.
      expect(MaterialEvent[stat]).toHaveBeenCalledWith(OTHER_CO);
    });

    it.each([
      ['getActionRequired', 'findActionRequired'],
      ['getValuationTriggers', 'findValuationTriggers'],
    ])('%s refuses a non-admin asking for another company', async (handler, stat) => {
      const res = await call(handler, OUTSIDER, { query: { companyId: OWNER_CO } });

      expect(res.statusCode).toBe(403);
      expect(MaterialEvent[stat]).not.toHaveBeenCalled();
    });

    it.each([
      ['getActionRequired', 'findActionRequired'],
      ['getValuationTriggers', 'findValuationTriggers'],
    ])('%s refuses a scopeless caller rather than serving the platform', async (handler, stat) => {
      const res = await call(handler, SCOPELESS, { query: {} });

      expect(res.statusCode).toBe(403);
      expect(MaterialEvent[stat]).not.toHaveBeenCalled();
    });

    it('still allows an admin a deliberate platform-wide view', async () => {
      // The three-state contract: undefined means "no company filter", which
      // is what the model static needs. Collapsing it with the refusal case
      // would either break admins or re-open the leak.
      MaterialEvent.findActionRequired.mockResolvedValue([]);

      await call('getActionRequired', ADMIN, { query: {} });

      expect(MaterialEvent.findActionRequired).toHaveBeenCalledWith(undefined);
    });
  });

  describe('gap 1: :companyId path param was trusted', () => {
    it.each(['getCompanyEvents', 'getCompanySummary', 'getComplianceDashboard'])(
      '%s refuses a cross-company path param',
      async (handler) => {
        const res = await call(handler, OUTSIDER, { params: { companyId: OWNER_CO } });

        expect(res.statusCode).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('VICTIM_EVENT_MARKER');
      }
    );

    it('getCompanyEvents serves the caller their own company', async () => {
      MaterialEvent.find.mockResolvedValue([]);
      MaterialEvent.countDocuments.mockResolvedValue(0);

      const res = await call('getCompanyEvents', OWNER, { params: { companyId: OWNER_CO } });

      expect(res.statusCode).toBe(200);
      expect(MaterialEvent.find).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: OWNER_CO }),
        expect.anything()
      );
    });
  });

  describe('gap 2: :eventId handlers had no company comparison', () => {
    it('getEvent 404s a cross-company event without disclosing it', async () => {
      const res = await call('getEvent', OUTSIDER, { params: { eventId: 'evt-victim' } });

      // 404 not 403: event ids are guessable and the existence of a company's
      // material event is itself a signal.
      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('VICTIM_EVENT_MARKER');
    });

    it.each([
      ['acknowledgeEvent', 'acknowledge'],
      ['markActionRequired', 'markActionRequired'],
      ['resolveEvent', 'resolve'],
      ['dismissEvent', 'dismiss'],
      ['addActionItem', 'addActionItem'],
    ])('%s CHANGES NOTHING when refused', async (handler, stat) => {
      const res = await call(handler, OUTSIDER, {
        params: { eventId: 'evt-victim' },
        body: { notes: 'x', description: 'y', dueDate: '2026-01-01' },
      });

      expect(res.statusCode).toBe(404);
      // The decisive assertion: a 404 returned AFTER the state change would
      // leave the other company's compliance record mutated regardless.
      expect(MaterialEvent[stat]).not.toHaveBeenCalled();
    });

    it('completeActionItem authorizes through the parent event', async () => {
      const res = await call('completeActionItem', OUTSIDER, {
        params: { eventId: 'evt-victim', actionItemId: 'ai-1' },
        body: {},
      });

      expect(res.statusCode).toBe(404);
      expect(MaterialEvent.completeActionItem).not.toHaveBeenCalled();
    });

    it('updateEvent does not mutate a cross-company event', async () => {
      const res = await call('updateEvent', OUTSIDER, {
        params: { eventId: 'evt-victim' },
        body: { description: 'tampered' },
      });

      expect(res.statusCode).toBe(404);
      expect(MaterialEvent.updateOne).not.toHaveBeenCalled();
    });

    it('updateEvent strips companyId so a non-admin cannot move an event', async () => {
      // Reassigning tenancy through an update body would defeat the read-side
      // fix entirely, so this is asserted separately from the refusal cases.
      MaterialEvent.findOne.mockResolvedValue({ ...VICTIM_EVENT });
      MaterialEvent.updateOne.mockResolvedValue({});

      await call('updateEvent', OWNER, {
        params: { eventId: 'evt-victim' },
        body: { description: 'legit', companyId: OTHER_CO },
      });

      const [, update] = MaterialEvent.updateOne.mock.calls[0];
      expect(update.$set).not.toHaveProperty('companyId');
    });

    it('lets the owning company resolve its own event', async () => {
      MaterialEvent.resolve.mockResolvedValue({ ...VICTIM_EVENT, status: 'resolved' });

      const res = await call('resolveEvent', OWNER, {
        params: { eventId: 'evt-victim' },
        body: { notes: 'done' },
      });

      expect(res.statusCode).toBe(200);
      expect(MaterialEvent.resolve).toHaveBeenCalled();
    });
  });

  describe('gap 3: write paths let a caller PLANT events in another company', () => {
    it('createEvent ignores a client-supplied companyId', async () => {
      MaterialEvent.create.mockResolvedValue({ eventId: 'new' });

      await call('createEvent', OUTSIDER, {
        body: { companyId: OWNER_CO, eventType: 'financing_round', description: 'planted' },
      });

      const [record] = MaterialEvent.create.mock.calls[0];
      expect(record.companyId).toBe(OTHER_CO);
      expect(record.companyId).not.toBe(OWNER_CO);
    });

    it('detectFromFundraisingRound pins the company', async () => {
      MaterialEvent.detectFromFinancingRound.mockResolvedValue({ eventId: 'new' });

      await call('detectFromFundraisingRound', OUTSIDER, {
        body: { companyId: OWNER_CO, name: 'Series A', amount: 1000000 },
      });

      const [roundData] = MaterialEvent.detectFromFinancingRound.mock.calls[0];
      expect(roundData.companyId).toBe(OTHER_CO);
    });

    it('detectFromEmployeeChange pins the company', async () => {
      MaterialEvent.detectFromEmployeeChange.mockResolvedValue({ eventId: 'new' });

      await call('detectFromEmployeeChange', OUTSIDER, {
        body: { changeType: 'departure', employeeData: { companyId: OWNER_CO, name: 'X' } },
      });

      const [employeeData] = MaterialEvent.detectFromEmployeeChange.mock.calls[0];
      expect(employeeData.companyId).toBe(OTHER_CO);
    });

    it('refuses a scopeless caller on every write path', async () => {
      for (const [handler, body] of [
        ['createEvent', { eventType: 'financing_round' }],
        ['detectFromFundraisingRound', { name: 'r' }],
        ['detectFromEmployeeChange', { changeType: 'hire', employeeData: {} }],
      ]) {
        const res = await call(handler, SCOPELESS, { body });
        expect(res.statusCode).toBe(403);
      }

      expect(MaterialEvent.create).not.toHaveBeenCalled();
      expect(MaterialEvent.detectFromFinancingRound).not.toHaveBeenCalled();
      expect(MaterialEvent.detectFromEmployeeChange).not.toHaveBeenCalled();
    });
  });

  describe('untenanted rows (#970)', () => {
    it('refuses an event whose tenancy cannot be determined', async () => {
      MaterialEvent.findOne.mockResolvedValue({ eventId: 'evt-orphan', description: 'ORPHAN' });

      const res = await call('getEvent', OWNER, { params: { eventId: 'evt-orphan' } });

      expect(res.statusCode).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('ORPHAN');
    });
  });

  describe('anti-vacuity', () => {
    it('the owner genuinely reaches their own event', async () => {
      // If every assertion above passed because the handlers refuse
      // everything, this fails.
      const res = await call('getEvent', OWNER, { params: { eventId: 'evt-victim' } });

      expect(res.statusCode).toBe(200);
      expect(JSON.stringify(res.body)).toContain('VICTIM_EVENT_MARKER');
    });
  });
});
