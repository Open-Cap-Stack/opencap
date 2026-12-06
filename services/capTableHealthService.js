/**
 * Cap Table Health Scorecard Service
 * Issue #660: Standalone health scorecard for cap table quality
 *
 * Score dimensions (weighted):
 * - Document completeness   20%
 * - OCTA compliance         20%
 * - 409A currency           15%
 * - Stakeholder completeness 15%
 * - Structural cleanliness  15%
 * - SAFE/note status        15%
 *
 * Issue #1220: this service used to read no database at all — it scored
 * whatever arrays the CALLER passed in. Its only route is a plain
 * `GET /api/v1/cap-table/health-score`, and the dashboard calls it as a
 * bodyless GET, so `req.body` was empty for every real caller and all five
 * input arrays fell back to `[]`. Four of the six weighted dimensions score 0
 * on an empty array, so the first and most prominent widget on the dashboard
 * showed an alarming red "At risk" to every tenant permanently, regardless of
 * how complete their cap table was.
 *
 * `gatherCompanyData` below fetches the inputs server-side, scoped to the
 * company. `computeHealthScore` stays a pure calculator over the arrays it is
 * given, so the scoring logic remains directly unit-testable; the route now
 * composes the two. A score the server computes cannot be starved by a frontend
 * that forgets to send data, which also removes the whole "caller supplied a
 * payload" trust question — this number is presented to customers as fact about
 * their own company, so it must not be something a request body can set.
 */

const databaseAdapter = require('./databaseAdapter');

const DIMENSION_WEIGHTS = {
  documentCompleteness:    0.20,
  octaCompliance:          0.20,
  valuation409ACurrency:   0.15,
  stakeholderCompleteness: 0.15,
  structuralCleanliness:   0.15,
  safeNoteStatus:          0.15
};

// Required document types for a healthy cap table
const REQUIRED_DOCUMENT_TYPES = [
  'articles_of_incorporation',
  'bylaws',
  'stock_plan',
  'shareholder_agreement',
  'board_consents'
];

/**
 * Issue #1922: these lists are scored by PRESENCE, so a field name that no
 * model declares is indistinguishable from a genuinely blank value — and five
 * of the names here were never stored by any write path.
 *
 * `sharesOwned` / `shareClass` / `taxId` are absent from models/Stakeholder.js,
 * and `investor` / `amount` from models/SAFE.js (which stores `investorName`
 * and `investmentAmount`). So 2 of 6 OCTA fields, 1 of 5 profile fields and 2
 * of 5 SAFE fields could never be present, capping a FLAWLESS cap table at
 * 86/grade B — measured, with all five required documents, a current 409A, a
 * clean share class, a complete stakeholder and a fully-specified funded SAFE.
 * 100/A was unreachable for every tenant, permanently.
 *
 * Each entry is now a list of accepted spellings rather than one name, scored
 * as "present if ANY spelling carries a value". Aliases rather than a straight
 * rename because the legacy spellings are what the pre-existing fixtures and
 * any caller-supplied payload still use, and because `shares` vs
 * `totalGrantedShares` is a real either/or on live rows — a stakeholder whose
 * equity is recorded as a grant total should not score as missing its shares.
 *
 * `shareClass` and `taxId` are DROPPED rather than re-spelled, because neither
 * is a renaming: Stakeholder models no stakeholder-to-share-class relationship
 * at all (the same non-existent link as #1920's `grant.shareClassId`), and it
 * declares no tax id field in any spelling. Scoring a company down for a
 * relationship the schema cannot express is not a bug that a correct field name
 * fixes. Whether Stakeholder SHOULD carry a tax id — encrypted, as
 * `Company.ein` is — is a product question left open on #1922; adding it here
 * would silently re-cap every score the moment it was declared but unpopulated.
 *
 * Dropping two fields changes the denominators, so a company that was scoring
 * 77 on OCTA now scores 100 on the same data. That is the point: the previous
 * number was not a measurement of anything.
 */
const OCTA_STAKEHOLDER_FIELDS = [
  ['stakeholderId'],
  ['name'],
  ['email'],
  ['role'],
  ['shares', 'totalGrantedShares', 'sharesOwned']
];
const STAKEHOLDER_PROFILE_FIELDS = [
  ['name'],
  ['email'],
  ['role'],
  ['address']
];

