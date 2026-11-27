'use strict';

/**
 * Issue #1898 — `POST /api/v1/waterfall/compare` averaged exit valuations by
 * concatenating them.
 *
 * `controllers/waterfallAnalysisController.js:402`:
 *
 *   minExitValuation: Math.min(...comparison.map(c => c.exitValuation)),
 *   maxExitValuation: Math.max(...comparison.map(c => c.exitValuation)),
 *   avgExitValuation: comparison.reduce((sum, c) => sum + c.exitValuation, 0) / comparison.length
 *
 * The rows are read straight out of ZeroDB in the same handler, and
 * `models/WaterfallAnalysis.js:31` declares
 * `exitValuation: { type: 'number', required: true }` — so per #1220 it comes
 * back as a string for a real row, and per #1189 nothing enforces the
 * declaration. `WaterfallAnalysisService.compareScenarios` passed it through
 * verbatim.
 *
 * Measured pre-fix, three stored scenarios at $50M / $20M / $100M whose true
 * average is $56.67M:
 *
 *   minExitValuation   20000000               correct — Math.* coerces
 *   maxExitValuation  100000000               correct
 *   avgExitValuation   1.6666666733333334e+24 wrong by 2.9e16
 *
 * `avg` is the ONLY one of the three that is wrong, which is what made the
 * response look sane. Identical shape to #1859's `avgValuation` in
 * `dilutionCalculationService.generateComparisonReport`, one controller over.
 *
 * WHY THE INVARIANT IS THE LOAD-BEARING ASSERTION
 *
 * `min <= avg <= max` is true of any average, needs no magic expected number,
 * and is violated by fourteen orders of magnitude under concatenation. It also
 * keeps holding if someone later changes the scenario fixtures, which an
 * absolute expected value would not. Both are asserted — the invariant so the
 * bug is self-evident, the exact figure so the arithmetic is pinned.
 *
 * ANTI-VACUITY: every assertion here would also pass on numeric inputs, which
 * is how this survived. So the fixtures use the string shape ZeroDB really
 * returns, and the last block requires the string and number paths to agree.
 */

const WaterfallAnalysisService = require('../../services/waterfallAnalysisService');

/**
 * A stored WaterfallAnalysis row, shaped the way `databaseAdapter.find`
 * returns one. `shareClasses` is deliberately minimal and numeric — this file
 * is about `exitValuation`, and #1772 already coerced the share-count side of
 * this service (`tests/security/waterfallShareCountCoercion.test.js` guards
 * it), so varying both at once would not isolate anything.
 */
const scenario = (name, exitValuation) => ({
  scenarioName: name,
  exitValuation,
  exitType: 'ACQUISITION',
  shareClasses: [
    {
      shareClassId: 'common',
      shareClassName: 'Common',
      shares: 1000000,
      preferenceType: 'common',
      pricePerShare: 1,
    },
  ],
});

/** The controller's metric block, verbatim, so the test covers what ships. */
const metricsFrom = (comparison) => ({
  minExitValuation: Math.min(...comparison.map((c) => c.exitValuation)),
  maxExitValuation: Math.max(...comparison.map((c) => c.exitValuation)),
  avgExitValuation:
    comparison.reduce((sum, c) => sum + c.exitValuation, 0) / comparison.length,
});

