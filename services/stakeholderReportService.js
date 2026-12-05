/**
 * StakeholderReportService
 * Issue #198: Enhance Stakeholder Report Generation
 *
 * Service for stakeholder report generation including:
 * - Holdings reports
 * - Transaction history reports
 * - Valuation reports
 * - Tax documents
 * - Automated delivery scheduling
 */

const StakeholderReport = require('../models/StakeholderReport');
const Stakeholder = require('../models/Stakeholder');
const EquityGrant = require('../models/EquityGrant');
// Issue #1910: activity rows are read through the adapter, not through
// `models/Activity`, because the model binds to `audit_logs` while the adapter
// maps the 'Activity' model name to `activities` — and every writer in the repo
// goes through the adapter. The model is no longer imported here so a future
// edit cannot reintroduce the mismatched read by reaching for a name already in
// scope. See the note in `aggregateTransactionData`.
const databaseAdapter = require('./databaseAdapter');
const Valuation409A = require('../models/Valuation409A');
const zerodbService = require('./zerodbService');
const { isValidEmailFormat } = require('../utils/emailFormat');
// Issue #1873: every share count and price below is read from a ZeroDB row.
// Fields declared `type: 'number'` come back as STRINGS (#1784), so a sum over
// them concatenates. The shared coercion is used rather than a local `Number()`
// — #1784/#1799 made this one rule after six separate local copies drifted.
const { numericField } = require('../utils/numericField');
const VestingCalculatorService = require('./vestingCalculatorService');

/**
 * Issue #1873: the FOURTH defect class this repo has swept for, and the one no
 * existing detector can see.
 *
 *   #1661/#1706  right field, wrong SPELLING for ZeroDB (`_id` vs `row_id`)
 *   #1784/#1811  right field, wrong TYPE (string concatenation)
 *   #1033        right field, missing PREDICATE (undefined companyId)
 *   this         a field name the schema NEVER DECLARES AT ALL
 *
 * All four stakeholder reports read keys absent from the models they read from.
 * There is no type confusion and no id confusion: the reader asks for a key
 * that is not on the row, gets `undefined`, and `|| 0` turns it into a
 * confident zero. Verified against each model's declared schema keys:
 *
 *   EquityGrant     shares, shareClass, vestedShares, unvestedShares,
 *                   exercisableOptions, exercisePrice   -> NONE declared
 *                   real names: numberOfShares, strikePrice, exercisedShares
 *   Valuation409A   pricePerShare, totalValuation, type, valuationDate
 *                                                       -> NONE declared
 *                   real names: fairMarketValue, effectiveDate, valuationMethod
 *   Activity        date, type, description, shares, pricePerShare
 *                                                       -> NONE declared
 *                   real names: activityType, timestamp, changesMade
 *
 * Reproduced before fixing: two grants of 50,000 and 25,000 declared-name
 * shares rendered as `shares: 0` with `totalShares: 0`, beside a CORRECT
 * `grantDate` and `vestingSchedule` — which is what let this survive review. A
 * 409A of $2.50 produced `currentEquityValue: 0`, zeroed from both operands
 * independently, against a true $187,500.
 *
 * WHY THE NAMES AND THE COERCION HAD TO SHIP TOGETHER. `numberOfShares` and
 * `strikePrice` are declared `type: 'number'`, so ZeroDB returns them as
 * strings. Correcting only the names would have turned
 * `reduce((sum, h) => sum + h.shares, 0)` from a confident 0 into a confident
 * "075000" — a plausible-looking large number, strictly worse than a zero
 * because nobody can spot it. A tax report is one of the four.
 *
 * A column that is STRUCTURALLY always zero is worse than an absent one,
 * because it is believed. So each previously-fake field is either derived from
 * real data (and says so) or removed — never left as `|| 0`.
 */

/**
 * Issue #1873: vested/unvested for a grant, derived from its vesting schedule.
 *
 * `vestedShares` and `unvestedShares` are not stored on an EquityGrant at all,
 * so the old reads could only ever yield 0. They are derived here through the
 * existing VestingCalculatorService rather than a second implementation of
 * cliff-and-frequency arithmetic.
 *
 * TWO ADAPTATIONS ARE REQUIRED, both established by probe rather than assumed:
 *
 * 1. `totalShares`. The calculator destructures `schedule.totalShares`; a
 *    grant's count lives in `numberOfShares` on the GRANT, not in the nested
 *    schedule. Passing a grant's `vestingSchedule` through unchanged returns
 *    `vestedShares: null` — a third silent-wrong-value shape, neither a zero
 *    nor a throw.
 *
 * 2. The cliff spelling. `models/EquityGrant.js:68` declares **`cliffMonths`**;
 *    `calculateVestedShares` destructures **`cliffPeriodMonths`**, defaulting
 *    to 12. The two silently agree whenever the cliff IS 12 months, which is
 *    why this is not already a known bug — but they diverge otherwise.
 *    Measured, on a 6-month-cliff grant 7 months in:
 *
 *      cliffMonths: 6        -> vestedShares 0      (cliff reported unreached)
 *      cliffPeriodMonths: 6  -> vestedShares 7291
 *
 *    A real 7,291-share vested position reported as 0. Both spellings are
 *    normalised here so this reader is correct either way. The underlying
 *    mismatch affects every other caller of the calculator and is filed
 *    separately — it is not something to fix from inside a reporting service.
 *
 * Returns nulls, not zeros, when vesting genuinely cannot be computed (no
 * schedule, no start date). An unknown vested count must not be reported as
 * "nothing has vested" — that is this issue's own bug in miniature.
 *
 * @param {Object} grant - an EquityGrant row, fields under their declared names
 * @returns {{vestedShares: number|null, unvestedShares: number|null}}
 */
const deriveVesting = (grant) => {
  const totalShares = numericField(grant?.numberOfShares);
  const schedule = grant?.vestingSchedule;

  if (!schedule || typeof schedule !== 'object' || !schedule.vestingStartDate) {
    return { vestedShares: null, unvestedShares: null };
  }

  try {
    const result = VestingCalculatorService.calculateVestedShares({
      ...schedule,
      totalShares,
      // Honour either spelling; see (2) above.
      cliffPeriodMonths: schedule.cliffPeriodMonths !== undefined
        ? schedule.cliffPeriodMonths
        : schedule.cliffMonths,
    });

    // Explicit `null` fallback, not the default 0: `numericField`'s docblock
    // records that an implicit default turned a SAFE with no cap into a $0 cap
    // (#1779). "Could not compute" must stay distinguishable from "zero".
    const vested = numericField(result?.vestedShares, null);
    if (vested === null) return { vestedShares: null, unvestedShares: null };

    return {
      vestedShares: vested,
      // Derived from the authoritative total rather than read back, so vested
      // and unvested always sum to numberOfShares.
      unvestedShares: Math.max(0, totalShares - vested),
    };
  } catch (err) {
    // A schedule the calculator cannot interpret is UNKNOWN vesting, not zero.
    console.warn(`[#1873] Could not derive vesting for grant ${grant?.grantId}: ${err.message}`);
    return { vestedShares: null, unvestedShares: null };
  }
};

let tablesEnsured = false;

/**
 * Ensure required ZeroDB tables exist (equity_grants, stakeholder_reports)
 * Creates them if they don't exist. Only runs once per process lifetime.
 */
const ensureTables = async () => {
  if (tablesEnsured) return;

  const tables = [
    { name: 'equity_grants', schema: { fields: {} } },
    { name: 'stakeholder_reports', schema: { fields: {} } }
  ];

  let allSucceeded = true;
  for (const table of tables) {
    try {
      await zerodbService.createTable(table.name, table.schema);
    } catch (err) {
      const isAlreadyExists = err.response?.status === 409 ||
        err.message?.includes('already exists');
      if (!isAlreadyExists) {
        console.error(`Warning: could not ensure table ${table.name}: ${err.message}`);
        allSucceeded = false;
      }
    }
  }

  tablesEnsured = allSucceeded;
};

/**
 * Generate a unique report ID
 * @returns {string} Report ID in format SR-XXXXXXXX
 */
const generateReportId = () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let id = 'SR-';
  for (let i = 0; i < 8; i++) {
    id += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return id;
};

/**
 * Validate cron expression format
 * @param {string} expression - Cron expression to validate
 * @returns {boolean} True if valid
 */