/**
 * Issue #1922: present if ANY accepted spelling carries a usable value.
 *
 * The emptiness test is the one the three scorers already shared — undefined,
 * null and '' are absent, and everything else counts. Deliberately NOT
 * extended to reject 0 or an empty object: 0 is a legitimate share count, and
 * Stakeholder.address is a nested object whose partial completion is not
 * something this scorecard claims to measure.
 */
function anyFieldPresent(row, spellings) {
  return spellings.some((f) => {
    const v = row?.[f];
    return v !== undefined && v !== null && v !== '';
  });
}

/**
 * Issue #1411: map a document's `category` onto a REQUIRED_DOCUMENT_TYPES value.
 *
 * Documents reach this table from two writers with two different vocabularies:
 *
 *   documentController.createDocument   writes `type`  (snake_case)
 *   clerkyIntegrationController         writes `category` and NO `type`,
 *                                       title-cased ('Bylaws', 'Board Consent')
 *
 * `scoreDocumentCompleteness` read only `d.type`, so every Clerky-synced
 * document contributed `undefined`, was dropped by `.filter(Boolean)`, and
 * scored as missing. A company that had synced its bylaws, certificate of
 * incorporation and board consents through the integration was told its
 * document completeness was 0/100 with all five required documents absent —
 * the #1220 failure mode in a narrower form, and worse than a blank widget,
 * because a specific false claim invites a founder to re-upload documents they
 * already have.
 *
 * AN ALLOWLIST, DELIBERATELY. Scoring an unrelated category as a required
 * governance document would be a FALSE PASS, the more dangerous direction: it
 * tells a founder they are compliant when they are not. So only these exact
 * correspondences count, and 'IP Assignment', 'SAFE', 'Option Grant' and
 * '83b Election' map to nothing even though Clerky writes them.
 *
 * 'Certificate of Incorporation' maps to `articles_of_incorporation` because
 * they are the same instrument under two jurisdictions' names — Delaware
 * issues a certificate, others call it articles.
 */
const CATEGORY_TO_REQUIRED_TYPE = {
  'articles of incorporation': 'articles_of_incorporation',
  'certificate of incorporation': 'articles_of_incorporation',
  'bylaws': 'bylaws',
  'stock plan': 'stock_plan',
  'equity plan': 'stock_plan',
  'shareholder agreement': 'shareholder_agreement',
  'board consent': 'board_consents',
  'board consents': 'board_consents'
};

/**
 * Issue #1411: resolve which required type a document satisfies, reading
 * `type` first and `category` second.
 *
 * `type` wins when it is already a required value, so a row carrying both is
 * scored on the field the native writer set deliberately. Case and separator
 * drift are normalised ('Board Consent', 'board consent', 'board_consent' are
 * one thing) because these strings are hand-entered in places and a scoring
 * miss here is silent.
 */
function resolveRequiredDocumentType(doc) {
  if (!doc || typeof doc !== 'object') return null;

  const explicit = String(doc.type ?? '').trim();
  if (explicit && REQUIRED_DOCUMENT_TYPES.includes(explicit)) return explicit;

  const normalise = (v) => String(v ?? '')
    .trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');

  // A `type` that is not itself a required value may still be a category-style
  // spelling of one (a client that filled the wrong field), so both fields go
  // through the same mapping.
  for (const candidate of [doc.type, doc.category]) {
    const key = normalise(candidate);
    if (key && CATEGORY_TO_REQUIRED_TYPE[key]) return CATEGORY_TO_REQUIRED_TYPE[key];
  }

  return null;
}

/**
 * Score document completeness (presence of required document types).
 */
function scoreDocumentCompleteness(documents) {
  if (!Array.isArray(documents) || documents.length === 0) {
    return { score: 0, presentTypes: [], missingTypes: REQUIRED_DOCUMENT_TYPES };
  }

  // Issue #1411: resolved from `type` OR `category`, not `type` alone.
  const presentTypes = new Set(documents.map(resolveRequiredDocumentType).filter(Boolean));
  const missingTypes = REQUIRED_DOCUMENT_TYPES.filter(t => !presentTypes.has(t));
  const coverage = (REQUIRED_DOCUMENT_TYPES.length - missingTypes.length) / REQUIRED_DOCUMENT_TYPES.length;

  return {
    score: Math.round(coverage * 100),
    presentTypes: [...presentTypes],
    missingTypes
  };
}