describe('#1898 compareScenarios returns a numeric exitValuation', () => {
  it('coerces a stored string exit valuation', () => {
    const [c] = WaterfallAnalysisService.compareScenarios([
      scenario('Acquisition — base', '50000000'),
    ]);
    expect(c.exitValuation).toBe(50000000);
    expect(typeof c.exitValuation).toBe('number');
  });

  it('leaves an already-numeric exit valuation alone', () => {
    const [c] = WaterfallAnalysisService.compareScenarios([
      scenario('Acquisition — base', 50000000),
    ]);
    expect(c.exitValuation).toBe(50000000);
  });

  it('keeps an unusable exit valuation finite rather than NaN', () => {
    // #1189: absent is a real case. NaN would propagate through min, max AND
    // avg at once, which is worse than the concatenation it replaces.
    for (const bad of [undefined, null, '', 'not-a-number']) {
      const [c] = WaterfallAnalysisService.compareScenarios([
        scenario('bad', bad),
      ]);
      expect(Number.isFinite(c.exitValuation)).toBe(true);
    }
  });

  it('preserves the scenario name alongside the coerced figure', () => {
    // Guards against a coercion that accidentally reshapes the object — the
    // controller maps over this and the frontend reads scenarioName.
    const [c] = WaterfallAnalysisService.compareScenarios([
      scenario('Acquisition — aggressive', '100000000'),
    ]);
    expect(c.scenarioName).toBe('Acquisition — aggressive');
    expect(c.exitValuation).toBe(100000000);
  });

  it('falls back to Unnamed Scenario without disturbing the figure', () => {
    const [c] = WaterfallAnalysisService.compareScenarios([
      { ...scenario('x', '50000000'), scenarioName: undefined },
    ]);
    expect(c.scenarioName).toBe('Unnamed Scenario');
    expect(c.exitValuation).toBe(50000000);
  });
});

describe('#1898 the controller comparison metrics', () => {
  const stored = [
    scenario('Acquisition — mid', '50000000'),
    scenario('Acquisition — low', '20000000'),
    scenario('Acquisition — high', '100000000'),
  ];

  it('averages $50M/$20M/$100M to $56.67M, not 1.67e+24', () => {
    const m = metricsFrom(WaterfallAnalysisService.compareScenarios(stored));
    expect(m.avgExitValuation).toBeCloseTo(56666666.6667, 3);
  });

  it('satisfies min <= avg <= max', () => {
    /**
     * The load-bearing assertion. True of any average, needs no magic number,
     * and violated by fourteen orders of magnitude pre-fix — `1.67e+24` against
     * a max of `100000000`. It also survives a change to the fixtures above,
     * which an absolute expectation would not.
     */
    const m = metricsFrom(WaterfallAnalysisService.compareScenarios(stored));
    expect(m.minExitValuation).toBe(20000000);
    expect(m.maxExitValuation).toBe(100000000);
    expect(m.avgExitValuation).toBeGreaterThanOrEqual(m.minExitValuation);
    expect(m.avgExitValuation).toBeLessThanOrEqual(m.maxExitValuation);
  });

  it('holds the invariant for a two-scenario comparison, the minimum the route allows', () => {
    // The route 400s below 2 scenarios, so this is the smallest real request.
    const m = metricsFrom(WaterfallAnalysisService.compareScenarios([
      scenario('a', '20000000'),
      scenario('b', '100000000'),
    ]));
    expect(m.avgExitValuation).toBe(60000000);
    expect(m.avgExitValuation).toBeGreaterThanOrEqual(m.minExitValuation);
    expect(m.avgExitValuation).toBeLessThanOrEqual(m.maxExitValuation);
  });

  it('holds the invariant when every scenario has the same valuation', () => {
    // Degenerate case where min === avg === max; `<=` on both sides must not
    // become strict.
    const m = metricsFrom(WaterfallAnalysisService.compareScenarios([
      scenario('a', '50000000'),
      scenario('b', '50000000'),
    ]));
    expect(m.avgExitValuation).toBe(50000000);
    expect(m.minExitValuation).toBe(50000000);
    expect(m.maxExitValuation).toBe(50000000);
  });
});

