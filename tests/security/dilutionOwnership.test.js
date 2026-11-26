/**
 * Regression tests for issue #945
 *
 * controllers/dilutionController.js had no company check of any kind in 633
 * lines. Every route in routes/v1/dilutionRoutes.js is gated by
 * hasRole(['super_admin','admin','founder','manager']), which only proves the
 * caller holds one of those roles at SOME company. The controller then took a
 * company straight from the request and used it:
 *
 *   - SIX endpoints read `:companyId` out of the URL and passed it to a
 *     service unchecked — including getFullyDiluted, which returns a
 *     company's COMPLETE fully-diluted cap table, plus getHistory,
 *     getScenarios, getOptionPoolSummary and getSAFESummary.
 *
 *   - FOUR POST calculators read `companyId` out of the body unchecked.
 *
 *   - getScenario / updateScenario / deleteScenario / getCalculation /
 *     getScenarioCalculations resolved records by id with no ownership check.
 *     updateScenario and deleteScenario wrote FIRST and inferred "not found"
 *     from modifiedCount/deletedCount afterwards, so a cross-tenant write had
 *     already landed before anything was checked.
 *
 *   - compareScenarios took an ARBITRARY list of scenario ids and compared
 *     them with no check at all. That is the cross-tenant exfiltration path
 *     the issue names: pair one of your own scenarios with a victim's and read
 *     their figures out of the comparison result.
 *
 *   - createScenario took companyId verbatim from the body, so a scenario
 *     could be created under another tenant.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/DilutionScenario');
jest.mock('../../models/DilutionCalculation');
jest.mock('../../services/dilutionCalculationService');
jest.mock('../../services/safeDilutionService');
jest.mock('../../services/optionPoolCalculatorService');

const controller = require('../../controllers/dilutionController');
const DilutionScenario = require('../../models/DilutionScenario');
const DilutionCalculation = require('../../models/DilutionCalculation');
const DilutionCalculatorService = require('../../services/dilutionCalculationService');
const SAFEDilutionService = require('../../services/safeDilutionService');
const OptionPoolCalculatorService = require('../../services/optionPoolCalculatorService');

const ATTACKER_COMPANY = 'company-attacker';
const VICTIM_COMPANY = 'company-victim';

const NON_ADMIN_ROLES = ['founder', 'manager'];

// Content that must never reach the caller. A marker check is what proves data
// stayed in; a status code alone does not.
const VICTIM_MARKER = 'victim-preferred-stack-923847';

const makeRes = () => {
  const json = jest.fn();
  return { status: jest.fn().mockReturnValue({ json }), json };
};

const makeReq = (role, { params = {}, query = {}, body = {}, companyId = ATTACKER_COMPANY } = {}) => ({
  params,
  query,
  body,
  user: { _id: 'u', userId: 'u', role, companyId }
});

const victimScenario = () => ({
  scenarioId: 'DS-VICTIM01',
  companyId: VICTIM_COMPANY,
  name: 'Series B downside',
  notes: VICTIM_MARKER
});

describe('dilutionController company scoping (#945)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    DilutionScenario.findByScenarioId = jest.fn().mockResolvedValue(victimScenario());
    DilutionScenario.find = jest.fn().mockResolvedValue([]);
    DilutionScenario.create = jest.fn().mockResolvedValue({ scenarioId: 'DS-NEW' });
    DilutionScenario.updateOne = jest.fn().mockResolvedValue({ modifiedCount: 1 });
    DilutionScenario.deleteOne = jest.fn().mockResolvedValue({ deletedCount: 1 });
    DilutionCalculation.findByCalculationId = jest.fn().mockResolvedValue({
      calculationId: 'DC-VICTIM01',
      companyId: VICTIM_COMPANY,
      notes: VICTIM_MARKER
    });
    DilutionCalculation.findByScenario = jest.fn().mockResolvedValue([]);
    DilutionCalculatorService.getCompanyDilutionHistory = jest.fn().mockResolvedValue([]);
    DilutionCalculatorService.calculateFullyDiluted = jest.fn().mockResolvedValue({});
    DilutionCalculatorService.compareScenarios = jest.fn().mockResolvedValue({});
    DilutionCalculatorService.calculateFundingRound = jest.fn().mockResolvedValue({});
    SAFEDilutionService.getCompanySAFEDilution = jest.fn().mockResolvedValue({});
    SAFEDilutionService.calculateSAFEDilution = jest.fn().mockResolvedValue({});
    OptionPoolCalculatorService.getCompanyOptionPoolSummary = jest.fn().mockResolvedValue({});
    OptionPoolCalculatorService.calculateOptionPool = jest.fn().mockResolvedValue({});
  });

  describe(':companyId path param is no longer trusted', () => {
    const pathCases = [
      {
        name: 'getHistory',
        run: (q, s) => controller.getHistory(q, s),
        effect: () => DilutionCalculatorService.getCompanyDilutionHistory
      },
      {
        name: 'getFullyDiluted',
        run: (q, s) => controller.getFullyDiluted(q, s),
        effect: () => DilutionCalculatorService.calculateFullyDiluted
      },
      {
        name: 'getOptionPoolSummary',
        run: (q, s) => controller.getOptionPoolSummary(q, s),
        effect: () => OptionPoolCalculatorService.getCompanyOptionPoolSummary
      },
      {
        name: 'getSAFESummary',
        run: (q, s) => controller.getSAFESummary(q, s),
        effect: () => SAFEDilutionService.getCompanySAFEDilution
      },
      {
        name: 'getScenarios',
        run: (q, s) => controller.getScenarios(q, s),
        effect: () => DilutionScenario.find
      }
    ];

    describe.each(pathCases)('$name', ({ run, effect }) => {
      it.each(NON_ADMIN_ROLES)('refuses a %s naming another company in the URL', async (role) => {
        const req = makeReq(role, { params: { companyId: VICTIM_COMPANY }, query: {} });
        const res = makeRes();

        await run(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        // The service must never be reached with the victim's company.
        expect(effect()).not.toHaveBeenCalled();
      });

      it('serves the caller their own company', async () => {
        const req = makeReq('manager', { params: { companyId: ATTACKER_COMPANY }, query: {} });
        const res = makeRes();

        await run(req, res);

        expect(res.status).not.toHaveBeenCalledWith(403);
        expect(effect()).toHaveBeenCalled();
      });

      it('serves super_admin across companies', async () => {
        const req = makeReq('super_admin', { params: { companyId: VICTIM_COMPANY }, query: {} });
        const res = makeRes();

        await run(req, res);

        expect(res.status).not.toHaveBeenCalledWith(403);
        expect(effect()).toHaveBeenCalled();
      });
    });
  });

  describe('body companyId is no longer trusted on the calculators', () => {
    const bodyCases = [
      {
        name: 'calculate',
        run: (q, s) => controller.calculate(q, s),
        body: { preMoney: 1000, newInvestment: 100, existingShares: 10 },
        effect: () => DilutionCalculatorService.calculateFundingRound
      },
      {
        name: 'calculateSAFE',
        run: (q, s) => controller.calculateSAFE(q, s),
        body: { safeAmount: 100, existingShares: 10, valuationCap: 1000 },
        effect: () => SAFEDilutionService.calculateSAFEDilution
      },
      {
        name: 'calculateOptionPool',
        run: (q, s) => controller.calculateOptionPool(q, s),
        body: { targetPoolPercentage: 10, currentTotalShares: 1000 },
        effect: () => OptionPoolCalculatorService.calculateOptionPool
      }
    ];

    describe.each(bodyCases)('$name', ({ run, body, effect }) => {
      it.each(NON_ADMIN_ROLES)('refuses a %s naming another company in the body', async (role) => {
        const req = makeReq(role, { body: { ...body, companyId: VICTIM_COMPANY } });
        const res = makeRes();

        await run(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(effect()).not.toHaveBeenCalled();
      });

      it('allows the caller their own company', async () => {
        const req = makeReq('manager', { body: { ...body, companyId: ATTACKER_COMPANY } });
        const res = makeRes();

        await run(req, res);

        expect(res.status).not.toHaveBeenCalledWith(403);
      });
    });
  });

  describe('scenario and calculation records are ownership-checked', () => {
    const recordCases = [
      { name: 'getScenario', run: (q, s) => controller.getScenario(q, s) },
      {
        name: 'updateScenario',
        run: (q, s) => controller.updateScenario(q, s),
        body: { name: 'hijacked' },
        effect: () => DilutionScenario.updateOne
      },
      {
        name: 'deleteScenario',
        run: (q, s) => controller.deleteScenario(q, s),
        effect: () => DilutionScenario.deleteOne
      },
      {
        name: 'getScenarioCalculations',
        run: (q, s) => controller.getScenarioCalculations(q, s),
        effect: () => DilutionCalculation.findByScenario
      }
    ];

    describe.each(recordCases)('$name', ({ run, body = {}, effect }) => {
      it.each(NON_ADMIN_ROLES)('refuses a %s on another company\'s scenario', async (role) => {
        const req = makeReq(role, {
          params: { scenarioId: 'DS-VICTIM01' },
          body: { ...body }
        });
        const res = makeRes();

        await run(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        if (effect) expect(effect()).not.toHaveBeenCalled();
      });

      it.each(NON_ADMIN_ROLES)('never leaks the victim scenario to a %s', async (role) => {
        const req = makeReq(role, {
          params: { scenarioId: 'DS-VICTIM01' },
          body: { ...body }
        });
        const res = makeRes();

        await run(req, res);

        const sent = JSON.stringify([
          res.json.mock.calls,
          res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
        ]);
        expect(sent).not.toContain(VICTIM_MARKER);
        expect(sent).not.toContain('Series B downside');
      });

      it('serves the owning company', async () => {
        DilutionScenario.findByScenarioId = jest.fn().mockResolvedValue({
          ...victimScenario(),
          scenarioId: 'DS-OWN',
          companyId: ATTACKER_COMPANY
        });

        const req = makeReq('manager', { params: { scenarioId: 'DS-OWN' }, body: { ...body } });
        const res = makeRes();

        await run(req, res);

        expect(res.status).not.toHaveBeenCalledWith(403);
      });
    });

    it('getCalculation refuses another company\'s calculation', async () => {
      const req = makeReq('manager', { params: { calculationId: 'DC-VICTIM01' } });
      const res = makeRes();

      await controller.getCalculation(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      const sent = JSON.stringify([
        res.json.mock.calls,
        res.status.mock.results.map((r) => r.value && r.value.json && r.value.json.mock.calls)
      ]);
      expect(sent).not.toContain(VICTIM_MARKER);
    });

    it('authorizes before writing on update, not after', async () => {
      const req = makeReq('manager', {
        params: { scenarioId: 'DS-VICTIM01' },
        body: { name: 'hijacked' }
      });
      await controller.updateScenario(req, makeRes());

      // The old code called updateOne first and inferred not-found from
      // modifiedCount, so the write had already landed.
      expect(DilutionScenario.updateOne).not.toHaveBeenCalled();
    });

    it('will not let an update move a scenario to another company', async () => {
      DilutionScenario.findByScenarioId = jest.fn().mockResolvedValue({
        scenarioId: 'DS-OWN',
        companyId: ATTACKER_COMPANY
      });

      const req = makeReq('manager', {
        params: { scenarioId: 'DS-OWN' },
        body: { name: 'fine', companyId: VICTIM_COMPANY, scenarioId: 'DS-HIJACK' }
      });
      await controller.updateScenario(req, makeRes());

      const update = DilutionScenario.updateOne.mock.calls[0][1];
      expect(update).not.toHaveProperty('companyId');
      expect(update).not.toHaveProperty('scenarioId');
      expect(update.name).toBe('fine');
    });
  });

  describe('compareScenarios cannot mix in another company\'s scenario', () => {
    it.each(NON_ADMIN_ROLES)(
      'refuses a %s pairing their own scenario with a victim\'s',
      async (role) => {
        // First id is the caller's, second is the victim's — the exfiltration
        // shape this endpoint allowed.
        DilutionScenario.findByScenarioId = jest.fn(async (id) =>
          id === 'DS-OWN'
            ? { scenarioId: 'DS-OWN', companyId: ATTACKER_COMPANY }
            : victimScenario()
        );

        const req = makeReq(role, { body: { scenarioIds: ['DS-OWN', 'DS-VICTIM01'] } });
        const res = makeRes();

        await controller.compareScenarios(req, res);

        expect(res.status).toHaveBeenCalledWith(403);
        expect(DilutionCalculatorService.compareScenarios).not.toHaveBeenCalled();
      }
    );

    it('allows a comparison entirely within the caller\'s company', async () => {
      DilutionScenario.findByScenarioId = jest.fn(async (id) => ({
        scenarioId: id,
        companyId: ATTACKER_COMPANY
      }));

      const req = makeReq('manager', { body: { scenarioIds: ['DS-A', 'DS-B'] } });
      const res = makeRes();

      await controller.compareScenarios(req, res);

      expect(res.status).not.toHaveBeenCalledWith(403);
      expect(DilutionCalculatorService.compareScenarios).toHaveBeenCalledWith(['DS-A', 'DS-B']);
    });
  });

  describe('createScenario is pinned to the caller\'s company', () => {
    it('ignores a body companyId from a non-admin caller', async () => {
      const req = makeReq('manager', {
        body: { companyId: VICTIM_COMPANY, name: 'mine' }
      });
      await controller.createScenario(req, makeRes());

      expect(DilutionScenario.create).toHaveBeenCalledWith(
        expect.objectContaining({ companyId: ATTACKER_COMPANY })
      );
    });

    it('refuses a caller with no company scope rather than inventing one', async () => {
      const req = {
        params: {},
        query: {},
        body: { companyId: VICTIM_COMPANY, name: 'x' },
        user: { _id: 'u', userId: 'u', role: 'manager' }
      };
      const res = makeRes();
      await controller.createScenario(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(DilutionScenario.create).not.toHaveBeenCalled();
    });
  });
});