/**
 * Score OCTA compliance based on stakeholder field completeness and share class integrity.
 */
function scoreOctaCompliance({ stakeholders = [], shareClasses = [] } = {}) {
  if (!stakeholders.length) return { score: 0, issues: ['No stakeholders found'] };

  let totalFieldScore = 0;
  for (const sh of stakeholders) {
    // Issue #1922: scored across accepted spellings — see anyFieldPresent.
    const present = OCTA_STAKEHOLDER_FIELDS.filter(sp => anyFieldPresent(sh, sp)).length;
    totalFieldScore += present / OCTA_STAKEHOLDER_FIELDS.length;
  }

  const avgCompleteness = totalFieldScore / stakeholders.length;
  const shareClassBonus = shareClasses.length > 0 ? 0.1 : 0;
  const rawScore = Math.min(1, avgCompleteness + shareClassBonus);

  return {
    score: Math.round(rawScore * 100),
    stakeholderCount: stakeholders.length,
    shareClassCount: shareClasses.length,
    issues: []
  };
}

/**
 * Score 409A valuation currency (freshness within 12 months).
 */
function score409ACurrency({ lastValuationDate }) {
  if (!lastValuationDate) {
    return { score: 0, monthsOld: null, reason: 'No 409A valuation on record' };
  }

  const ageMs = Date.now() - new Date(lastValuationDate).getTime();
  const ageMonths = ageMs / (1000 * 60 * 60 * 24 * 30.44);

  // Linear decay from 100 at 0 months to 0 at 18 months
  const decayedScore = Math.max(0, Math.min(100, 100 - (ageMonths / 18) * 100));

  return {
    score: Math.round(decayedScore),
    monthsOld: parseFloat(ageMonths.toFixed(1)),
    reason: ageMonths > 12 ? 'Valuation is stale (>12 months)' : 'Valuation is current'
  };
}

/**
 * Score stakeholder profile completeness.
 */
function scoreStakeholderCompleteness(stakeholders) {
  if (!Array.isArray(stakeholders) || stakeholders.length === 0) {
    return { score: 0, avgCompleteness: 0 };
  }

  let totalScore = 0;
  for (const sh of stakeholders) {
    // Issue #1922: scored across accepted spellings — see anyFieldPresent.
    const present = STAKEHOLDER_PROFILE_FIELDS.filter(sp => anyFieldPresent(sh, sp)).length;
    totalScore += present / STAKEHOLDER_PROFILE_FIELDS.length;
  }

  const avg = totalScore / stakeholders.length;
  return {
    score: Math.round(avg * 100),
    avgCompleteness: parseFloat(avg.toFixed(2))
  };
}

/**
 * Score structural cleanliness — detect over-issuance, missing authorizations, etc.
 */
function scoreStructuralCleanliness({ shareClasses = [], equityGrants = [] } = {}) {
  if (!shareClasses.length) return { score: 50, issues: ['No share classes defined'] };

  const issues = [];

  for (const sc of shareClasses) {
    // Issue #1220: coerced to numbers before comparing. ZeroDB returns these
    // as STRINGS for real rows — the live ainative-studio share classes come
    // back as issuedShares "500000" / authorizedShares "2000000" — and
    // `"500000" > "2000000"` is TRUE in JS, because string operands compare
    // lexicographically. So a perfectly clean cap table was reported as
    // over-issued and docked 25 points per class. This only became visible
    // once the service started reading its own rows instead of scoring a
    // caller-supplied payload that happened to carry real numbers.
    const authorized = Number(sc.authorizedShares) || 0;
    const issued = Number(sc.issuedShares) || 0;
    if (issued > authorized) {
      issues.push(`${sc.name}: issued (${issued}) exceeds authorized (${authorized})`);
    }
  }

  const deduction = issues.length * 25;
  const score = Math.max(0, 100 - deduction);

  return {
    score,
    issues,
    shareClassCount: shareClasses.length
  };
}

/**
 * Score SAFE/note status — completeness of SAFE fields.
 */