const validateCronExpression = (expression) => {
  if (!expression || typeof expression !== 'string') return false;

  // Basic cron format: minute hour day month weekday
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  // Simple validation - each part should be a valid cron field
  const patterns = [
    /^(\*|[0-5]?\d)$/,           // minute (0-59)
    /^(\*|[01]?\d|2[0-3])$/,     // hour (0-23)
    /^(\*|[1-9]|[12]\d|3[01])$/, // day (1-31)
    /^(\*|[1-9]|1[0-2])$/,       // month (1-12)
    /^(\*|[0-6])$/               // weekday (0-6)
  ];

  for (let i = 0; i < 5; i++) {
    if (!patterns[i].test(parts[i])) return false;
  }

  return true;
};

/**
 * Validate email format
 * @param {string} email - Email to validate
 * @returns {boolean} True if valid
 */
const validateEmail = (email) => {
  // Issue #1440: delegates to the one shared validator, which does its own
  // type guard. The copy that used to live here accepted `user..name@` and a
  // 1-character TLD.
  return isValidEmailFormat(email);
};

/**
 * Aggregate holdings data for a stakeholder
 * @param {string} stakeholderId - Stakeholder ID
 * @param {string} companyId - Company ID
 * @returns {Promise<Object>} Aggregated holdings data
 */
const aggregateHoldingsData = async (stakeholderId, companyId) => {
  let equities = [];
  try {
    equities = await EquityGrant.find({ employeeId: stakeholderId, companyId });
    if (equities.length === 0) {
      equities = await EquityGrant.find({ stakeholderId, companyId });
    }
  } catch (err) {
    console.warn(`Could not fetch equity grants for ${stakeholderId}: ${err.message}`);
    equities = [];
  }

  // Issue #1873: read the names EquityGrant actually declares, and coerce —
  // see the module docblock for why neither half works alone.
  const holdings = equities.map((equity) => {
    const shares = numericField(equity.numberOfShares);
    const exercisedShares = numericField(equity.exercisedShares);
    const { vestedShares, unvestedShares } = deriveVesting(equity);

    return {
      // `shareClass` is NOT a field on EquityGrant, and there is no counterpart
      // to derive it from on the grant itself — a grant references an
      // `equityPlanId`, not a share class. The old `|| 'Common'` therefore
      // asserted a share class for every grant on no evidence, which for a
      // company with multiple classes is a wrong answer rather than a missing
      // one (#1533 is the live example of exactly that cost). `grantType` is
      // declared and is the real, available classification.
      grantType: equity.grantType || null,
      shares,
      vestingSchedule: equity.vestingSchedule || null,
      // null, not 0, when vesting is genuinely unknown — see deriveVesting.
      vestedShares,
      unvestedShares,
      // `exercisableOptions` was never a field either. What IS knowable is how
      // many shares have already been exercised, and how many vested shares
      // remain exercisable. Both are derived from declared data.
      exercisedShares,
      exercisableOptions: vestedShares === null
        ? null
        : Math.max(0, vestedShares - exercisedShares),
      grantDate: equity.grantDate || null,
      // Declared as `strikePrice`; `exercisePrice` was never on the model. The
      // key is renamed in the output too, so the report cannot be read as
      // carrying a different concept than the one stored.
      strikePrice: numericField(equity.strikePrice)
    };
  });

  const totalShares = holdings.reduce((sum, h) => sum + h.shares, 0);

  // A grant whose vesting could not be computed must not contribute 0 to a
  // vested total that is then presented as authoritative — it would understate
  // the real position, which is this issue's bug in a new place. Count the
  // computable ones and report how many were not.
  const vestedKnown = holdings.filter((h) => h.vestedShares !== null);
  const totalVested = vestedKnown.reduce((sum, h) => sum + h.vestedShares, 0);
  const vestingUnknownCount = holdings.length - vestedKnown.length;

  return {
    holdings,
    summary: {
      totalShares,
      totalVested,
      // Derived from the same total the holdings rows sum to, and only over
      // grants whose vesting is known, so it cannot disagree with them.
      totalUnvested: vestedKnown.reduce((sum, h) => sum + h.unvestedShares, 0),
      // Surfaced rather than hidden: a consumer can tell a complete total from
      // a partial one. Absent this, "totalVested: 0" is ambiguous between "none
      // has vested" and "we could not tell".
      vestingUnknownCount,
      holdingsCount: holdings.length
    }
  };
};

/**
 * Issue #1910, piece B — which activity rows belong to this stakeholder?
 *
 * The identities a stakeholder can be named by on an activity row, in the
 * spellings the REAL WRITERS use. Collected in one place because the answer is
 * the whole content of piece B's fix, and because two writers spell the same
 * concept differently:
 *
 *   controllers/activityController.js  -> model-shaped row, `userInvolved`
 *                                         (models/Activity.js declares it
 *                                         `required: true`, and `log()` sets it)
 *   services/bulkMessageService.js     -> `userId` (generateAuditLog, :576)
 *
 * `relatedObjects` is the schema's own array for "what this activity was
 * about", so a row naming the stakeholder there counts too.
 *
 * The stakeholder's own `stakeholderId` is included alongside its linked
 * `userId` because `models/Stakeholder.js` declares `userId` as "Link to user
 * account IF EXISTS" — a stakeholder without one must still be matchable by
 * the id that always exists.
 *
 * Returned as a Set of EXACT strings. Exactness is not a detail: ZeroDB
 * substring-matches string fields (#875), so `user-7f3a` would otherwise be
 * found by `user-7f3a9c`'s rows, attributing one person's activity to another
 * inside a report a stakeholder may rely on.
 *
 * @param {Object} stakeholder - the resolved stakeholder row
 * @returns {Set<string>} the identities that mean "this stakeholder"
 */
const stakeholderIdentities = (stakeholder = {}) => new Set(
  [stakeholder.stakeholderId, stakeholder.userId]
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map(String)
);

/**
 * Issue #1910, piece B — does this activity row name any of these identities?
 *
 * Checked against the three fields a writer can put an identity in, and
 * nowhere else. A row whose identity fields are all ABSENT matches nothing:
 * treating "unattributed" as "mine" would hand one stakeholder the whole
 * company's unattributed activity, which is the populated-and-wrong outcome
 * #1924 warned against when it declined to pick a predicate.
 *
 * @param {Object} activity
 * @param {Set<string>} identities
 * @returns {boolean}
 */
const activityNamesIdentity = (activity, identities) => {
  if (!activity || identities.size === 0) return false;

  for (const field of ['userInvolved', 'userId']) {
    const value = activity[field];
    if (value !== undefined && value !== null && identities.has(String(value))) {
      return true;
    }
  }

  const related = activity.relatedObjects;
  if (Array.isArray(related)) {
    return related.some((entry) => {
      if (entry === undefined || entry === null) return false;
      // `relatedObjects` is declared as an untyped array, so an entry may be a
      // bare id or an object naming one. Both are read; anything else is not
      // guessed at.
      if (typeof entry === 'object') {
        return [entry.stakeholderId, entry.id, entry.userId]
          .some((v) => v !== undefined && v !== null && identities.has(String(v)));
      }
      return identities.has(String(entry));
    });
  }

  return false;
};

/**
 * Aggregate transaction data for a stakeholder
 * @param {string} stakeholderId - Stakeholder ID
 * @param {string} companyId - Company ID
 * @param {Object} dateRange - Optional date range filter
 * @param {Object} [stakeholder] - the resolved stakeholder row, when the caller
 *   already has it. Issue #1910 piece B: the identity match needs the row's
 *   linked `userId`, not only its id. Both callers resolve the stakeholder
 *   immediately before calling in, so this is passed rather than re-fetched.
 * @returns {Promise<Object>} Aggregated transaction data
 */
