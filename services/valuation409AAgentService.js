/**
 * 409A Valuation AI Agent Service
 *
 * Runs a multi-step AI-powered 409A valuation using the AINative chat completion API.
 * Steps: collect inputs → research comparables → DCF → OPM/PWERM → draft report → queue for accountant
 */

const axios = require('axios');
const { v4: uuidv4 } = require('uuid');
const Valuation409A = require('../models/Valuation409A');
const AccountantQueue = require('../models/AccountantQueue');
const emailService = require('./emailService');
const User = require('../models/User');
const ShareClass = require('../models/ShareClass');
const EquityGrant = require('../models/EquityGrant');

/**
 * Issue #2119: the fully-diluted share count, derived from real rows.
 *
 * THE BUG THIS REPLACES. Three sites divided or multiplied by
 *
 *     capTableSnapshot.totalFullyDilutedShares || 10000000
 *
 * and `capTableSnapshot` is a field `models/Valuation409A.js` does not declare
 * and nothing in the repo writes — read 3 times here, written never. So the
 * `|| 10000000` fired on EVERY real valuation. #1906's fourth defect class: a
 * field no schema declares, which `||` turns into a confident value.
 *
 * MEASURED, on a $42M weighted equity value (`finalFmvPerShare` is
 * `weightedEquityValue / totalFDShares`):
 *
 *     real FD shares    true FMV    reported    error
 *      2,000,000        $21.0000    $4.2000     0.20x   understated 5x
 *     10,000,000         $4.2000    $4.2000     1.00x   right by coincidence
 *     23,500,000         $1.7872    $4.2000     2.35x   overstated
 *     57,000,000         $0.7368    $4.2000     5.70x   overstated
 *
 * Wrong in BOTH directions, by up to 5.7x. And `opmEquityValue` is
 * `opmFmvPerShare * totalFDShares`, which feeds back into
 * `weightedEquityValue`, so the fabricated count entered the numerator too and
 * the error did not cancel.
 *
 * WHY THIS IS NOT AN ORDINARY WRONG NUMBER. `fairMarketValue` from a 409A is
 * the strike-price floor for employee option grants. Understated FMV means
 * options granted below fair market value, and IRC 409A penalties fall on the
 * EMPLOYEE (immediate income inclusion plus a 20% additional tax); overstated
 * means employees overpay to exercise. The agent then sets
 * `status: 'accountant_review'` and emails the figure to every accountant, so
 * the fabricated number was presented as a reviewed deliverable.
 *
 * THE SAME DERIVATION THE PDF ALREADY USES, deliberately — see
 * `services/valuation409APdfService.js:504`. That file computed the genuine
 * total from live rows while the service that PRODUCES the FMV did not, so the
 * document and the number it carries could disagree about the denominator.
 * Keeping one derivation means they cannot.
 *
 * `Number(...) || 0` per class rather than `+` on the raw value: ZeroDB returns
 * numerics as STRINGS (#1220) and `+` CONCATENATES, so summing raw
 * `issuedShares` would give '50000002000000' rather than 7000000 — a far larger
 * fabrication than the one being fixed.
 *
 * RETURNS 0, NEVER A GUESS, for an empty cap table. The decision to refuse
 * belongs to the caller; a helper that invented a number here would reintroduce
 * exactly this defect one layer down.
 */
function resolveFullyDilutedShares({ shareClasses = [], totalGrantedOptions = 0 } = {}) {
  const issued = (Array.isArray(shareClasses) ? shareClasses : []).reduce(
    (sum, sc) => sum + (Number(sc && sc.issuedShares) || 0),
    0
  );
  return issued + (Number(totalGrantedOptions) || 0);
}

/**
 * Issue #2119: read the company's capital structure, distinguishing a RETRIEVAL
 * FAILURE from a genuinely empty cap table.
 *
 * That distinction is #1026's, and it is load-bearing for the same reason the
 * PDF path states it: a read that never reached a table looks identical to
 * "this company has no share classes", and the most likely production shape of
 * that is real — `models/ShareClass` reads `securities` while the mounted write
 * API writes `share_classes`. Treating a failed read as an empty cap table
 * would hand back a zero denominator, which is how a guessed constant gets
 * reintroduced as a "sensible default".
 *
 * `queryFailed` is the marker `zerodbService` attaches when a read fell through
 * to the local fallback (#1082/#1409), and it is the only way to tell the two
 * apart — an empty array alone cannot.
 */