function scoreSafeNoteStatus(safes) {
  if (!Array.isArray(safes) || safes.length === 0) {
    // No SAFEs is not a problem
    return { score: 100, count: 0, issues: [] };
  }

  // Issue #1922: `investor` and `amount` are not SAFE fields. models/SAFE.js
  // stores `investorName`/`investorId` and `investmentAmount`, so both were
  // always absent — two of five, capping this dimension at 60 for every SAFE
  // ever written. Each entry is the accepted spellings; the first is the label
  // used when reporting the field as missing.
  const SAFE_REQUIRED = [
    ['investorName', 'investorId', 'investor'],
    ['investmentAmount', 'amount'],
    ['valuationCap'],
    ['discountRate'],
    ['status']
  ];
  const issues = [];
  let totalScore = 0;

  for (const safe of safes) {
    const present = SAFE_REQUIRED.filter(sp => anyFieldPresent(safe, sp)).length;
    const completeness = present / SAFE_REQUIRED.length;
    totalScore += completeness;
    if (completeness < 1) {
      const missing = SAFE_REQUIRED
        .filter(sp => !anyFieldPresent(safe, sp))
        .map(sp => sp[0]);
      // Issue #1922: this read `safe.investor`, so a SAFE whose investorName is
      // "Acme Ventures" was reported to the founder as `SAFE for unknown:
      // missing investor, amount` — naming a present investor as unknown and
      // telling them to fill in two fields that were already filled in. False
      // remediation advice is the #1411 failure mode: worse than a blank,
      // because a specific claim invites action on a non-problem.
      const label = safe.investorName || safe.investorId || safe.investor || 'unknown';
      issues.push(`SAFE for ${label}: missing ${missing.join(', ')}`);
    }
  }

  const avgCompleteness = totalScore / safes.length;
  return {
    score: Math.round(avgCompleteness * 100),
    count: safes.length,
    issues
  };
}

/**
 * Map numeric score to letter grade.
 */
function getGrade(score) {
  if (score >= 90) return 'A';
  if (score >= 80) return 'B';
  if (score >= 70) return 'C';
  if (score >= 60) return 'D';
  return 'F';
}

/**
 * Compute a full cap table health scorecard.
 *
 * @param {Object} data
 * @param {string} data.companyId
 * @param {Array}  [data.documents]
 * @param {Array}  [data.stakeholders]
 * @param {Array}  [data.shareClasses]
 * @param {Array}  [data.equityGrants]
 * @param {Array}  [data.safes]
 * @param {string} [data.lastValuationDate]
 * @returns {Object}
 */
function computeHealthScore(data = {}) {
  const {
    companyId,
    documents = [],
    stakeholders = [],
    shareClasses = [],
    equityGrants = [],
    safes = [],
    lastValuationDate = null
  } = data;

  const dimensions = {
    documentCompleteness:    scoreDocumentCompleteness(documents),
    octaCompliance:          scoreOctaCompliance({ stakeholders, shareClasses }),
    valuation409ACurrency:   score409ACurrency({ lastValuationDate }),
    stakeholderCompleteness: scoreStakeholderCompleteness(stakeholders),
    structuralCleanliness:   scoreStructuralCleanliness({ shareClasses, equityGrants }),
    safeNoteStatus:          scoreSafeNoteStatus(safes)
  };

  const overallScore = Math.round(
    Object.entries(DIMENSION_WEIGHTS).reduce((sum, [key, weight]) => {
      return sum + (dimensions[key].score * weight);
    }, 0)
  );

  return {
    companyId,
    overallScore,
    grade: getGrade(overallScore),
    dimensions,
    dimensionWeights: { ...DIMENSION_WEIGHTS },
    computedAt: new Date().toISOString()
  };
}

/**
 * Issue #1220: fetch the scoring inputs for a company, server-side.
 *
 * Every read is scoped by companyId. An unscoped read on these tables would
 * score another tenant's documents and stakeholders into this company's number,
 * which is why the per-read filter is asserted by test rather than left to
 * review.
 *
 * Each read is independently fault-tolerant. This feeds the first widget on the
 * dashboard, and one unreachable table should degrade that widget's accuracy,
 * not 500 the whole panel — the old handler's single try/catch turned any read
 * failure into a blank dashboard. A failed read yields `[]`, which scores as
 * "missing", which is the honest answer when we genuinely cannot tell.
 *
 * @param {string} companyId - already resolved and authorized by the caller
 * @returns {Promise<Object>} the five arrays plus lastValuationDate
 */