const aggregateTransactionData = async (stakeholderId, companyId, dateRange = {}, stakeholder = null) => {
  /**
   * Issue #1910, piece A — read the table the writers actually write to.
   *
   * `models/Activity.js` binds to `audit_logs` (`:31`, `:79`), while
   * `services/databaseAdapter.js:943` maps the 'Activity' model name to
   * `activities`. Those are two different physical tables, and the split
   * between them was total rather than occasional:
   *
   *   WRITERS, all through the adapter -> `activities`
   *     controllers/activityController.js:150   databaseAdapter.create('Activity', payload)
   *     services/bulkMessageService.js:507      databaseAdapter.create('Activity', activityData)
   *
   *   READERS through the model -> `audit_logs`
   *     this line                               THE ONLY ONE, repo-wide
   *
   * So every activity ever written landed in `activities`, and this was the
   * single call site looking in `audit_logs`. It could not have matched a row
   * written by this application.
   *
   * WHY THE READER MOVES AND NOT THE MAPPING — the load-bearing choice.
   *
   * Changing `databaseAdapter`'s mapping to `audit_logs` would be the smaller
   * diff and is the wrong fix, for two independent reasons:
   *
   *   1. It would repoint `activityController`'s five handlers (create, list,
   *      get, update, delete) at a table none of their rows are in, breaking
   *      a working activity feed to fix an unused read. The adapter side is
   *      internally consistent today; this read is the outlier.
   *   2. `audit_logs` is a SHARED table (#1636: `Activity` + `SecurityAudit`,
   *      discriminated client-side on the presence of `activityId` because
   *      ZeroDB cannot filter inside `row_data`). Moving the high-traffic
   *      activity feed onto a shared table would widen that discriminator's
   *      exposure rather than narrow it.
   *
   * Reading through the adapter also keeps this on the same code path as every
   * other read in this service, so it inherits the adapter's id-resolution and
   * filter handling instead of a second set of semantics.
   *
   * PIECE B — RESOLVED HERE. The predicate, which #1924 deliberately left.
   *
   * The query used to be `{ stakeholderId, companyId }`. `stakeholderId` is a
   * field NO write path has ever stored on an activity row — `models/Activity.js`
   * declares activityId, activityType, changesMade, relatedObjects, timestamp,
   * userInvolved, createdAt, updatedAt, and neither writer sets one — so after
   * #1924 fixed the table this report still returned `transactions: []` for
   * every stakeholder, now for one reason instead of two.
   *
   * #1924 named two options and declined to pick, correctly, because picking
   * wrong yields a report that is POPULATED AND WRONG, which is worse than the
   * empty one it replaces:
   *
   *   (a) start writing `stakeholderId` onto activity rows, or
   *   (b) resolve via `userInvolved` / `relatedObjects`, which the schema does
   *       declare.
   *
   * (b) IS TAKEN. (a) is refused for two independent reasons:
   *
   *   1. #1305 records that a planted activity row is a FABRICATED AUDIT
   *      ENTRY. Adding a new caller-influenced identity field to an
   *      audit-adjacent record is precisely that hazard.
   *   2. Neither writer HAS a stakeholder in scope — `activityController` has
   *      a request user, `bulkMessageService.generateAuditLog` has a
   *      `senderId`. Option (a) therefore means a new lookup at both sites
   *      PLUS a backfill of every historical row, and until that backfill the
   *      report stays empty for everything that has already happened.
   *
   * Option (b) reads the identity the writers ALREADY store, so it works on
   * the rows that exist today, with no migration and no new write. Both real
   * spellings are accepted (`userInvolved` from the model, `userId` from
   * bulkMessageService) — see `activityNamesIdentity`.
   *
   * WHY THE IDENTITY MATCH IS APPLIED IN-PROCESS AND NOT SENT AS A FILTER
   *
   * Two reasons, both about what the store can actually do:
   *
   *   - It is a DISJUNCTION across three fields. ZeroDB has no OR across
   *     fields, so there is no filter that expresses it; sending one field
   *     would silently drop the other two writers' rows.
   *   - ZeroDB SUBSTRING-matches strings (#875). A filter on `user-7f3a` would
   *     also match `user-7f3a9c`'s rows, i.e. attribute one person's activity
   *     to another in a report a stakeholder may rely on. Exactness has to be
   *     asserted in-process regardless of what is sent.
   *
   * So the WIRE query keeps only `companyId` — which every writer does set, and
   * which bounds the fetch to one tenant rather than widening it — and the
   * identity test runs here, exactly. Tenancy is then RE-ASSERTED below rather
   * than trusted from that filter, for the same #875 reason.
   */
  const identities = stakeholderIdentities(
    stakeholder || { stakeholderId }
  );

  const query = { companyId };

  let activities = [];
  try {
    activities = await databaseAdapter.find('Activity', query);
  } catch (err) {
    console.warn(`Could not fetch activities for ${stakeholderId}: ${err.message}`);
    activities = [];
  }

  // Tenancy first, and asserted rather than trusted: ZeroDB substring-matches,
  // so `companyId: 'ainative-studio'` can return 'ainative-studio-team' rows
  // (#875, the same check `findStakeholder` makes at :840). A row with no
  // resolvable companyId is DENIED, not assumed to be ours (#970).
  const ownTenantActivities = (Array.isArray(activities) ? activities : []).filter(
    (activity) => activity
      && activity.companyId
      && String(activity.companyId) === String(companyId)
  );

  // Then identity. Applied after tenancy so a cross-tenant row sharing an
  // identity can never be reached by it.
  const ownActivities = ownTenantActivities.filter(
    (activity) => activityNamesIdentity(activity, identities)
  );

  /**
   * Issue #1873: an Activity's date is `timestamp`, not `date`.
   *
   * `activity.date` is undefined on every row, so this fell through to
   * `createdAt` — which is the row's INSERT time, not when the event happened.
   * Those differ for any backfilled or imported activity, so a date-range
   * filter silently selected on the wrong axis. `timestamp` is declared
   * `required: true`, so it is the reliable one; `createdAt` stays as a last
   * resort rather than being removed.
   */
  const activityDateOf = (activity) => activity.timestamp || activity.createdAt;

  let filteredActivities = ownActivities;
  if (dateRange.startDate || dateRange.endDate) {
    filteredActivities = ownActivities.filter(activity => {
      const activityDate = new Date(activityDateOf(activity));
      if (dateRange.startDate && activityDate < new Date(dateRange.startDate)) return false;
      if (dateRange.endDate && activityDate > new Date(dateRange.endDate)) return false;
      return true;
    });
  }

  /**
   * Issue #1873: five reads, zero matches against `models/Activity`, which
   * declares exactly: activityId, activityType, changesMade, relatedObjects,
   * timestamp, userInvolved, createdAt, updatedAt.
   *
   * `type` -> `activityType` and `description` -> `changesMade` are genuine
   * renames and are applied.
   *
   * `shares`, `pricePerShare` and `totalValue` are REMOVED rather than
   * renamed, because an Activity row does not carry them under any name and
   * there is nothing on it to derive them from — `changesMade` is free text
   * and `relatedObjects` is an untyped array. They were structurally always
   * `0`, `0` and `0 * 0`, so every "transaction" reported a $0 value.
   *
   * Dropping them is the honest option and is a deliberate contract change: a
   * consumer that read `totalValue` was reading a constant zero, so it had no
   * working behaviour to break. Inventing a price for an audit-log row, or
   * parsing it out of free text, would manufacture financial figures — far
   * worse in a report a stakeholder may rely on. If these columns are wanted,
   * they need a model that actually stores them (SecurityIssuance /
   * SecondaryTransaction carry real share counts and prices), which is a
   * feature, not a field rename.
   */
  /**
   * Issue #1910 piece B: `changesMade` OR `description`, and `userInvolved` OR
   * `userId`, for the same reason the predicate accepts both — the two writers
   * spell these differently, and until piece B landed neither writer's rows
   * reached this projection at all, so the gap could not show up:
   *
   *   controllers/activityController.js  model-shaped: changesMade, userInvolved
   *   services/bulkMessageService.js     generateAuditLog (:572-586):
   *                                      description, userId
   *
   * #1873 established `description -> changesMade` as the model's declared
   * name, which stays the preferred one; the raw `description` is read as the
   * fallback rather than ignored, because dropping it would render every
   * bulk-message audit row with an EMPTY description now that those rows
   * finally arrive. An empty string in a report is indistinguishable from "no
   * description was recorded", which is the misreading #1902 argues against.
   */
  const transactions = filteredActivities.map(activity => ({
    date: activityDateOf(activity),
    type: activity.activityType || 'unknown',
    description: activity.changesMade || activity.description || '',
    userInvolved: activity.userInvolved || activity.userId || null
  }));

  return {
    transactions,
    summary: {
      totalTransactions: transactions.length,
      dateRange: {
        start: dateRange.startDate || 'All time',
        end: dateRange.endDate || 'Present'
      }
    }
  };
};

/**
 * Calculate cost basis for tax reporting
 * @param {Array} transactions - Array of transactions
 * @returns {Object} Cost basis data
 */