async function readCapitalStructure(companyId) {
  const errors = [];
  let shareClasses = [];
  let totalGrantedOptions = 0;

  const readFailed = (result) => Boolean(result && result.queryFailed);

  try {
    const found = await ShareClass.find({ companyId });
    if (readFailed(found)) {
      errors.push(`share classes: ${found.error || 'QUERY_FAILED'}`);
    } else {
      shareClasses = found || [];
    }
  } catch (err) {
    errors.push(`share classes: ${err.message}`);
  }

  try {
    const grants = await EquityGrant.find({ companyId });
    if (readFailed(grants)) {
      // Flagged as loudly as a missing share class: the grants total feeds the
      // fully-diluted figure, so a silent zero here UNDERSTATES dilution, which
      // OVERSTATES the FMV per share — the direction that creates 409A exposure
      // for the employee rather than merely overcharging them.
      errors.push(`equity grants: ${grants.error || 'QUERY_FAILED'}`);
    } else {
      totalGrantedOptions = (grants || []).reduce(
        (sum, g) => sum + (Number(g && g.numberOfShares) || 0),
        0
      );
    }
  } catch (err) {
    errors.push(`equity grants: ${err.message}`);
  }

  return { shareClasses, totalGrantedOptions, errors };
}

const AINATIVE_BASE = 'https://api.ainative.studio';
const AINATIVE_API_KEY = process.env.AINATIVE_API_KEY || process.env.ZERODB_API_KEY;

// Per-step model selection (issue #2246):
// - claude-sonnet-4.5: reasoning model for the quantitative financial steps (DCF,
//   OPM, comparables) AND the narrative steps (reconciliation, report draft).
//   Verified live on POST /v1/messages (200 with real content) on 2026-12-05.
// - minimax-image-01: image generation for the PDF cover page. The cover image is
//   OPTIONAL — generateCoverImage() below swallows every failure and returns null,
//   and the caller treats null as "no image", so a dead image model can never fail
//   the valuation.
//
// Why not the old deepseek-r1 / mistral-large? Both are dead on the AINative API:
//   deepseek-r1          → 500 "model_deprecated" (mapped to a now-404 upstream model)
//   mistral-large        → not available
//   qwen3-235b-cerebras  → not available
//   deepseek-v3          → chronic 429 (rate-limited, unreliable)
// So the entire previous primary + fallback chain was dead, and every 409A job
// failed at Step 1 "Researching comparables".
//
// How to re-check which models are actually callable (the AINative /v1/models
// catalog is stale — several listed models 404 on a real call): POST /v1/messages
// with a bogus model id; the error body returns the authoritative available-model
// list. Trust a live 200 from /v1/messages, never the catalog.
const MODELS = {
  quantitative: 'claude-sonnet-4.5',  // comparables research, DCF, OPM/PWERM
  narrative:    'claude-sonnet-4.5',  // reconciliation conclusion, full report draft
  image:        'minimax-image-01'    // cover page image (optional — see note above)
};

const SYSTEM_PROMPT = `You are a qualified 409A valuation analyst. You produce IRC Section 409A compliant fair market value analyses for private company common stock. Your analysis must be:
- Methodologically sound (OPM, PWERM, DCF, market comps)
- Defensible to the IRS
- Based strictly on the data provided — do not fabricate numbers
- Written in professional financial report language
Always return valid JSON when asked for structured output.`;

// Fallback chain: if the primary model is unavailable (overloaded 529/503/402/429,
// deprecated 500 model_deprecated, or not found 404), try the next one. All entries
// verified live on POST /v1/messages (200) on 2026-12-05. Since quantitative and
// narrative now share the same primary (claude-sonnet-4.5), they share one chain.
const FALLBACK_CHAIN = {
  [MODELS.quantitative]: ['claude-opus-4', 'kimi-k2', 'mistral-3-14b'],
  [MODELS.narrative]:    ['claude-opus-4', 'kimi-k2', 'mistral-3-14b'],
};