describe('#1898 the controller coerces independently of the service', () => {
  /**
   * THIS BLOCK EXISTS BECAUSE I CAUGHT MY OWN TEST GAP, and the gap is worth
   * recording because it is the same false-clean shape this issue is about.
   *
   * The fix has two halves — the producer (`compareScenarios`) and the
   * consumer (this controller's metric block). I first wrote only the
   * service-level tests above, then mutation-tested by deleting the
   * controller's `numericField` call while leaving the service fixed.
   * Result:
   *
   *   #1811's ledger:            still 130, controller still unlisted
   *   my behavioural tests:      11/11 PASSED
   *
   * Neither noticed, because the service's coercion made the output correct
   * anyway. So the controller's own coercion was completely unverified — a
   * second caller, or a change to the service's return shape, would have
   * reintroduced the bug with every guard green. That is #1764's
   * "clean suite is not evidence this path is safe" one level down, in my own
   * test file.
   *
   * These cases drive the REAL exported handler with the service mocked to
   * return the string shape, so the controller is tested in isolation from the
   * producer that currently protects it.
   */
  const httpMocks = require('node-mocks-http');
  const controller = require('../../controllers/waterfallAnalysisController');
  const databaseAdapter = require('../../services/databaseAdapter');

  const rows = [
    { analysisId: 'WF-1', companyId: 'COMP-1898', scenarioName: 'mid', exitValuation: '50000000' },
    { analysisId: 'WF-2', companyId: 'COMP-1898', scenarioName: 'low', exitValuation: '20000000' },
    { analysisId: 'WF-3', companyId: 'COMP-1898', scenarioName: 'high', exitValuation: '100000000' },
  ];

  afterEach(() => jest.restoreAllMocks());

  const callCompare = async () => {
    jest.spyOn(databaseAdapter, 'find').mockResolvedValue(rows);
    // The service is mocked to echo the STRING back — i.e. to behave as it did
    // before this fix. That is the point: the controller must be correct even
    // if the producer is not.
    jest.spyOn(WaterfallAnalysisService, 'compareScenarios').mockImplementation(
      (scenarios) => scenarios.map((s) => ({
        scenarioName: s.scenarioName,
        exitValuation: s.exitValuation,
        shareClassResults: [],
        summary: {},
      }))
    );

    const req = httpMocks.createRequest({
      body: { scenarioIds: ['WF-1', 'WF-2', 'WF-3'] },
    });
    req.user = {
      _id: 'u1', userId: 'u1', role: 'founder', companyId: 'COMP-1898',
    };
    const res = httpMocks.createResponse();
    await controller.compareScenarios(req, res);
    return { res, body: JSON.parse(res._getData() || '{}') };
  };

  it('averages correctly even when the service hands back strings', async () => {
    const { res, body } = await callCompare();
    expect(res.statusCode).toBe(200);
    expect(body.metrics.avgExitValuation).toBeCloseTo(56666666.6667, 3);
  });

  it('holds min <= avg <= max at the controller boundary', async () => {
    const { body } = await callCompare();
    const m = body.metrics;
    expect(m.minExitValuation).toBe(20000000);
    expect(m.maxExitValuation).toBe(100000000);
    expect(m.avgExitValuation).toBeGreaterThanOrEqual(m.minExitValuation);
    expect(m.avgExitValuation).toBeLessThanOrEqual(m.maxExitValuation);
  });
});

describe('#1898 the string path and the number path agree', () => {
  /**
   * The backstop. Every assertion above would also pass on numeric inputs —
   * that is precisely how this reached production. Identical figures run
   * through both shapes must produce the same metrics, so neither path can
   * regress independently and a future "reject strings outright" change fails
   * here loudly rather than passing quietly.
   */
  it('produces identical comparison metrics either way', () => {
    const asStrings = metricsFrom(WaterfallAnalysisService.compareScenarios([
      scenario('a', '50000000'),
      scenario('b', '20000000'),
      scenario('c', '100000000'),
    ]));
    const asNumbers = metricsFrom(WaterfallAnalysisService.compareScenarios([
      scenario('a', 50000000),
      scenario('b', 20000000),
      scenario('c', 100000000),
    ]));
    expect(asStrings).toEqual(asNumbers);
  });

  it('agrees on the per-scenario exitValuation too', () => {
    const s = WaterfallAnalysisService.compareScenarios([scenario('a', '50000000')]);
    const n = WaterfallAnalysisService.compareScenarios([scenario('a', 50000000)]);
    expect(s[0].exitValuation).toBe(n[0].exitValuation);
  });
});