/**
 * Issue #1873: cost basis cannot be computed from Activity rows, and saying so
 * is the fix. This is the most consequential finding in the issue, because the
 * report it feeds is a TAX report.
 *
 * TWO INDEPENDENT REASONS, either of which alone is fatal:
 *
 * 1. The money is not there. This summed `tx.totalValue` and `tx.shares`,
 *    neither of which Activity declares under any name, and neither of which
 *    is derivable from what it does declare (`changesMade` is free text,
 *    `relatedObjects` an untyped array). See aggregateTransactionData.
 *
 * 2. The filter can never match. It selected `tx.type` of 'purchase', 'grant'
 *    or 'exercise'. `models/Activity.js:10-16` declares the complete enum as
 *    DocumentUpload, StakeholderUpdate, FinancialReportCreated, UserLogin,
 *    SystemUpdate. Not one of the three appears, so even with `activityType`
 *    read correctly the loop body is unreachable.
 *
 * Activity is an AUDIT LOG, not a securities ledger. The previous code
 * therefore returned `{ totalCost: 0, totalShares: 0, averageCostPerShare: 0 }`
 * for every stakeholder in every tax year, and the tax report presented those
 * zeros as the stakeholder's cost basis for that year.
 *
 * WHY NOT "FIX" IT BY RENAMING THE TYPES. There is nothing to rename them to.
 * Making this return a plausible number would require inventing one.
 *
 * So it returns `null`s with an explicit `available: false` and a reason, and
 * the tax report surfaces that instead of a zero. A tax document that says
 * "cost basis is not available from this data" is correct and actionable; one
 * that says "$0" is neither, and is the kind of figure someone files a return
 * against. Real cost basis needs the models that actually store share counts
 * and prices (EquityGrant.exerciseHistory, SecurityIssuance,
 * SecondaryTransaction) — a feature, not a field rename, and out of scope here.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * Issue #1909: that reasoning was right about Activity and WRONG about the
 * premise. The records it declares "required" already exist and are reachable.
 *
 * `EquityGrant.exerciseHistory` carries, per entry, `sharesExercised` and
 * `exercisePrice` — and the price is the GRANT's own `strikePrice`, never the
 * caller's figure (#1234 inverted that precedence deliberately, and
 * #1809/#1779 added the type gate so an absent strike price throws rather than
 * silently recording an exercise at $0). So the authoritative cost basis for
 * an exercise is already persisted at the moment the exercise is recorded.
 * `generateTaxReport` just never loaded the grants to read it.
 *
 * Concretely, the issue's own example: 30,000 options exercised at $0.25 is a
 * determinable $7,500 over 30,000 shares, reported as "unavailable".
 *
 * THREE BEHAVIOURS, ONLY ONE CORRECT — and the middle one is the hardest to
 * notice is wrong, because "unavailable" reads as a property of the system:
 *
 *   `$0.00`                       #1873's bug — a fabricated figure
 *   `available: false` ALWAYS     #1902 — honest, but wrong when data exists
 *   computed when computable      #1909, below
 *
 * `available: false` therefore becomes CONDITIONAL ON THE DATA rather than
 * unconditional. #1902's guarantee survives intact in every no-data case: no
 * grants, no exercises, no exercises in the requested year, or a grant read
 * that failed outright. None of those may report a zero.
 *
 * WHY `totalCost` ON THE ENTRY IS NOT USED AS AN INPUT. The writer sets
 * `totalCost = sharesExercised * exercisePrice`, so it is a derived summary of
 * the two operands beside it, not independent evidence. Summing the stored
 * product would mean a legacy entry predating the field contributes nothing
 * while its shares still count (deflating the average), and a drifted entry
 * could contradict the very share count it is divided by — an internally
 * inconsistent figure on a tax document. Recomputing from the operands makes
 * `totalCost / totalShares` arithmetically guaranteed to agree with both.
 *
 * WHY STRINGS ARE COERCED THROUGH `numericField` AND NOT `||`/`Number()`:
 * ZeroDB returns `type: 'number'` fields as strings for real rows (#1220
 * measured it on live data; #1189 explains why the declared type is never
 * enforced). `'20000' + '10000'` is `'2000010000'` — finite, plausible, and
 * strictly worse than this issue's "unavailable" because no reviewer spots it.
 * The shared helper is used rather than a seventh local copy (#1784/#1799).
 *
 * WHY A $0 PRICE IS A PRICE. RSAs and founder stock legitimately exercise at
 * $0, and the model's own presence/type gate exists so `||` cannot skip a
 * genuine zero. An entry is incomplete only when its price is genuinely
 * ABSENT or unparseable — distinguished the same way the model distinguishes
 * it, by shape and not by truthiness.
 *
 * WHY PARTIAL RESULTS CARRY `complete: false` RATHER THAN BEING SILENTLY
 * TRIMMED. If some entries compute and others do not, reporting only the
 * computable sum as though it were the whole basis UNDERSTATES a tax basis
 * without saying so. That is #1873's `vestedShares` mistake in a new place,
 * and #1873's own answer — surface the unknown count (`vestingUnknownCount`)
 * rather than letting unknowns contribute zero — is the one applied here.
 *
 * @param {Array} transactions - output of aggregateTransactionData, kept only
 *   for `activityCount`; no money is derived from it (see above)
 * @param {Array} exerciseEntries - `exerciseHistory` entries already filtered
 *   to the reporting period, from every grant held by the stakeholder
 * @param {{reason?: string}} [context] - overrides the unavailability reason,
 *   e.g. when the grant read itself failed
 * @returns {Object} cost basis, `available: false` with nulls when not
 *   computable from the supplied entries
 */
const calculateCostBasis = (transactions, exerciseEntries = [], context = {}) => {
  const activityCount = Array.isArray(transactions) ? transactions.length : 0;
  const entries = Array.isArray(exerciseEntries) ? exerciseEntries : [];

  let totalShares = 0;
  let totalCost = 0;
  let computedEntryCount = 0;
  let incompleteEntryCount = 0;

  for (const entry of entries) {
    const shares = numericField(entry?.sharesExercised, null);

    // Same presence/TYPE gate the model uses when WRITING the price, so a
    // genuine 0 is kept and an absent/empty/non-numeric one is refused.
    // `numericField` alone is insufficient here: `Number(null)`, `Number('')`
    // and `Number([])` are all a finite 0, which would turn a missing price
    // into a free exercise — the exact substitution #1809's fix had to avoid.
    const rawPrice = entry?.exercisePrice;
    const priceIsUsableShape = typeof rawPrice === 'number'
      || (typeof rawPrice === 'string' && rawPrice.trim() !== '');
    const price = priceIsUsableShape ? numericField(rawPrice, null) : null;

    // A non-positive share count contributes nothing; it is not evidence of a
    // missing record, so it is skipped without being counted as incomplete.
    if (shares === null || price === null) {
      incompleteEntryCount += 1;
      continue;
    }
    if (shares <= 0) continue;

    totalShares += shares;
    totalCost += shares * price;
    computedEntryCount += 1;
  }

  if (computedEntryCount === 0 || totalShares <= 0) {
    return {
      available: false,
      reason: context.reason
        || 'No exercise records were found for this period. Cost basis requires '
          + 'exercise or issuance records; activity records carry no share '
          + 'counts or prices.',
      totalCost: null,
      totalShares: null,
      averageCostPerShare: null,
      // Surfaced even when nothing computed: "we found 3 entries and could use
      // none of them" is a different, actionable statement from "there were
      // none", and conflating the two is how this issue happened.
      incompleteEntryCount,
      complete: false,
      // Kept so a consumer can still see how many activities were in range,
      // which is real information, unlike the zeros this used to return.
      activityCount
    };
  }

  return {
    available: true,
    totalCost,
    totalShares,
    averageCostPerShare: totalCost / totalShares,
    exerciseCount: computedEntryCount,
    incompleteEntryCount,
    // False means the figures above are REAL but not the whole basis. A
    // consumer must be able to tell a complete tax basis from a partial one.
    complete: incompleteEntryCount === 0,
    reason: incompleteEntryCount === 0
      ? null
      : `${incompleteEntryCount} exercise record(s) lacked a usable share count `
        + 'or price and are excluded; the figures shown are incomplete.',
    activityCount
  };
};