async function ainativeChat(messages, options = {}) {
  const primaryModel = options.model || MODELS.quantitative;
  const modelsToTry = [primaryModel, ...(FALLBACK_CHAIN[primaryModel] || [])];

  let lastErr;
  for (const model of modelsToTry) {
    try {
      if (model !== primaryModel) {
        console.log(`  [409A Agent] Falling back to ${model} (${primaryModel} unavailable)`);
      }
      const response = await axios.post(
        `${AINATIVE_BASE}/v1/messages`,
        {
          model,
          system: SYSTEM_PROMPT,
          messages,
          max_tokens: options.maxTokens || 4096,
          temperature: 0,
          ...options.extra
        },
        {
          headers: {
            'x-api-key': AINATIVE_API_KEY,
            'Content-Type': 'application/json'
          },
          timeout: 180000
        }
      );
      const content = response.data?.content;
      if (!content || !content[0]) throw new Error('Empty response from AINative API');
      return content[0].text;
    } catch (err) {
      const status = err.response?.status;
      // A model can be unavailable in two distinct ways, and BOTH must advance to
      // the next model in the chain (issue #2246):
      //   1. Transiently overloaded / rate-limited / payment-gated: 529, 503, 429, 402.
      //   2. Permanently gone for THIS model: 404 (model not found) or a
      //      500 "model_deprecated". Before #2246 these threw immediately, so a
      //      dead primary (deepseek-r1 → 500 model_deprecated) killed the whole job
      //      instead of falling through to a live model. Now a dead primary
      //      auto-recovers by trying the fallback chain, which keeps the feature
      //      alive the next time a hardcoded model rots off the API.
      const body = err.response?.data;
      const errMsg = String(
        body?.error?.message || body?.message || body?.error?.type ||
        body?.error || body?.detail || err.message || ''
      ).toLowerCase();
      const modelGone =
        status === 404 ||
        (status === 500 && (errMsg.includes('model_deprecated') ||
                            errMsg.includes('deprecated') ||
                            errMsg.includes('model not found') ||
                            errMsg.includes('not available')));
      if (status === 529 || status === 503 || status === 429 || status === 402 || modelGone) {
        lastErr = err;
        continue; // try next model in the fallback chain
      }
      throw err; // non-recoverable error
    }
  }
  throw lastErr;
}

async function generateCoverImage(company, industry) {
  // Try AINative image generation endpoints
  const prompt = `Professional financial report cover image for a 409A valuation. Abstract dark navy blue background with subtle geometric data visualization elements, gold accent lines, and elegant typography space. Corporate, sophisticated, trustworthy. No text in the image.`;
  const endpoints = [
    {
      url: `${AINATIVE_BASE}/v1/images/generations`,
      body: { model: MODELS.image, prompt, n: 1, size: '1024x576', response_format: 'b64_json' }
    },
    {
      url: `${AINATIVE_BASE}/api/v1/images/generations`,
      body: { model: MODELS.image, prompt, n: 1, size: '1024x576', response_format: 'b64_json' }
    },
  ];
  for (const { url, body } of endpoints) {
    try {
      const response = await axios.post(url, body, {
        headers: { 'x-api-key': AINATIVE_API_KEY, 'Content-Type': 'application/json' },
        timeout: 60000
      });
      const b64 = response.data?.data?.[0]?.b64_json;
      if (b64) return Buffer.from(b64, 'base64');
    } catch (err) {
      // try next endpoint
    }
  }
  console.warn('[409A Agent] Cover image generation unavailable (non-fatal) — using solid background');
  return null;
}

async function ainativeChatJSON(messages, options = {}) {
  const text = await ainativeChat(messages, options);
  // Strip markdown code fences, thinking blocks, and leading prose
  let clean = text
    .replace(/<thinking>[\s\S]*?<\/thinking>/g, '')  // remove chain-of-thought blocks
    .replace(/```json\n?/g, '')
    .replace(/```\n?/g, '')
    .trim();

  // Try full parse first
  try {
    return JSON.parse(clean);
  } catch { /* fall through */ }

  // Extract the outermost JSON object
  const objMatch = clean.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try { return JSON.parse(objMatch[0]); } catch { /* fall through */ }
  }

  // Last resort: find the last complete JSON object by trimming trailing garbage
  const lastBrace = clean.lastIndexOf('}');
  if (lastBrace > 0) {
    const firstBrace = clean.indexOf('{');
    if (firstBrace >= 0) {
      try { return JSON.parse(clean.slice(firstBrace, lastBrace + 1)); } catch { /* fall through */ }
    }
  }

  throw new Error('AI response was not valid JSON: ' + clean.slice(0, 300));
}

