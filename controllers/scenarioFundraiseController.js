/**
 * Scenario Fundraise Controller
 * Issue #661: Unified scenario modeling endpoint
 *
 * POST /api/v1/scenarios/fundraise
 * Wraps existing dilution services into one unified endpoint.
 *
 * Accepts:
 *   preMoney, raiseAmount, instrument ('priced'|'safe'|'note'),
 *   optionPoolExpansionPct, stackOnScenarioId (optional),
 *   stakeholders, existingShares, valuationCap, discountRate
 *
 * Returns:
 *   scenarioId, inputs summary, ownershipTable (per-stakeholder pre/post)
 */

const { v4: uuidv4 } = require('uuid');
const DilutionCalculatorService = require('../services/dilutionCalculationService');
const { resolveTargetCompanyId } = require('../middleware/companyScope');
const SAFEDilutionService = require('../services/safeDilutionService');
const { numericField } = require('../utils/numericField');

const VALID_INSTRUMENTS = ['priced', 'safe', 'note'];

/**
 * POST /api/v1/scenarios/fundraise
 */
exports.fundraise = async (req, res) => {
  try {
    const {
      preMoney,
      raiseAmount,
      instrument,
      optionPoolExpansionPct,
      stackOnScenarioId,
      stakeholders = [],
      existingShares,
      valuationCap,
      discountRate,
      companyId
    } = req.body;

    // Validate required fields
    if (!preMoney && preMoney !== 0) {
      return res.status(400).json({ error: 'preMoney is required' });
    }
    if (!raiseAmount && raiseAmount !== 0) {
      return res.status(400).json({ error: 'raiseAmount is required' });
    }
    if (!instrument || !VALID_INSTRUMENTS.includes(instrument)) {
      return res.status(400).json({
        error: `instrument must be one of: ${VALID_INSTRUMENTS.join(', ')}`
      });
    }

    // Issue #1859: this is the third entry point into
    // DilutionCalculatorService.calculateFundingRound, and the only one whose
    // share base is SUMMED rather than supplied — `sum + (sh.sharesOwned || 0)`
    // concatenated every stakeholder's holding into one long string, so the
    // `|| 1000000` fallback never fired and the whole model ran against a
    // nonsense share base. `|| 0` guards absence, not type.
    const effectiveExistingShares = numericField(existingShares, 0)
      || stakeholders.reduce((sum, sh) => sum + numericField(sh.sharesOwned, 0), 0)
      || 1000000;
    const sharePrice = preMoney / effectiveExistingShares;

    let calculationResult;

    if (instrument === 'priced') {
      calculationResult = await DilutionCalculatorService.calculateFundingRound({
        // Issue #1126: the body value won, so dilution could be computed
        // against another company's cap table.
        companyId: resolveTargetCompanyId(req),
        preMoney,
        newInvestment: raiseAmount,
        existingShares: effectiveExistingShares,
        sharePrice,
        stakeholders,
        optionPoolExpansion: Boolean(optionPoolExpansionPct),
        optionPoolTargetPercentage: optionPoolExpansionPct || 0
      });
    } else if (instrument === 'safe' || instrument === 'note') {
      calculationResult = await SAFEDilutionService.calculateSAFEDilution({
        safeAmount: raiseAmount,
        valuationCap: valuationCap || preMoney,
        discountRate: discountRate || 0,
        // Issue #2032: this was `currentSharePrice: sharePrice`, and
        // `calculateSAFEDilution` destructures `pricePerShare`
        // (safeDilutionService.js:69). `currentSharePrice` appears NOWHERE in
        // that service — grepped, zero occurrences — so the price was
        // `undefined` on every call through this endpoint, and the arithmetic
        // collapsed rather than erroring:
        //
        //   discountedPrice = undefined * (1 - 20/100)    -> NaN
        //   conversionPrice = Math.min(capPrice, NaN)     -> NaN
        //   safeShares      = NaN > 0 ? ... : 0           -> 0
        //
        // `Math.min` propagates NaN regardless of the other operand, and the
        // `> 0` guard then reads as "no conversion" rather than as a bad
        // input. Reproduced against the real service — a $2M SAFE on a $10M
        // cap over 10M shares at $2.00/share:
        //
        //   currentSharePrice:  safeShares 0        dilution 0%       method 'discount'
        //   pricePerShare:      safeShares 2000000  dilution 16.67%   method 'valuation_cap'
        //
        // So every SAFE and note scenario reported ZERO dilution and ZERO
        // SAFE-holder ownership however large the raise, and misreported the
        // conversion method as `discount` when the cap should have won.
        // `calculationResult` goes straight into the 200 response's
        // `calculationDetails`, so the wrong answer is what the founder sees.
        //
        // Note the error direction: zero dilution systematically favours the
        // company over the SAFE holder, the same direction #1786 and #1779
        // found in this service's other two defects.
        pricePerShare: sharePrice,
        existingShares: effectiveExistingShares,
        stakeholders
      });
    }

    // Build per-stakeholder ownership table
    const resultStakeholders = calculationResult?.stakeholders || stakeholders;
    const ownershipTable = resultStakeholders.map(sh => ({
      stakeholderId: sh.stakeholderId || sh.id,
      name: sh.name,
      sharesOwned: sh.sharesOwned || 0,
      preOwnershipPct: typeof sh.preOwnership === 'number' ? sh.preOwnership : null,
      postOwnershipPct: typeof sh.postOwnership === 'number' ? sh.postOwnership : null
    }));

    const scenarioId = `sc_${uuidv4()}`;

    res.status(200).json({
      scenarioId,
      inputs: {
        preMoney,
        raiseAmount,
        instrument,
        optionPoolExpansionPct: optionPoolExpansionPct || 0,
        stackOnScenarioId: stackOnScenarioId || null
      },
      ownershipTable,
      calculationDetails: calculationResult,
      createdAt: new Date().toISOString()
    });
  } catch (error) {
    console.error('Scenario fundraise calculation failed:', error);
    res.status(500).json({ error: error.message });
  }
};