/**
 * Issue #1909: every `exerciseHistory` entry for a stakeholder's grants that
 * falls inside the reporting period.
 *
 * The grant lookup deliberately reuses `aggregateHoldingsData`'s two-key
 * pattern: grants are written under `employeeId` in some paths and
 * `stakeholderId` in others, and a cost-basis load that tried only one would
 * report "unavailable" for a second, unrelated reason — indistinguishable from
 * this issue being unfixed.
 *
 * Both lookups carry `companyId`. #1068 is the precedent that matters here: a
 * stakeholder lookup that received the company and then never filtered on it
 * read as correct to anyone auditing the controller. A new unscoped grant read
 * would reopen that in a new place, on a document containing another tenant's
 * share counts.
 *
 * A read FAILURE is reported as a failure, not as an empty ledger. Returning
 * `[]` on error would let an unreachable table aggregate to a confident
 * "no exercises" and then to #1902's "unavailable" for the wrong reason — the
 * #1082/#1919 shape, where an UNREACHABLE table yields a confident SUM: 0.
 *
 * @param {string} stakeholderId
 * @param {string} companyId
 * @param {{startDate?: string, endDate?: string}} dateRange
 * @returns {Promise<{entries: Array, failed: boolean, error: string|null}>}
 */
const collectExerciseEntries = async (stakeholderId, companyId, dateRange = {}) => {
  let grants = [];
  try {
    // `Array.isArray` rather than a bare `.length`: the base model's local
    // fallback paths can return a non-array (#1602/#1608 is the live example),
    // and a `.length` on one would throw INSIDE this try and be reported as a
    // read failure — escalating a recoverable shape problem into "records
    // could not be read" on a tax document.
    const byEmployeeId = await EquityGrant.find({ employeeId: stakeholderId, companyId });
    grants = Array.isArray(byEmployeeId) ? byEmployeeId : [];
    if (grants.length === 0) {
      const byStakeholderId = await EquityGrant.find({ stakeholderId, companyId });
      grants = Array.isArray(byStakeholderId) ? byStakeholderId : [];
    }
  } catch (err) {
    console.warn(`Could not fetch equity grants for cost basis ${stakeholderId}: ${err.message}`);
    return { entries: [], failed: true, error: err.message };
  }

  const start = dateRange.startDate ? new Date(dateRange.startDate) : null;
  const end = dateRange.endDate ? new Date(dateRange.endDate) : null;

  const entries = [];
  for (const grant of grants) {
    const history = Array.isArray(grant?.exerciseHistory) ? grant.exerciseHistory : [];
    for (const entry of history) {
      // `exerciseDate` is what the writer stamps for WHEN the exercise
      // happened; `timestamp` is when the row was written. They differ for a
      // backfilled or imported exercise, so filtering on the latter would
      // select on the wrong axis — the same distinction #1873 had to make
      // between an Activity's `timestamp` and its `createdAt`.
      const when = entry?.exerciseDate || entry?.timestamp;

      // An entry with no date at all cannot be attributed to a tax year.
      // Including it in every year would overstate each one; it is passed
      // through only when the caller asked for no range, and otherwise
      // reported as incomplete rather than silently dropped.
      if (start || end) {
        if (!when) {
          entries.push({ ...entry, sharesExercised: null, exercisePrice: null });
          continue;
        }
        const at = new Date(when);
        if (Number.isNaN(at.getTime())) {
          entries.push({ ...entry, sharesExercised: null, exercisePrice: null });
          continue;
        }
        if (start && at < start) continue;
        if (end && at > end) continue;
      }

      entries.push(entry);
    }
  }

  return { entries, failed: false, error: null };
};

/**
 * Render holdings report template
 * @param {Object} data - Holdings data
 * @param {Object} stakeholder - Stakeholder info
 * @returns {Object} Rendered template data
 */
const renderHoldingsTemplate = (data, stakeholder) => {
  return {
    title: 'Holdings Report',
    stakeholder: {
      name: stakeholder.name,
      email: stakeholder.email,
      type: stakeholder.type
    },
    generatedAt: new Date().toISOString(),
    holdings: data.holdings,
    summary: data.summary
  };
};

/**
 * Render transactions report template
 * @param {Object} data - Transaction data
 * @param {Object} stakeholder - Stakeholder info
 * @returns {Object} Rendered template data
 */
const renderTransactionsTemplate = (data, stakeholder) => {
  return {
    title: 'Transaction History Report',
    stakeholder: {
      name: stakeholder.name,
      email: stakeholder.email
    },
    generatedAt: new Date().toISOString(),
    transactions: data.transactions,
    summary: data.summary
  };
};

/**
 * Render valuations report template
 * @param {Object} data - Valuation data
 * @param {Object} stakeholder - Stakeholder info
 * @returns {Object} Rendered template data
 */
const renderValuationsTemplate = (data, stakeholder) => {
  return {
    title: 'Valuation Report',
    stakeholder: {
      name: stakeholder.name,
      email: stakeholder.email
    },
    generatedAt: new Date().toISOString(),
    valuations: data.valuations,
    currentEquityValue: data.currentEquityValue,
    summary: data.summary
  };
};

/**
 * Render tax report template
 * @param {Object} data - Tax data
 * @param {Object} stakeholder - Stakeholder info
 * @param {number} taxYear - Tax year
 * @returns {Object} Rendered template data
 */
const renderTaxTemplate = (data, stakeholder, taxYear) => {
  return {
    title: `Tax Report - ${taxYear}`,
    stakeholder: {
      name: stakeholder.name,
      email: stakeholder.email
    },
    taxYear,
    generatedAt: new Date().toISOString(),
    transactions: data.transactions,
    costBasis: data.costBasis,
    summary: data.summary
  };
};

/**
 * Safely look up a stakeholder WITHIN a company, throwing 'Stakeholder not
 * found' for any failure.
 *
 * Issue #1068: this took only a stakeholderId. #930/#1039 fixed the controller
 * so `companyId` is resolved server-side and a falsy one is refused — that part
 * is correct — but the resolved company was then used only as a LABEL: it goes
 * into the report's metadata and is passed to the aggregators, while the
 * stakeholder lookup itself matched on id alone. So a caller naming another
 * company's `:id` got that stakeholder's name, email and type rendered into the
 * report body and persisted as a report row, even though the aggregators
 * correctly returned no holdings or transactions for them.
 *
 * The lesson, which is the same one as #1050 in a different disguise: **a
 * control that references the right value is not a control that enforces it.**
 * On #1050 the field was read too early in the stack to be populated; here it
 * was passed down but never used as a filter. Both read as correct to someone
 * auditing the controller. Caught by the companyScopingRouteGuard ratchet, not
 * by me — which is the argument for that guard existing.
 *
 * Enforcing here rather than at the four call sites so there is exactly one
 * comparison; four copies is how #984's drift happened, where a corrected rule
 * reached the shared helper and none of the inline copies.
 *
 * A stakeholder in another company is reported as not-found, identically to a
 * genuinely missing one, so stakeholder ids cannot be enumerated across
 * tenants. The controller already maps that message to a 404.
 */
const findStakeholder = async (stakeholderId, companyId) => {
  try {
    const stakeholder = await Stakeholder.findOne({ stakeholderId });
    if (!stakeholder) {
      throw new Error('Stakeholder not found');
    }

    // A caller with no resolved company must not reach a comparison against
    // undefined — the controllers refuse that case before calling in, and this
    // is the backstop for any other caller (#1030: pinning the company and
    // refusing a falsy company are two separate requirements).
    if (!companyId) {
      throw new Error('Stakeholder not found');
    }

    // Issue #970: tenancy that cannot be established is denied, not assumed. A
    // stakeholder row with no companyId is refused rather than treated as
    // belonging to everyone.
    //
    // Issue #875: ZeroDB substring-matches string fields, so equality is
    // asserted here rather than trusted from a filter — 'ainative-studio' is a
    // substring of 'ainative-studio-team'.
    if (!stakeholder.companyId || String(stakeholder.companyId) !== String(companyId)) {
      throw new Error('Stakeholder not found');
    }

    return stakeholder;
  } catch (err) {
    if (err.message === 'Stakeholder not found') throw err;
    console.error(`Database error looking up stakeholder ${stakeholderId}: ${err.message}`);
    throw new Error('Stakeholder not found');
  }
};