async function updateAIStatus(valuationId, status, extra = {}) {
  try {
    // find by either stored valuationId or row_id
    let val = await Valuation409A.findOne({ valuationId });
    if (!val) val = await Valuation409A.findOne({ row_id: valuationId });
    if (!val) return;
    const filterKey = val.valuationId ? { valuationId: val.valuationId } : { row_id: val.row_id };
    await Valuation409A.updateOne(filterKey, { $set: { aiStatus: status, ...extra } });
  } catch (e) {
    console.error('updateAIStatus error:', e.message);
  }
}

// ─── Step 1: Research Comparable Companies ────────────────────────────────────
async function researchComparables(inputs) {
  const { businessContext, financialInputs } = inputs;
  const messages = [
    {
      role: 'user',
      content: `Research comparable companies for a 409A valuation with these details:

Company Description: ${businessContext.description || 'Not provided'}
Industry: ${businessContext.industry || 'Not provided'}
Sub-Industry: ${businessContext.subIndustry || 'Not provided'}
Stage: ${businessContext.stage || 'Not provided'}
Business Model: ${businessContext.businessModel || 'Not provided'}
Annual Revenue: $${financialInputs.revenue?.toLocaleString() || 'Not provided'}
Revenue Growth Rate: ${financialInputs.revenueGrowthRate || 'Not provided'}%
Last Fundraising Round: ${businessContext.lastFundraisingRound || 'Not provided'}

Return a JSON object with this exact structure:
{
  "comparables": [
    {
      "companyName": "string",
      "ticker": "string or null",
      "isPublic": true/false,
      "industry": "string",
      "stage": "string",
      "rationale": "why this company is comparable (2-3 sentences)",
      "revenueMultiple": number,
      "ebitdaMultiple": number or null,
      "revenueGrowthRate": number or null,
      "selectionRationale": "one sentence explaining why this company is comparable to the subject"
    }
  ],
  "selectedMultiple": number,
  "multipleRationale": "explanation of the selected revenue multiple (2-3 sentences)"
}

Include 4-6 comparable companies. Use your knowledge of public/private company valuations in this space.`
    }
  ];
  return ainativeChatJSON(messages, { model: MODELS.quantitative });
}

// ─── Step 2: DCF Analysis ──────────────────────────────────────────────────────
async function runDCF(inputs) {
  const { financialInputs, businessContext } = inputs;
  const messages = [
    {
      role: 'user',
      content: `Perform a DCF (Discounted Cash Flow) analysis for a 409A valuation:

Financial Data:
- Annual Revenue: $${financialInputs.revenue?.toLocaleString() || 0}
- Revenue Growth Rate (next 5 years): ${financialInputs.revenueGrowthRate || 20}%
- Gross Margin: ${financialInputs.grossMargin || 60}%
- EBITDA: $${financialInputs.ebitda?.toLocaleString() || 'Not provided'}
- Burn Rate (monthly): $${financialInputs.burnRate?.toLocaleString() || 'Not provided'}
- Cash on Hand: $${financialInputs.cashOnHand?.toLocaleString() || 'Not provided'}
- Total Debt: $${financialInputs.totalDebt?.toLocaleString() || 0}
- Total Assets: $${financialInputs.totalAssets?.toLocaleString() || 'Not provided'}
- Company Stage: ${businessContext.stage || 'early'}

Use standard 409A DCF assumptions:
- WACC/Discount Rate: appropriate for stage (typically 25-40% for early stage)
- Terminal Growth Rate: 3%
- Projection Period: 5 years
- Apply DLOM (Discount for Lack of Marketability): 20-35% as appropriate

Return a JSON object:
{
  "projections": [
    { "year": 1, "revenue": number, "ebitda": number, "freeCashFlow": number }
  ],
  "discountRate": number,
  "terminalGrowthRate": number,
  "terminalValue": number,
  "presentValueCashFlows": number,
  "presentValueTerminal": number,
  "enterpriseValue": number,
  "dlom": number,
  "equityValue": number,
  "narrative": "2-3 paragraph explanation of the DCF analysis and key assumptions"
}`
    }
  ];
  return ainativeChatJSON(messages, { model: MODELS.quantitative });
}