async function gatherCompanyData(companyId) {
  const safeFind = async (model, query) => {
    try {
      const rows = await databaseAdapter.find(model, query);
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      // Logged, not thrown: see the note above on partial degradation.
      console.error(`capTableHealthService: ${model} read failed for ${companyId}:`, error.message);
      return [];
    }
  };

  const scope = { companyId };

  /**
   * Issue #1411: the documents table carries tenancy under TWO field names —
   * documentController.createDocument writes `companyId`,
   * clerkyIntegrationController writes `ownerCompany`, and
   * models/Document.js declares only the latter. ZeroDB supports no OR, so one
   * equality filter cannot select both, and `{ companyId }` alone made every
   * Clerky-synced document invisible to this score.
   *
   * Both are queried and unioned, deduplicated by whichever id the adapter
   * returned (#1178: ZeroDB rows carry `row_id`, not `_id`). Each read keeps
   * safeFind's independent fault tolerance, so one unreachable spelling
   * degrades the number rather than throwing — the existing contract for this
   * widget.
   *
   * Written as two LITERAL filter objects rather than a loop over a key list:
   * a computed key is invisible to tests/security/undeclaredFilterKeyGuard's
   * static scan (#1242), so the loop form would evade the guard that tracks
   * this very defect instead of being recorded by it.
   *
   * This is a READER-side workaround, not the root fix. #1411 proposes
   * normalising the writers and backfilling the live table; that is a data
   * migration and is deliberately out of scope here.
   */
  const findDocumentsBothSpellings = async () => {
    const [byCompanyId, byOwnerCompany] = await Promise.all([
      safeFind('Document', { companyId }),
      safeFind('Document', { ownerCompany: companyId })
    ]);

    const seen = new Set();
    const merged = [];
    for (const doc of [...byCompanyId, ...byOwnerCompany]) {
      const id = doc?.row_id || doc?._id || doc?.id;
      const key = id ? String(id) : null;
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      merged.push(doc);
    }
    return merged;
  };

  const [documents, stakeholders, securities, equityGrants, valuations] = await Promise.all([
    findDocumentsBothSpellings(),
    safeFind('Stakeholder', scope),
    // models/ShareClass.js and models/SAFE.js BOTH createModel('securities'),
    // so share classes and SAFEs share one table and each read returns the
    // other's rows (the ShareClass half of #1023: databaseAdapter's
    // tableNameMap says 'share_classes', which is not where ShareClass
    // actually writes). One read, split below on the id field each type
    // carries, rather than two reads that would each need the same filtering.
    safeFind('ShareClass', scope),
    safeFind('EquityGrant', scope),
    safeFind('Valuation409A', scope)
  ]);

  // Issue #2233: split the shared `securities` table by the fields each row
  // type ACTUALLY carries, not by `shareClassId`.
  //
  // The old predicate was `row.shareClassId && !row.safeId`, but real
  // share-class rows carry no `shareClassId`. They are written by
  // `shareClassController.createShareClass`, which calls
  // `databaseAdapter.create('ShareClass', ...)` — a raw POST that injects no
  // `shareClassId` (only the unused `ShareClass.create` model method would mint
  // one). So the live rows served by the canonical `GET /share-classes`
  // endpoint look like
  //   { name, type, classType, companyId, authorizedShares, issuedShares,
  //     pricePerShare, votesPerShare, parValue, row_id }
  // with NO `shareClassId` and NO `safeId`, and the old predicate dropped every
  // one of them — reporting `shareClassCount: 0` and "No share classes defined"
  // for companies that plainly have share classes.
  //
  // The canonical endpoint gets the right answer precisely because it reads
  // `databaseAdapter.find('ShareClass', { companyId })` with NO
  // `shareClassId` post-filter; this split is realigned to that reality.
  //
  // FOUR models share this physical table (#1398), so a positive share-class
  // test must exclude all three siblings before trusting the positive signal:
  //   SAFE              -> safeId / safeType       (no authorizedShares)
  //   SAFEConversion    -> conversionId (+ safeId)
  //   EquityPlan        -> _type === 'equity_plan' (+ planId)
  // A genuine share class is none of those AND positively looks like one — it
  // carries a classType or an authorizedShares count. Keeping a positive
  // signal (rather than only "not a sibling") means a stray/blank row does not
  // get counted as a share class.
  const isSafeRow = (row) => Boolean(row.safeId || row.safeType);
  const isConversionRow = (row) => Boolean(row.conversionId);
  const isEquityPlanRow = (row) => row._type === 'equity_plan' || Boolean(row.planId);
  const looksLikeShareClass = (row) =>
    row.classType != null || row.authorizedShares != null;

  const shareClasses = securities.filter(
    (row) =>
      row &&
      !isSafeRow(row) &&
      !isConversionRow(row) &&
      !isEquityPlanRow(row) &&
      looksLikeShareClass(row)
  );
  // A SAFE is still identified by its own key. (SAFE-conversion rows also carry
  // safeId; counting them here is a pre-existing, separate concern — see #2233
  // PR notes — and is unchanged by this fix.)
  const safes = securities.filter((row) => row && row.safeId);

  /**
   * The freshest APPROVED 409A is what "currency" means here — a requested or
   * draft valuation is not something the company can rely on, and counting one
   * would report a stale cap table as current.
   *
   * Issue #2015: compared as TIMESTAMPS, not as strings. This was a bare
   * `.sort().pop()`, which stringifies and compares code-unit order — correct
   * only if every row shares one zero-padded format.
   *
   * They do not. `models/Valuation409A.js:141` declares
   * `effectiveDate: { type: 'date' }`, but `models/base/ZeroDBModel.js:151-157`
   * VALIDATES WITHOUT COERCING — it returns a boolean, so any string
   * `new Date()` can parse is stored verbatim. All three writers pass the client
   * value straight through (valuation409AController:403 and :694,
   * Valuation409A.submitDraft:547), and two formats are already produced in this
   * repo: `.toISOString()` at Valuation409A.js:480 and
   * `.toISOString().split('T')[0]` at valuation409AExportController.js:299,579.
   *
   * The failure was systematic rather than occasional: any alphabetic month name
   * sorts after every ISO date, because 'M' > '2' in code-unit order. So a
   * single "March 15, 2026" row won the `.pop()` over every correctly-formatted
   * date in the table, whatever its year.
   *
   * `score409ACurrency` below is format-tolerant (it parses with
   * `new Date(...).getTime()`), which is exactly what kept this quiet: it
   * faithfully scored whichever row the sort handed it and reported
   * `reason: 'Valuation is current'` about a stale one — 15% of the overall
   * score (DIMENSION_WEIGHTS.valuation409ACurrency) taken from the wrong row.
   *
   * Unparseable values are DROPPED rather than left to win the sort, for the
   * reason this file already argues at :425-428: an unknown is answered
   * honestly as "missing" rather than as a confident wrong figure. A row reading
   * 'tomorrow' previously outranked every ISO date and then produced NaN months.
   *
   * The RAW stored value is returned, not a timestamp or a normalised string, so
   * score409ACurrency's input contract is unchanged.
   *
   * This is a READER-side fix. Normalising the three write paths and backfilling
   * the table is the root fix and a data migration — deliberately out of scope
   * here, the same tradeoff this file documents for the
   * `companyId`/`ownerCompany` split at :447-469.
   */
  const lastValuationDate = valuations
    .filter((v) => v && v.status === 'approved' && v.effectiveDate)
    .map((v) => ({ raw: v.effectiveDate, at: new Date(v.effectiveDate).getTime() }))
    .filter((d) => Number.isFinite(d.at))
    .sort((a, b) => a.at - b.at)
    .pop()?.raw ?? null;

  return { documents, stakeholders, shareClasses, equityGrants, safes, lastValuationDate };
}

/**
 * Issue #1220: compute the scorecard for a company from its own stored data.
 *
 * This is what the route calls. `computeHealthScore` remains a pure calculator
 * so the scoring rules stay directly unit-testable without a data layer.
 *
 * @param {string} companyId - already resolved and authorized by the caller
 * @returns {Promise<Object>} scorecard
 */
async function computeHealthScoreForCompany(companyId) {
  const data = await gatherCompanyData(companyId);
  return computeHealthScore({ companyId, ...data });
}

module.exports = {
  scoreDocumentCompleteness,
  scoreOctaCompliance,
  score409ACurrency,
  scoreStakeholderCompleteness,
  scoreStructuralCleanliness,
  scoreSafeNoteStatus,
  computeHealthScore,
  gatherCompanyData,
  computeHealthScoreForCompany
};