class StakeholderReportService {
  /**
   * Get all reports for a stakeholder with optional filters.
   *
   * Issue #1068: #930 scoped this by post-filtering in the controller and its
   * comment there said "the service takes no company parameter, so the result
   * is filtered to the caller's own company rather than changing its
   * signature". That worked, but it left the enforcement outside the service
   * and made the service's own contract unsafe for any other caller — the same
   * weakness that let the generate* paths leak. The company term belongs here.
   *
   * `companyId` is optional so existing callers keep working; when it is
   * supplied the result is confined to that company, with equality asserted
   * rather than trusted from a filter (#875) and unattributed rows excluded
   * rather than shared (#970).
   *
   * @param {string} stakeholderId - Stakeholder ID
   * @param {Object} filters - Filter options
   * @param {string} [companyId] - Confine results to this company
   * @returns {Promise<Array>} Array of reports
   */
  async getStakeholderReports(stakeholderId, filters = {}, companyId = null) {
    await ensureTables();
    const reports = await StakeholderReport.getStakeholderReports(stakeholderId, filters);

    if (!companyId) {
      return reports;
    }

    return (reports || []).filter(
      (r) => r && r.companyId && String(r.companyId) === String(companyId)
    );
  }

  /**
   * Get a report by ID
   * @param {string} reportId - Report ID
   * @returns {Promise<Object|null>} Report or null
   */
  async getReportById(reportId) {
    return StakeholderReport.findByReportId(reportId);
  }

  /**
   * Generate holdings report for a stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @param {string} companyId - Company ID
   * @param {Object} options - Report options
   * @returns {Promise<Object>} Generated report
   */
  async generateHoldingsReport(stakeholderId, companyId, options = {}) {
    await ensureTables();

    // Verify stakeholder exists
    const stakeholder = await findStakeholder(stakeholderId, companyId);

    // Aggregate holdings data
    const holdingsData = await aggregateHoldingsData(stakeholderId, companyId);

    // Render template
    const reportData = renderHoldingsTemplate(holdingsData, stakeholder);

    // Create report record - if save fails, return generated data anyway
    const reportId = generateReportId();
    const format = options.format || 'pdf';
    const reportRecord = {
      reportId,
      stakeholderId,
      companyId,
      reportType: 'holdings',
      name: 'Holdings Report',
      format,
      status: 'completed',
      data: reportData,
      parameters: options,
      generatedAt: new Date().toISOString(),
      fileName: `holdings_Report_${reportId}.${format}`,
      fileSize: JSON.stringify(reportData).length,
      downloadCount: 0
      /**
       * Issue #2067 remainder: NO `fileUrl`.
       *
       * This wrote `fileUrl: `/files/reports/${reportId}.${format}`` — a path
       * synthesised from a template string, pointing at a route this app does
       * not serve. From #2067's measurement: `grep -c "'/files'" app.js` is 0,
       * there is no static mount, `public/` has no `reports/` directory, and no
       * PDF is generated on this path (`format` claims 'pdf' while `data` holds
       * JSON). The field was never a reference to anything.
       *
       * WHY REMOVING IT MATTERS MORE THAN IT LOOKS. #2067's earlier fix added a
       * gate to `downloadReport` (:1350) that returns
       * `downloadAvailable: false` with a stated reason instead of a dead link:
       *
       *     const hasStoredFile = typeof report.fileUrl === 'string'
       *       && report.fileUrl.trim() !== '';
       *
       * That gate is correct — but THIS write made `hasStoredFile` always true
       * for a holdings report, so the honest branch was unreachable and
       * `downloadReport` kept handing back the 404. The gate was not wrong; this
       * upstream writer defeated it.
       *
       * ABSENT rather than `null` or `''`: either of those would also satisfy
       * the gate in the right direction, but they would be a stored value that
       * means nothing. Absence is the honest representation of "no artifact
       * exists".
       *
       * `fileUrl` stays DECLARED on `models/StakeholderReport` deliberately.
       * This removes a fabricated write, not the capability — and the gate
       * already handles the day an artifact is really produced, because a
       * genuine stored URL passes through untouched. Whether to BUILD that
       * artifact is #2067's open product question and is untouched here.
       *
       * `fileName` and `format` are left alone: they describe what an artifact
       * WOULD be called, which is not the same claim as "it exists at this URL".
       */
    };

    try {
      const report = await StakeholderReport.create(reportRecord);
      return report;
    } catch (err) {
      console.warn(`Could not persist holdings report: ${err.message}`);
      return reportRecord;
    }
  }

  /**
   * Generate transactions report for a stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @param {string} companyId - Company ID
   * @param {Object} options - Report options including date range
   * @returns {Promise<Object>} Generated report
   */
  async generateTransactionsReport(stakeholderId, companyId, options = {}) {
    await ensureTables();

    // Verify stakeholder exists
    const stakeholder = await findStakeholder(stakeholderId, companyId);

    // Aggregate transaction data
    const dateRange = {
      startDate: options.startDate,
      endDate: options.endDate
    };
    // Issue #1910 piece B: the resolved row is passed, not just its id — the
    // identity match needs the stakeholder's linked `userId`, which is how the
    // writers name them on an activity row. `findStakeholder` above has
    // already fetched and tenancy-checked it, so there is nothing to re-read.
    const transactionData = await aggregateTransactionData(
      stakeholderId, companyId, dateRange, stakeholder
    );

    // Render template
    const reportData = renderTransactionsTemplate(transactionData, stakeholder);

    // Create report record - if save fails, return generated data anyway
    const reportId = generateReportId();
    const format = options.format || 'pdf';
    const reportRecord = {
      reportId,
      stakeholderId,
      companyId,
      reportType: 'transactions',
      name: 'Transaction History Report',
      format,
      status: 'completed',
      data: reportData,
      parameters: options,
      generatedAt: new Date().toISOString(),
      fileName: `transactions_Report_${reportId}.${format}`,
      fileSize: JSON.stringify(reportData).length,
      downloadCount: 0
    };

    try {
      const report = await StakeholderReport.create(reportRecord);
      return report;
    } catch (err) {
      console.warn(`Could not persist transactions report: ${err.message}`);
      return reportRecord;
    }
  }