// ─── Step 3: OPM / PWERM Analysis ─────────────────────────────────────────────
async function runOPMorPWERM(inputs, capTableSnapshot) {
  const { financialInputs, businessContext } = inputs;
  const stage = businessContext.stage || 'seed';
  const usePWERM = ['seed', 'series_a', 'pre_seed'].includes(stage.toLowerCase());
  const method = usePWERM ? 'PWERM' : 'OPM';

  // Issue #2119: no `|| 10000000`. `runValuationAgent` has already refused the
  // run if the count could not be derived from real rows, so by the time this
  // executes the value is genuine — and a fallback here would silently restore
  // the fabrication for any future caller that skipped that gate.
  const totalFDShares = capTableSnapshot.totalFullyDilutedShares;
  const lastRoundPremoney = financialInputs.lastFundraisingPreMoney || 0;

  const messages = [
    {
      role: 'user',
      content: `Perform a ${method} analysis for a 409A valuation:

Company Stage: ${stage}
Last Fundraising Pre-Money Valuation: $${lastRoundPremoney.toLocaleString()}
Last Fundraising Amount: $${financialInputs.lastFundraisingAmount?.toLocaleString() || 0}
Last Fundraising Round: ${businessContext.lastFundraisingRound || 'Not provided'}
Total Fully Diluted Shares: ${totalFDShares.toLocaleString()}
Total Debt: $${financialInputs.totalDebt?.toLocaleString() || 0}
Annual Revenue: $${financialInputs.revenue?.toLocaleString() || 0}

${method === 'PWERM' ? `For PWERM, model 3 scenarios: IPO (20% prob), M&A (45% prob), Dissolution (35% prob).` : `For OPM, use Black-Scholes with: volatility 60-80% (appropriate for private co), risk-free rate 4.5%, time to liquidity 3-5 years.`}

Apply DLOM of 20-30% as appropriate.

Return JSON:
{
  "method": "${method}",
  "scenarios": [...],
  "weightedEquityValue": number,
  "fmvPerShare": number,
  "dlom": number,
  "adjustedFmvPerShare": number,
  "narrative": "2-3 paragraph explanation of the ${method} methodology and results"
}`
    }
  ];
  return ainativeChatJSON(messages, { model: MODELS.quantitative, maxTokens: 2048 });
}