  /**
   * Generate valuations report for a stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @param {string} companyId - Company ID
   * @param {Object} options - Report options
   * @returns {Promise<Object>} Generated report
   */
  async generateValuationsReport(stakeholderId, companyId, options = {}) {
    await ensureTables();

    // Verify stakeholder exists
    const stakeholder = await findStakeholder(stakeholderId, companyId);

    // Get valuations for the company, NEWEST FIRST.
    //
    // #1873 fixed which FIELDS this report reads and left which ROW it reads.
    // `valuations[0]` below was storage order: `ZeroDBModel.find` destructures
    // `sort` from its options and passes `sort: sort || {}`, so a call with no
    // options is unordered. With a 2023 409A at $0.50 and a 2025 one at $2.50,
    // 75,000 shares reported $37,500 instead of $187,500.
    //
    // Sorted HERE rather than by passing `{ sort: { effectiveDate: -1 } }`,
    // deliberately: that option delegates to ZeroDB's own ordering, which
    // sorts `effectiveDate` as a STRING. That is correct for ISO dates but
    // wrong for a row carrying 'March 15, 2026' (the #2015 shape — 'M' > '2',
    // so it outranks every ISO date), and gives no control over rows with no
    // effectiveDate at all. Comparing parsed timestamps handles both.
    //
    // An unparseable or absent date sorts LAST (never "latest"), so one bad
    // row cannot capture the headline price. NaN would make the comparator
    // non-transitive, hence the explicit -Infinity rather than relying on
    // `new Date(undefined) - new Date(x)`.
    /**
     * Issue #2077: exclude ABANDONED valuations before choosing the latest.
     *
     * This read `Valuation409A.find({ companyId })` with no status term, so a
     * `cancelled` 409A carrying a newer `effectiveDate` than the last approved
     * one priced the whole report. Measured in #2062's filing: a cancelled
     * valuation at $0.75 beat an approved one at $187.50 — `currentEquityValue`
     * understated 250x.
     *
     * #2062/PR #2064 fixed the ORDERING and left this as a product decision.
     * IT IS NOT ONE, and that is what unblocked it. The model's own transition
     * map (models/Valuation409A.js:196-204) settles it:
     *
     *     requested      -> ['in_progress', 'cancelled']
     *     in_progress    -> ['draft_received', 'cancelled']
     *     draft_received -> ['under_review', 'cancelled']
     *     under_review   -> ['approved', 'draft_received', 'cancelled']
     *     approved       -> ['expired']
     *     expired        -> []
     *     cancelled      -> []
     *
     * `cancelled` is reachable from every PRE-approval state but NOT from
     * `approved`. So a cancelled valuation never became an approved price — it
     * was abandoned before it was one. Pricing off it is not a policy choice,
     * it is using a number that was never valid.
     *
     * WHY `expired` IS DELIBERATELY STILL INCLUDED. It is reachable ONLY from
     * `approved` (:201), so an expired valuation WAS a real board-approved
     * price that has since lapsed. Excluding it too would make every
     * stakeholder of a company whose 409A lapsed last month report a null
     * equity value — a larger behaviour change than this issue asks for, and a
     * genuine product call about whether a stale price beats no price. A test
     * pins the inclusion so it reads as a decision rather than an oversight.
     *
     * The in-flight states (`requested`, `in_progress`, `draft_received`,
     * `under_review`) also stay included: they are pre-approval but NOT
     * abandoned, and the pre-existing behaviour is to use them. Each is pinned.
     *
     * THE CITED BLOCKER DOES NOT EXIST. PR #2064 deferred on
     * tests/security/stakeholderReportFieldNames.test.js:349-364, read as "a
     * draft row IS used when it is the only one". Read in full, that test's
     * fixture carries no `fairMarketValue` at all and asserts
     * `currentEquityValue === null` — it is about FMV ABSENCE (#1394's rule),
     * not status eligibility, so it never constrained this.
     *
     * Filtered HERE in JS rather than in the query: ZeroDB cannot express
     * `$nin`, and a `status`-equality filter would exclude the in-flight states
     * this deliberately keeps. The set is small (one company's valuations), so
     * there is no over-fetch concern.
     *
     * PRECEDENT: models/Valuation409A.js already constrains `status:
     * 'approved'` at :748, :770 and :785. The model layer had answered this one
     * way while this service answered it another.
     */
    const ABANDONED_STATUSES = new Set(['cancelled']);

    let valuations = [];
    try {
      const fetched = await Valuation409A.find({ companyId });
      const usable = (fetched || []).filter(
        (v) => !ABANDONED_STATUSES.has(v && v.status)
      );
      const asTime = (v) => {
        const t = new Date(v && v.effectiveDate).getTime();
        return Number.isFinite(t) ? t : -Infinity;
      };
      valuations = [...usable].sort((a, b) => asTime(b) - asTime(a));
    } catch (err) {
      console.warn(`Could not fetch valuations for company ${companyId}: ${err.message}`);
      valuations = [];
    }

    // Get stakeholder's equity holdings (EquityGrant uses employeeId field)
    let equities = [];
    try {
      equities = await EquityGrant.find({ employeeId: stakeholderId, companyId });
      if (equities.length === 0) {
        equities = await EquityGrant.find({ stakeholderId, companyId });
      }
    } catch (err) {
      console.warn(`Could not fetch equity grants for ${stakeholderId}: ${err.message}`);
      equities = [];
    }
    /**
     * Issue #1873: `currentEquityValue` was zeroed from BOTH operands
     * independently — `e.shares` and `latestValuation.pricePerShare` are each
     * absent from their model. A 409A of $2.50 against 75,000 real shares
     * reported $0 instead of $187,500.
     *
     * `fairMarketValue` is the price a Valuation409A actually carries, and it
     * is the same "the real field is fairMarketValue" shape as #1533's OCF
     * export reporting a super-voting class as 1 vote/share.
     */
    const totalShares = equities.reduce(
      (sum, e) => sum + numericField(e.numberOfShares), 0
    );

    // Calculate current equity value using latest valuation.
    const latestValuation = valuations.length > 0 ? valuations[0] : null;
    // Explicit null fallback: a valuation with no FMV is UNKNOWN, not $0. #1394
    // already established that a released 409A with no FMV must say why rather
    // than leave a silent gap, and `numericField`'s own docblock records a $0
    // SAFE cap caused by an implicit default (#1779).
    const latestPricePerShare = latestValuation
      ? numericField(latestValuation.fairMarketValue, null)
      : null;

    /**
     * Three outcomes, kept distinct — and the distinction is the point.
     *
     *   totalShares === 0   -> 0, genuinely. The stakeholder holds nothing, so
     *                          their position is worth nothing regardless of
     *                          FMV. This is a real answer, not a missing one,
     *                          and it must NOT be nulled: the previous
     *                          behaviour was already correct here and nulling
     *                          it would be a regression (it is what the
     *                          existing "zero value when no equity grants
     *                          exist" cases assert, rightly).
     *   no usable FMV       -> null. The holding is real but cannot be priced.
     *                          Reporting $0 here is the bug this issue is
     *                          about, and #1394 already settled that a 409A
     *                          with no FMV must say so rather than leave a
     *                          silent gap.
     *   both present        -> the product.
     */
    let currentEquityValue;
    if (totalShares === 0) {
      currentEquityValue = 0;
    } else if (latestPricePerShare === null) {
      currentEquityValue = null;
    } else {
      currentEquityValue = totalShares * latestPricePerShare;
    }

    const valuationData = {
      valuations: valuations.map(v => ({
        // Declared as `effectiveDate`; `valuationDate` was never on the model,
        // so this always fell through to the row's INSERT time.
        date: v.effectiveDate || v.createdAt,
        pricePerShare: numericField(v.fairMarketValue, null),
        // `totalValuation` is not a field on Valuation409A and cannot be
        // derived from it — a 409A records a per-share FMV, and a company-wide
        // valuation needs a fully-diluted share count this service does not
        // have. Removed rather than reported as a structural $0.
        //
        // `type` was likewise undeclared, and `|| '409A'` labelled every row
        // '409A' unconditionally. `valuationMethod` is the real declared
        // classification (income/market/asset/hybrid/other) and is genuinely
        // informative; `status` says whether the valuation is approved, which a
        // reader needs in order to know whether to rely on the FMV at all.
        valuationMethod: v.valuationMethod || null,
        status: v.status || null
      })),
      currentEquityValue,
      summary: {
        totalShares,
        latestPricePerShare,
        valuationCount: valuations.length
      }
    };

    // Render template
    const reportData = renderValuationsTemplate(valuationData, stakeholder);

    // Create report record - if save fails, return generated data anyway
    const reportId = generateReportId();
    const format = options.format || 'pdf';
    const reportRecord = {
      reportId,
      stakeholderId,
      companyId,
      reportType: 'valuations',
      name: 'Valuation Report',
      format,
      status: 'completed',
      data: reportData,
      parameters: options,
      generatedAt: new Date().toISOString(),
      fileName: `valuations_Report_${reportId}.${format}`,
      fileSize: JSON.stringify(reportData).length,
      downloadCount: 0
    };

    try {
      const report = await StakeholderReport.create(reportRecord);
      return report;
    } catch (err) {
      console.warn(`Could not persist valuations report: ${err.message}`);
      return reportRecord;
    }
  }

  /**
   * Generate tax report for a stakeholder
   * @param {string} stakeholderId - Stakeholder ID
   * @param {string} companyId - Company ID
   * @param {Object} options - Report options including taxYear
   * @returns {Promise<Object>} Generated report
   */
  async generateTaxReport(stakeholderId, companyId, options = {}) {
    const { taxYear } = options;

    // Validate tax year
    if (!taxYear || isNaN(taxYear) || taxYear < 1900 || taxYear > 2100) {
      throw new Error('Invalid tax year');
    }

    await ensureTables();

    // Verify stakeholder exists
    const stakeholder = await findStakeholder(stakeholderId, companyId);

    // Get transactions for the tax year
    const startDate = `${taxYear}-01-01`;
    const endDate = `${taxYear}-12-31`;
    // Issue #1910 piece B: the stakeholder row is passed here too. There are
    // exactly two callers of `aggregateTransactionData`, and fixing only the
    // transactions report would have left the TAX report empty — the shape
    // #1911's two-sided lesson warns about.
    const transactionData = await aggregateTransactionData(stakeholderId, companyId, {
      startDate,
      endDate
    }, stakeholder);

    /**
     * Issue #1909: cost basis comes from the exercise ledger, not from the
     * activity log. The same `startDate`/`endDate` the transactions were
     * filtered on scopes the exercises, so both halves of the report describe
     * the same tax year — an unfiltered lifetime basis presented under one
     * year's heading would be a wrong number on a filed document, which is
     * worse than #1902's honest "unavailable".
     */
    const exercises = await collectExerciseEntries(stakeholderId, companyId, {
      startDate,
      endDate
    });

    const costBasis = calculateCostBasis(
      transactionData.transactions,
      exercises.entries,
      // A read failure must degrade to "unavailable" with a reason that says
      // so, never to a computed zero and never to a reason implying the
      // stakeholder has no exercises.
      exercises.failed
        ? {
          reason: 'Cost basis could not be determined: the equity grant records '
            + `could not be read (${exercises.error}). This is not a statement `
            + 'that no exercises occurred.'
        }
        : {}
    );

    const taxData = {
      transactions: transactionData.transactions,
      costBasis,
      summary: {
        taxYear,
        totalTransactions: transactionData.transactions.length,
        ...costBasis
      }
    };

    // Render template
    const reportData = renderTaxTemplate(taxData, stakeholder, taxYear);

    // Create report record - if save fails, return generated data anyway
    const reportId = generateReportId();
    const format = options.format || 'pdf';
    const reportRecord = {
      reportId,
      stakeholderId,
      companyId,
      reportType: 'tax',
      name: `Tax Report - ${taxYear}`,
      format,
      status: 'completed',
      data: reportData,
      parameters: options,
      generatedAt: new Date().toISOString(),
      fileName: `tax_Report_${reportId}.${format}`,
      fileSize: JSON.stringify(reportData).length,
      downloadCount: 0
    };

    try {
      const report = await StakeholderReport.create(reportRecord);
      return report;
    } catch (err) {
      console.warn(`Could not persist tax report: ${err.message}`);
      return reportRecord;
    }
  }

  /**
   * Download a report
   * @param {string} reportId - Report ID
   * @returns {Promise<Object>} Download info with URL
   */
  async downloadReport(reportId) {
    const report = await StakeholderReport.findByReportId(reportId);

    if (!report) {
      throw new Error('Report not found');
    }

    if (report.status !== 'completed' && report.status !== 'delivered') {
      throw new Error('Report is not ready for download');
    }

    /**
     * Issue #2067 part 2: the `fileUrl` here is a guaranteed 404.
     *
     * `/files` is not served by this app — `grep -c "'/files'" app.js` is 0,
     * there is no static mount, and `public/` has no `reports/` directory. No
     * PDF is generated on this path either: `format` claims `'pdf'` while
     * `data` holds JSON.
     *
     * As with part 1, generating and serving the artifact is a feature and
     * dropping `fileUrl`/`format` is a breaking API change, so the choice
     * belongs on the issue. What does not need a decision is that handing back
     * an unlabelled dead link is worse than either: a customer clicks Download
     * and gets a 404 with nothing explaining why.
     *
     * So the URL is still returned when a row genuinely carries one — a real
     * `report.fileUrl` is passed through untouched, so this cannot regress a
     * working download if one is ever implemented — and the SYNTHESISED
     * fallback is labelled instead of presented as a live link.
     */
    const hasStoredFile = typeof report.fileUrl === 'string' && report.fileUrl.trim() !== '';

    if (hasStoredFile) {
      return {
        reportId: report.reportId,
        fileUrl: report.fileUrl,
        format: report.format,
        generatedAt: report.generatedAt
      };
    }

    console.warn(
      `[#2067] downloadReport ${reportId}: no stored fileUrl and no artifact `
      + 'generator — returning downloadAvailable:false rather than a dead /files URL.'
    );

    return {
      reportId: report.reportId,
      // Null, not a fabricated path. The previous value pointed at an unmounted
      // route, so every caller that followed it got a 404.
      fileUrl: null,
      format: report.format,
      generatedAt: report.generatedAt,
      downloadAvailable: false,
      downloadUnavailableReason:
        'No report artifact was generated and no file store is served, so there '
        + 'is nothing to download (issue #2067).'
    };
  }

  /**
   * Schedule automated report delivery
   * @param {Object} scheduleData - Schedule configuration
   * @returns {Promise<Object>} Created schedule
   */
  async scheduleAutomatedDelivery(scheduleData) {
    const { stakeholderId, companyId, reportType, schedule, recipients, format } = scheduleData;

    // Validate cron expression
    if (!validateCronExpression(schedule)) {
      throw new Error('Invalid schedule format');
    }

    // Issue #1068: this route was not flagged by the route guard — the guard
    // probes what it probes, and absence from its output is not evidence of
    // scoping — but it has the same `:id` shape and took the stakeholder on
    // trust. It is arguably the worst of the set: it does not just read a
    // foreign stakeholder once, it schedules RECURRING email delivery of their
    // reports to recipients the caller chooses. Validated after the cron and
    // before the recipient loop so a malformed schedule still reports as
    // malformed.
    await findStakeholder(stakeholderId, companyId);

    // Validate recipients
    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      throw new Error('At least one recipient is required');
    }

    for (const email of recipients) {
      if (!validateEmail(email)) {
        throw new Error('Invalid email format');
      }
    }

    // Create a scheduled report entry
    const report = await StakeholderReport.create({
      reportId: generateReportId(),
      stakeholderId,
      companyId,
      reportType,
      name: `Scheduled ${reportType} Report`,
      format: format || 'pdf',
      status: 'scheduled',
      schedule,
      recipients,
      deliveryMethod: 'email',
      parameters: scheduleData
    });

    /**
     * Issue #2067 part 1: this response used to carry
     *
     *     nextDeliveryAt: this._calculateNextDelivery(schedule)
     *
     * a precise ISO timestamp computed from NOTHING. Measured — three
     * materially different crons produced one identical answer:
     *
     *     "0 9 1 1 *"    -> 2026-11-27T14:00:00.000Z   (annual, Jan 1 09:00)
     *     "0 0 * * 0"    -> 2026-11-27T14:00:00.000Z   (weekly, Sun midnight)
     *     "30 14 * * *"  -> 2026-11-27T14:00:00.000Z   (daily 14:30)
     *
     * It was persisted nowhere (the `create` above omits it; the only other
     * mention in the repo is the schema line), and NO SCHEDULER EXISTS —
     * `grep -rln StakeholderReport jobs/` finds no files. Nothing can ever
     * deliver a scheduled report.
     *
     * WHY THE FIELD IS NULLED AND LABELLED RATHER THAN FIXED OR REMOVED
     *
     * Building a cron parser plus a worker is a feature; deleting `status:
     * 'scheduled'` and the delivery fields is a breaking API change. Both are
     * product decisions (#2067, and #1931 is open on the identical pattern for
     * GeneratedReport), and an agent should not pick either.
     *
     * The CURRENT behaviour is worse than either outcome, though, and that
     * part is not a judgement call. A customer schedules a quarterly investor
     * report, reads a precise timestamp, and learns it was fiction one quarter
     * later — with no error, no log and no event to point at. That is #1900's
     * property exactly (`verificationEmailSent: true`): the reason that
     * incident was invisible rather than the reason it was wrong.
     *
     * Nothing in this repo or the frontend reads these fields — verified, the
     * only consumer was a test asserting `toBeDefined()` — so removal would be
     * safe. It is still the decision above, so the shape is kept and only the
     * false claim is withdrawn.
     */
    console.warn(
      `[#2067] Scheduled report ${report.reportId} stored, but NO SCHEDULER EXISTS — `
      + 'no recurring delivery will occur. See issue #2067.'
    );

    return {
      reportId: report.reportId,
      stakeholderId,
      schedule,
      status: 'scheduled',
      // Explicitly null rather than fabricated. A null reads as "not known";
      // a precise ISO string read as a promise.
      nextDeliveryAt: null,
      // Names the gap in the payload, so a caller need not read the issue to
      // discover the endpoint does not deliver.
      deliveryScheduled: false,
      deliveryUnavailableReason:
        'No delivery scheduler is implemented, so this report will not be sent '
        + 'automatically (issue #2067).'
    };
  }

  /**
   * Issue #2067: `_calculateNextDelivery(cronExpression)` was REMOVED here.
   *
   * It accepted a cron expression and ignored it, always returning the top of
   * the next hour. A function whose parameter cannot affect its output is a
   * trap for the next reader, who reasonably assumes the cron is honoured —
   * and the only test covering it asserted `toBeDefined()`, which passes for
   * any value and so certified the behaviour instead of checking it.
   *
   * Deleted rather than corrected: a real implementation needs a cron parser
   * AND a scheduler to consume it, which is the feature #2067 leaves to a
   * product decision. Leaving a plausible-looking stub is how the fabricated
   * timestamp survived in the first place.
   */
}

const instance = new StakeholderReportService();

// Expose for testing
instance._resetTablesEnsured = () => { tablesEnsured = false; };

module.exports = instance;