// ─── Step 4: Reconcile Methods & Compute Final FMV ────────────────────────────
async function reconcileMethods(dcfResult, opmResult, comparablesResult, inputs) {
  const { financialInputs, businessContext } = inputs;
  const stage = businessContext.stage || 'seed';
  const isEarlyStage = ['seed', 'pre_seed', 'series_a'].includes(stage.toLowerCase());

  // Weight allocation: early stage favors market comps + OPM over DCF
  const weights = isEarlyStage
    ? { dcf: 0.20, opm: 0.50, marketComps: 0.30 }
    : { dcf: 0.35, opm: 0.40, marketComps: 0.25 };

  const revenue = financialInputs.revenue || 0;
  const selectedMultiple = comparablesResult?.selectedMultiple || 3;
  const marketCompsValue = revenue * selectedMultiple;
  // Issue #2119: no `|| 10000000`. This is the site that actually sets the FMV
  // — `finalFmvPerShare = weightedEquityValue / totalFDShares` below — and the
  // one whose fallback produced the measured 5.7x error. `runValuationAgent`
  // guarantees a real count before any of this runs.
  const totalFDShares = inputs.capTableSnapshot?.totalFullyDilutedShares;

  // Get equity values from each method
  const dcfEquityValue = dcfResult?.equityValue || 0;
  const opmFmvPerShare = opmResult?.adjustedFmvPerShare || opmResult?.fmvPerShare || 0;
  const opmEquityValue = opmFmvPerShare * totalFDShares;

  const weightedEquityValue =
    (dcfEquityValue * weights.dcf) +
    (opmEquityValue * weights.opm) +
    (marketCompsValue * weights.marketComps);

  const finalFmvPerShare = totalFDShares > 0 ? weightedEquityValue / totalFDShares : 0;

  const messages = [
    {
      role: 'user',
      content: `Reconcile these 409A valuation method results and write a conclusion:

DCF Equity Value: $${dcfEquityValue.toLocaleString()} (weight: ${weights.dcf * 100}%)
OPM/PWERM Equity Value: $${opmEquityValue.toLocaleString()} (weight: ${weights.opm * 100}%)
Market Comps Equity Value: $${marketCompsValue.toLocaleString()} (weight: ${weights.marketComps * 100}%)
Weighted Average Equity Value: $${weightedEquityValue.toLocaleString()}
Fully Diluted Shares: ${totalFDShares.toLocaleString()}
Final FMV per Common Share: $${finalFmvPerShare.toFixed(4)}

Company Stage: ${stage}
Industry: ${businessContext.industry || 'Not specified'}

Write a conclusion paragraph (3-4 sentences) explaining the weighting rationale and final FMV conclusion.
Return JSON: { "conclusionNarrative": "string" }`
    }
  ];

  const conclusion = await ainativeChatJSON(messages, { model: MODELS.narrative, maxTokens: 512 });

  return {
    weights,
    dcfEquityValue,
    opmEquityValue,
    marketCompsValue,
    weightedEquityValue,
    finalFmvPerShare: parseFloat(finalFmvPerShare.toFixed(4)),
    conclusionNarrative: conclusion.conclusionNarrative
  };
}

// ─── Step 5: Draft Full Report ─────────────────────────────────────────────────
async function draftReport(inputs, comparablesResult, dcfResult, opmResult, reconciled) {
  const { businessContext, financialInputs } = inputs;
  const messages = [
    {
      role: 'user',
      content: `Write a complete 409A valuation report for the following company.

COMPANY OVERVIEW:
- Description: ${businessContext.description}
- Industry: ${businessContext.industry}
- Stage: ${businessContext.stage}
- Business Model: ${businessContext.businessModel || 'Not specified'}
- Key Risks: ${businessContext.keyRisks || 'Not specified'}
- Competitive Advantages: ${businessContext.competitiveAdvantages || 'Not specified'}

FINANCIAL SNAPSHOT:
- Revenue: $${financialInputs.revenue?.toLocaleString() || 0}
- Growth Rate: ${financialInputs.revenueGrowthRate || 'N/A'}%
- Gross Margin: ${financialInputs.grossMargin || 'N/A'}%
- Cash on Hand: $${financialInputs.cashOnHand?.toLocaleString() || 'N/A'}
- Employees: ${financialInputs.employeeCount || 'N/A'}

METHODOLOGY RESULTS:
- DCF Equity Value: $${reconciled.dcfEquityValue.toLocaleString()}
- OPM/PWERM Equity Value: $${reconciled.opmEquityValue.toLocaleString()}
- Market Comps Value: $${reconciled.marketCompsValue.toLocaleString()}
- Final FMV per Common Share: $${reconciled.finalFmvPerShare}
- Comparable Companies Selected: ${comparablesResult.comparables?.map(c => c.companyName).join(', ')}

Write the following sections. Return as JSON with these exact keys:
{
  "executiveSummary": "1-2 paragraphs: company overview, purpose of valuation, final FMV conclusion",
  "methodologyDescription": "2-3 paragraphs: explain the three methods used (DCF, OPM/PWERM, Market Comps), why they were selected, and how they were weighted",
  "comparableAnalysis": "2 paragraphs: analysis of the comparable companies selected, revenue multiples observed, and how they inform the valuation",
  "dcfAnalysis": "2 paragraphs: DCF assumptions (discount rate, growth projections, terminal value) and results",
  "opmAnalysis": "2 paragraphs: OPM or PWERM methodology, key inputs (volatility, time to liquidity, scenarios), and results",
  "dlomNarrative": "A 2-3 paragraph professional narrative explaining the DLOM (Discount for Lack of Marketability) applied in this valuation. Cover: (1) what DLOM is and why it applies to private company common stock under IRC §409A, (2) the specific DLOM percentage applied (reference the actual % from the financial inputs), (3) the justification method used (Restricted Stock Studies, QMDM, or Put Option method) and why it is appropriate given the company stage and characteristics.",
  "riskFactors": "1 paragraph: key risk factors that affect this valuation",
  "conclusionNarrative": "${reconciled.conclusionNarrative}"
}`
    }
  ];
  return ainativeChatJSON(messages, { model: MODELS.narrative, maxTokens: 4096 });
}

// ─── Main Agent Runner ─────────────────────────────────────────────────────────
async function runValuationAgent(valuationId) {
  console.log(`[409A Agent] Starting valuation job for ${valuationId}`);

  // Find the valuation record
  let valuation = await Valuation409A.findOne({ valuationId });
  if (!valuation) valuation = await Valuation409A.findOne({ row_id: valuationId });
  if (!valuation) throw new Error(`Valuation ${valuationId} not found`);

  const filterKey = valuation.valuationId
    ? { valuationId: valuation.valuationId }
    : { row_id: valuation.row_id };

  const financialInputs = valuation.financialInputs || {};
  const businessContext = valuation.businessContext || {};

  /**
   * Issue #2119: derive the fully-diluted share count from real rows, and
   * REFUSE if it cannot be determined.
   *
   * This read `valuation.capTableSnapshot?.totalFullyDilutedShares || 10000000`
   * under the comment "use stored or defaults" — but nothing has ever stored
   * it, so it was always the default. See `resolveFullyDilutedShares` above for
   * the measured error (up to 5.7x, both directions).
   *
   * REFUSING RATHER THAN DEFAULTING is the whole point, and a different
   * constant would not be a fix. A 409A that cannot determine the denominator
   * must not produce a per-share number at all: the output is an employee
   * option strike price, and a plausible-looking wrong one is worse than an
   * error, because it is acted on. Same judgement #1026 made for the PDF path,
   * whose own comment reads "a strike price rests on this section."
   *
   * REFUSED BEFORE ANY MODEL CALL, deliberately. Each step below costs an LLM
   * call and advances `aiStatus`, so refusing late would charge for a valuation
   * that cannot be priced and advertise progress toward a number that will
   * never exist.
   *
   * The two refusal cases are distinguished because they need different
   * operator responses — one is an outage to investigate (#1026's table split
   * being the likeliest), the other is a company that genuinely has to record
   * its capital structure first.
   */
  const capitalStructure = await readCapitalStructure(valuation.companyId);
  const totalFullyDilutedShares = resolveFullyDilutedShares(capitalStructure);

  if (capitalStructure.errors.length > 0) {
    const reason =
      'Capital structure could not be read, so no fully-diluted share count is '
      + 'available and a per-share fair market value cannot be computed. This is a '
      + 'data-retrieval failure, NOT a statement that the company has no equity. '
      + `Causes: ${capitalStructure.errors.join('; ')}. If a table is missing, see `
      + "#1026: models/ShareClass reads 'securities' while the mounted write API "
      + "writes 'share_classes'.";
    console.error(`[409A Agent #2119] ${valuationId}: ${reason}`);
    await Valuation409A.updateOne(filterKey, {
      $set: {
        aiStatus: 'failed',
        aiErrorMessage: reason,
        updatedAt: new Date().toISOString()
      }
    });
    throw new Error(reason);
  }

  if (!(totalFullyDilutedShares > 0)) {
    // A successful read that found nothing. Legitimate for a newly created
    // company — and still not a cap table you can price per-share against.
    // Dividing by 0 is no improvement on dividing by a guess.
    const reason =
      'No recorded share classes or equity grants for this company, so the '
      + 'fully-diluted share count is zero and a per-share fair market value cannot '
      + 'be computed. Record the capital structure before running the AI valuation.';
    console.error(`[409A Agent #2119] ${valuationId}: ${reason}`);
    await Valuation409A.updateOne(filterKey, {
      $set: {
        aiStatus: 'failed',
        aiErrorMessage: reason,
        updatedAt: new Date().toISOString()
      }
    });
    throw new Error(reason);
  }

  const capTableSnapshot = { totalFullyDilutedShares };

  const inputs = { financialInputs, businessContext, capTableSnapshot };

  try {
    // Step 1: Research comparables
    await updateAIStatus(valuationId, 'researching', { aiStartedAt: new Date().toISOString() });
    console.log(`[409A Agent] Step 1: Researching comparables`);
    const comparablesResult = await researchComparables(inputs);

    // Step 2: DCF
    await updateAIStatus(valuationId, 'computing');
    console.log(`[409A Agent] Step 2: DCF analysis`);
    const dcfResult = await runDCF(inputs);

    // Step 3: OPM/PWERM
    console.log(`[409A Agent] Step 3: OPM/PWERM analysis`);
    const opmResult = await runOPMorPWERM(inputs, capTableSnapshot);

    // Step 4: Reconcile
    console.log(`[409A Agent] Step 4: Reconciling methods`);
    inputs.capTableSnapshot = capTableSnapshot;
    const reconciled = await reconcileMethods(dcfResult, opmResult, comparablesResult, inputs);

    // Step 5a: Generate cover image (non-blocking)
    console.log(`[409A Agent] Step 5a: Generating cover image`);
    const coverImageBuffer = await generateCoverImage(businessContext.companyName || valuation.companyId, businessContext.industry || 'Technology');

    // Step 5b: Draft report
    console.log(`[409A Agent] Step 5b: Drafting report`);
    const reportSections = await draftReport(inputs, comparablesResult, dcfResult, opmResult, reconciled);

    // Save all results back to the valuation record
    const now = new Date().toISOString();
    const updates = {
      aiStatus: 'draft_ready',
      aiCompletedAt: now,
      fairMarketValue: reconciled.finalFmvPerShare,
      aiSelectedComparables: comparablesResult.comparables || [],
      aiReport: {
        ...reportSections,
        generatedAt: now,
        coverImageBuffer: coverImageBuffer ? coverImageBuffer.toString('base64') : null
      },
      aiReconciliation: reconciled,
      aiDCFResult: dcfResult,
      aiOPMResult: opmResult,
      status: 'accountant_review',
      updatedAt: now
    };

    await Valuation409A.updateOne(filterKey, { $set: updates });

    // Create accountant queue entry
    const queueId = `queue_${uuidv4()}`;
    await AccountantQueue.create({
      queueId,
      valuationId: valuation.valuationId || valuationId,
      companyId: valuation.companyId,
      status: 'unassigned',
      priority: 'normal',
      queuedAt: now,
      createdBy: 'ai_agent'
    });

    // Notify all accountants by email (best-effort)
    try {
      const accountants = await User.find({ role: 'accountant' });
      const accountantEmails = accountants.map(a => a.email).filter(Boolean);
      if (accountantEmails.length > 0) {
        await emailService.sendAccountantQueueNotification({
          accountantEmails,
          companyId: valuation.companyId,
          valuationId: valuation.valuationId || valuationId,
          fmv: reconciled.finalFmvPerShare,
        });
      }
    } catch (emailErr) {
      console.warn('[409A Agent] Accountant email failed:', emailErr.message);
    }

    console.log(`[409A Agent] Completed. FMV: $${reconciled.finalFmvPerShare} | Queued for accountant review`);
    return { success: true, fmvPerShare: reconciled.finalFmvPerShare, queueId };

  } catch (error) {
    console.error(`[409A Agent] Failed:`, error.message);
    await Valuation409A.updateOne(filterKey, {
      $set: {
        aiStatus: 'failed',
        aiErrorMessage: error.message,
        updatedAt: new Date().toISOString()
      }
    });
    throw error;
  }
}

module.exports = {
  runValuationAgent,
  generateCoverImage,
  MODELS,
  // Issue #2246: exported so the model config and the fallback loop can be
  // asserted directly — the live model constants, and that the loop advances to
  // the next model on a simulated 500 model_deprecated / 404 (axios mocked).
  FALLBACK_CHAIN,
  ainativeChat,
  // Issue #2119: exported so the derivation can be asserted directly. It is the
  // denominator of an employee option strike price, so it is worth testing on
  // its own rather than only through a path that needs the whole agent mocked.
  resolveFullyDilutedShares,
  readCapitalStructure
};
