/**
 * EquityGrant Service
 * Issue #77: Create Equity Grant Model and Workflow
 *
 * Business logic for equity grant operations including vesting calculations,
 * exercise validation, and template management.
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
// Issue #1800: the shared numeric coercion (#1779/#1784). ZeroDB returns
// numeric fields as STRINGS for real rows, and `+` on strings concatenates.
const { numericField } = require('../utils/numericField');

// Grant templates for common grant types
const GRANT_TEMPLATES = [
  {
    name: 'Standard ISO - 4 Year Vesting',
    description: 'Standard Incentive Stock Option with 4-year vesting and 1-year cliff',
    grantType: 'ISO',
    vestingSchedule: {
      vestingPeriodMonths: 48,
      cliffMonths: 12,
      vestingFrequency: 'monthly'
    },
    postTerminationExercisePeriodDays: 90
  },
  {
    name: 'Standard NSO - 4 Year Vesting',
    description: 'Standard Non-Qualified Stock Option with 4-year vesting and 1-year cliff',
    grantType: 'NSO',
    vestingSchedule: {
      vestingPeriodMonths: 48,
      cliffMonths: 12,
      vestingFrequency: 'monthly'
    },
    postTerminationExercisePeriodDays: 90
  },
  {
    name: 'Standard RSU - 4 Year Vesting',
    description: 'Standard Restricted Stock Unit with 4-year vesting and 1-year cliff',
    grantType: 'RSU',
    vestingSchedule: {
      vestingPeriodMonths: 48,
      cliffMonths: 12,
      vestingFrequency: 'quarterly'
    },
    postTerminationExercisePeriodDays: 0
  },
  {
    name: 'Accelerated ISO - 3 Year Vesting',
    description: 'Accelerated ISO with 3-year vesting and 6-month cliff',
    grantType: 'ISO',
    vestingSchedule: {
      vestingPeriodMonths: 36,
      cliffMonths: 6,
      vestingFrequency: 'monthly'
    },
    postTerminationExercisePeriodDays: 90
  },
  {
    name: 'Executive RSU - Quarterly Vesting',
    description: 'Executive RSU with quarterly vesting over 4 years, no cliff',
    grantType: 'RSU',
    vestingSchedule: {
      vestingPeriodMonths: 48,
      cliffMonths: 0,
      vestingFrequency: 'quarterly'
    },
    postTerminationExercisePeriodDays: 0
  },
  {
    name: 'Advisor NSO - 2 Year Vesting',
    description: 'Advisor NSO with 2-year monthly vesting and no cliff',
    grantType: 'NSO',
    vestingSchedule: {
      vestingPeriodMonths: 24,
      cliffMonths: 0,
      vestingFrequency: 'monthly'
    },
    postTerminationExercisePeriodDays: 90
  }
];

class EquityGrantService {
  /**
   * Calculate vested shares as of a specific date
   * @param {Object} grant - The equity grant object
   * @param {Date} asOfDate - Date to calculate vesting as of
   * @returns {Object} Vesting calculation result
   */
  calculateVestedShares(grant, asOfDate = new Date()) {
    const {
      vestingSchedule
    } = grant;

    /**
     * Issue #1800: coerced ONCE, at the top, so every return path below is a
     * number.
     *
     * Previously `numberOfShares` was destructured raw and returned verbatim
     * on three of the four paths, so this function's RETURN TYPE depended on
     * where in the vesting timeline the grant was:
     *
     *   no vestingSchedule   -> vestedShares   = "1000000"  string
     *   before cliff         -> unvestedShares = "1000000"  string
     *   fully vested         -> vestedShares   = "1000000"  string
     *   partially vested     -> vestedShares   = 500000     number (`*` coerces)
     *
     * No caller could tell which it was getting without checking. The two
     * in-repo consumers survive only because they happen to use coercing
     * operators (`Math.max(0, vested - exercised)` and `-`) — luck, not
     * design, and the next caller that writes `+` reintroduces #1772 a fifth
     * time. These values also reach the client verbatim via
     * `summary.grants[].vestedShares`.
     *
     * Fallback 0 here rather than `undefined`: unlike the summary totals
     * above, this function has no channel for reporting a bad row, and
     * `undefined` would propagate NaN into every percentage and date
     * calculation below it. The summary's `unreadableShareCounts` is where a
     * corrupt row is surfaced.
     */
    const numberOfShares = numericField(grant.numberOfShares);

    if (!vestingSchedule) {
      return {
        vestedShares: numberOfShares,
        vestedPercentage: 100,
        unvestedShares: 0
      };
    }

    const {
      vestingPeriodMonths,
      totalMonths,
      cliffMonths,
      vestingFrequency
    } = vestingSchedule;

    // vestingStartDate may be top-level on the grant or nested in vestingSchedule
    const startDate = new Date(grant.vestingStartDate || vestingSchedule.vestingStartDate || grant.grantDate);
    // Support both vestingPeriodMonths and totalMonths field names
    const effectiveVestingMonths = vestingPeriodMonths || totalMonths;
    const checkDate = new Date(asOfDate);

    // Calculate months elapsed
    const monthsElapsed = this._monthsBetween(startDate, checkDate);

    // Before cliff - no vesting
    if (monthsElapsed < cliffMonths) {
      return {
        vestedShares: 0,
        vestedPercentage: 0,
        unvestedShares: numberOfShares,
        monthsElapsed,
        monthsUntilNextVest: cliffMonths - monthsElapsed
      };
    }

    // After full vesting period
    if (monthsElapsed >= effectiveVestingMonths) {
      return {
        vestedShares: numberOfShares,
        vestedPercentage: 100,
        unvestedShares: 0,
        monthsElapsed,
        fullyVested: true
      };
    }

    // Calculate vested amount based on frequency
    let vestedMonths;
    switch (vestingFrequency) {
      case 'quarterly':
        vestedMonths = Math.floor(monthsElapsed / 3) * 3;
        break;
      case 'annually':
        vestedMonths = Math.floor(monthsElapsed / 12) * 12;
        break;
      case 'monthly':
      default:
        vestedMonths = monthsElapsed;
    }

    const vestedPercentage = (vestedMonths / effectiveVestingMonths) * 100;
    const vestedShares = Math.floor((vestedMonths / effectiveVestingMonths) * numberOfShares);

    return {
      vestedShares,
      vestedPercentage: Math.round(vestedPercentage * 100) / 100,
      unvestedShares: numberOfShares - vestedShares,
      monthsElapsed,
      monthsUntilFullVesting: effectiveVestingMonths - monthsElapsed
    };
  }

  /**
   * Calculate exercisable shares (vested minus already exercised)
   * @param {Object} grant - The equity grant object
   * @param {Date} asOfDate - Date to calculate as of
   * @returns {Object} Exercisable shares calculation
   */
  calculateExercisableShares(grant, asOfDate = new Date()) {
    if (grant.status !== 'active') {
      return {
        exercisableShares: 0,
        totalVested: 0,
        alreadyExercised: grant.exercisedShares || 0,
        reason: 'Grant is not active'
      };
    }

    const vestingResult = this.calculateVestedShares(grant, asOfDate);
    const exercisedShares = grant.exercisedShares || 0;
    const exercisableShares = Math.max(0, vestingResult.vestedShares - exercisedShares);

    return {
      exercisableShares,
      totalVested: vestingResult.vestedShares,
      alreadyExercised: exercisedShares,
      vestedPercentage: vestingResult.vestedPercentage
    };
  }

  /**
   * Generate a unique grant ID
   * @returns {string} Unique grant ID
   */
  generateGrantId() {
    const timestamp = Date.now().toString(36).toUpperCase();
    const random = uuidv4().split('-')[0].toUpperCase();
    return `GRANT-${timestamp}-${random}`;
  }

  /**
   * Validate an exercise request
   * @param {Object} grant - The grant to exercise
   * @param {number} sharesToExercise - Number of shares to exercise
   * @param {Date} exerciseDate - Date of exercise
   * @returns {Object} Validation result
   */
  validateExercise(grant, sharesToExercise, exerciseDate = new Date()) {
    const errors = [];

    // Check grant status
    if (grant.status !== 'active') {
      errors.push('Grant is not active');
    }

    // Check expiration
    if (grant.expirationDate && new Date(grant.expirationDate) < exerciseDate) {
      errors.push('Grant has expired');
    }

    // Check termination
    if (grant.terminationDate) {
      /**
       * Issue #2113: TWO defects at one expression, in the only guard blocking
       * exercise of a terminated employee's options.
       *
       * It read:
       *
       *     exerciseDeadline.setDate(
       *       exerciseDeadline.getDate() + (grant.postTerminationExercisePeriodDays || 90)
       *     );
       *
       * DEFECT 1 — CONCATENATION. The field is declared `{ type: 'number',
       * default: 90 }` (models/EquityGrant.js:80), but the ZeroDB base model
       * applies neither declared types nor defaults (#1189) and real rows
       * return numerics as STRINGS (#1220). `getDate()` is a number, so `+`
       * concatenated — and `setDate` happily parses the resulting numeric
       * string as a day-of-month offset:
       *
       *   term 2026-03-10, stored '90'   10 + '90' = "1090"
       *     deadline 2028-11-15   correct 2026-06-08    2.4 years late
       *   term 2026-03-01, stored '90'    1 + '90' = "190"
       *     deadline 2033-12-31   correct 2026-05-29    7.8 years late
       *
       * The error depended on the DAY OF MONTH of termination, so it is not a
       * constant offset that would show up in a single worked example.
       *
       * DEFECT 2 — `|| 90` IS A TRUTHINESS GUARD. A 0-day window is real: the
       * templates at the top of this file set it twice (:48, :70). But '0' is
       * truthy, so it passed the `||` and then concatenated to "100" — leaving
       * a grant meant to expire AT termination exercisable for 80 more days.
       *
       * The two interact: with a genuine NUMBER 90 the old code was correct, so
       * neither defect is visible to a fixture that uses numbers.
       *
       * THIRD SITE of this family, and the one a sweep for the first two could
       * not match because it uses `setDate` rather than `setMonth` — #2069
       * (vestingCalculatorService) and #2046 (equityPlanReportService).
       *
       * WHY NOT `numericField(x, 90)` ON ITS OWN — the #1973 trap. That helper's
       * fallback fires only when `Number(value)` is NON-finite, and
       * `Number(null)`, `Number('')` and `Number([])` are all 0 and finite. So
       * an absent field would collapse to a 0-day window, closing it at
       * termination for every grant whose row omits the field. That REFUSES
       * legitimate exercises — a worse bug than the one being fixed, and the
       * opposite direction, which is the trap #1973 catalogues.
       *
       * And 0 is simultaneously the legitimate stored value, so absence and
       * zero genuinely have to be DISTINGUISHED rather than conflated. Hence an
       * explicit presence check before coercion rather than any `||` or
       * fallback idiom: present-and-numeric is honoured (0 included), and
       * anything else — absent, null, '', non-numeric text, NaN — takes the
       * documented 90-day default.
       */
      const DEFAULT_POST_TERMINATION_DAYS = 90;
      const storedDays = grant.postTerminationExercisePeriodDays;
      const parsedDays = Number(storedDays);
      const windowDays =
        storedDays !== undefined
        && storedDays !== null
        && storedDays !== ''
        && Number.isFinite(parsedDays)
          ? parsedDays
          : DEFAULT_POST_TERMINATION_DAYS;

      const terminationDate = new Date(grant.terminationDate);
      const exerciseDeadline = new Date(terminationDate);
      // Both operands are numbers now, so this is addition rather than
      // concatenation and `setDate` receives a real day offset.
      exerciseDeadline.setDate(exerciseDeadline.getDate() + windowDays);

      if (exerciseDate > exerciseDeadline) {
        errors.push('Post-termination exercise period has expired');
      }
    }

    /**
     * Issue #1816: the requested amount is coerced BEFORE it is compared.
     *
     * `validateExercise(grant, 'abc')` returned `{ valid: true, errors: [] }`.
     * A relational comparison against non-numeric text is `false` in BOTH
     * directions, so `'abc' <= 0` is false and the value did not pass the
     * positivity check — it ESCAPED it. The guard that exists to refuse a
     * non-positive amount refused nothing.
     *
     * Scoped precisely, because the neighbouring cases were already fine and a
     * fix should not be credited with more than it did:
     *
     *     'abc'       <= 0  false   -> was ALLOWED  (the gap)
     *     NaN         <= 0  false   -> was ALLOWED  (the gap)
     *     undefined   <= 0  false   -> was ALLOWED  (the gap)
     *     ''          <= 0  true    -> already refused ('' coerces to 0)
     *     '-5'        <= 0  true    -> already refused
     *     null        <= 0  true    -> already refused
     *     '500000'    <= 0  false   -> correctly allowed
     *
     * So this is non-numeric text, NaN and undefined specifically — not
     * strings generally. `NaN` and `undefined` are not in #1816's table; found
     * by enumerating rather than trusting the listed cases.
     *
     * `numericField` maps all three to 0, which the EXISTING `<= 0` check then
     * refuses. That is deliberately preferred to adding a second
     * `Number.isFinite` guard: one guard that works beats two that overlap.
     *
     * The ceiling comparison is coerced too, as DEFENCE IN DEPTH rather than a
     * fix. #1816 initially read it as lexicographic and then correctly
     * retracted that: relational operators coerce when one operand is a
     * number, and `exercisable.exercisableShares` is a number, so the check
     * was always sound. Coercing the other side means a later refactor that
     * changes which side is derived cannot quietly make it lexicographic.
     */
    const requested = numericField(sharesToExercise);

    // Check exercisable amount
    const exercisable = this.calculateExercisableShares(grant, exerciseDate);
    if (requested > numericField(exercisable.exercisableShares)) {
      errors.push('Requested shares exceed exercisable amount');
    }

    // Check positive amount
    if (requested <= 0) {
      errors.push('Must exercise a positive number of shares');
    }

    return {
      valid: errors.length === 0,
      errors,
      exercisableShares: exercisable.exercisableShares,
      // #1816: the amount actually VALIDATED, not the raw input. Echoing
      // `'abc'` back beside a verdict computed from 0 made the response
      // disagree with the decision it reported.
      requestedShares: requested
    };
  }

  /**
   * Get summary of all grants for an employee, within one company.
   *
   * Issue #913 follow-up: this queried `{ employeeId }` alone. `employeeId` is
   * a caller-supplied opaque string, not a scoped reference — nothing stops two
   * companies using the same identifier, and an attacker needs only to guess
   * one rather than find an existing collision.
   *
   * `companyId` is REQUIRED and throws when absent, rather than being an
   * optional filter applied when present. An optional scope argument silently
   * reverts to the unconstrained cross-tenant query at any call site that
   * forgets it, which is the exact shape of the bug being fixed here — the
   * controller forgot it for as long as this method allowed it.
   *
   * @param {string} employeeId - Employee ID
   * @param {string} companyId - Company scope; required
   * @returns {Object} Grant summary
   */
  async getGrantSummary(employeeId, companyId) {
    if (!companyId) {
      throw new Error('getGrantSummary requires a companyId scope');
    }

    const grants = await databaseAdapter.find('EquityGrant', { companyId, employeeId });

    if (!grants || grants.length === 0) {
      return {
        totalGrants: 0,
        totalShares: 0,
        totalExercised: 0,
        totalUnexercised: 0,
        grantsByType: {},
        grantsByStatus: {}
      };
    }

    const summary = {
      totalGrants: grants.length,
      totalShares: 0,
      totalExercised: 0,
      totalUnexercised: 0,
      grantsByType: {},
      grantsByStatus: {},
      grants: []
    };

    /**
     * Issue #1800: every share count is coerced BEFORE it is accumulated.
     *
     * `+=` on a string concatenates. ZeroDB returns `numberOfShares` as a
     * STRING for real rows (measured on live data in #1220), so two grants of
     * 1,000,000 and 4,000,000 summed to `"010000004000000"` instead of
     * 5,000,000 — the leading "0" being the initialiser.
     *
     * WHY THIS WAS WORSE THAN #1772's VERSION OF THE SAME BUG. The
     * concatenated string did not stay visibly a string:
     *
     *     summary.totalUnexercised = summary.totalShares - summary.totalExercised;
     *
     * `-` coerces, so the garbage was LAUNDERED into a clean, finite,
     * plausible-looking number — 10,000,004,000,000 for an employee who holds
     * 5,000,000. No quotes, no NaN, nothing in the response to suggest it is
     * wrong, on the endpoint that tells an employee what they own.
     *
     * THE FALLBACK IS NOT UNIFORM, and that is deliberate (#1800 raised it).
     *
     * `exercisedShares` absent genuinely means none exercised, so 0 is right.
     *
     * `numberOfShares` absent is a CORRUPT ROW, and neither obvious option is
     * acceptable on its own — measured, not reasoned about:
     *
     *   fallback 0          -> the grant contributes nothing and the employee
     *                          is quietly undercounted.
     *   fallback undefined  -> the whole total becomes NaN, destroying every
     *                          GOOD grant's contribution too.
     *
     * So: coerce to 0 so the arithmetic stays sound for the grants that are
     * fine, AND report the bad rows explicitly in `unreadableShareCounts`. A
     * consumer can then distinguish "you hold 0" from "we could not read one
     * of your grants", which is the distinction the silent-0 option destroys.
     *
     * The model cannot catch this upstream: `models/EquityGrant.js` declares
     * `numberOfShares: { type: 'number', required: true }` but ZeroDB does not
     * enforce declared types (#1189), and its own guard is
     * `data.numberOfShares < 1` — under which `'1000000' < 1` is false (a
     * string passes) and `undefined < 1` is false (an absent value passes).
     */
    summary.unreadableShareCounts = [];

    for (const grant of grants) {
      // `undefined` as the fallback distinguishes "could not read it" from a
      // legitimate zero, which `numericField(x)` alone cannot express.
      const shares = numericField(grant.numberOfShares, undefined);
      if (shares === undefined) {
        summary.unreadableShareCounts.push(grant.grantId || grant.row_id || null);
      }
      const countableShares = shares === undefined ? 0 : shares;

      summary.totalShares += countableShares;
      summary.totalExercised += numericField(grant.exercisedShares);

      // Group by type
      if (!summary.grantsByType[grant.grantType]) {
        summary.grantsByType[grant.grantType] = {
          count: 0,
          totalShares: 0
        };
      }
      summary.grantsByType[grant.grantType].count++;
      summary.grantsByType[grant.grantType].totalShares += countableShares;

      // Group by status
      if (!summary.grantsByStatus[grant.status]) {
        summary.grantsByStatus[grant.status] = {
          count: 0,
          totalShares: 0
        };
      }
      summary.grantsByStatus[grant.status].count++;
      summary.grantsByStatus[grant.status].totalShares += countableShares;

      // Calculate vested for each grant
      const vesting = this.calculateVestedShares(grant);
      summary.grants.push({
        grantId: grant.grantId,
        grantType: grant.grantType,
        status: grant.status,
        // #1800: numbers, not whatever the row happened to hold. These are
        // returned to the client verbatim, so a string here means the UI is
        // doing the arithmetic on a string instead — the same bug one layer
        // out, where it is harder to find.
        numberOfShares: shares === undefined ? null : shares,
        exercisedShares: numericField(grant.exercisedShares),
        vestedShares: vesting.vestedShares,
        vestedPercentage: vesting.vestedPercentage
      });
    }

    summary.totalUnexercised = summary.totalShares - summary.totalExercised;

    return summary;
  }

  /**
   * Issue #2265: resolve the id-shapes a logged-in employee's grants link to.
   *
   * #2259 added per-employee scoping to the equity-grants LIST, but keyed the
   * self-match on the caller's `userId`. Grants do not carry a userId — the
   * model's person field is `employeeId`, and `employeeId` holds the
   * STAKEHOLDER id (#687), in any of the three shapes the row happens to carry:
   * `stakeholderId`, `_id`, or `row_id` (#1064/#1784). A `user_…` id equals
   * none of them, so the self-filter matched nothing and an employee saw ZERO of
   * their own grants.
   *
   * The correct linkage is the one employeeSelfServiceController already uses
   * for GET /api/v1/me/equity (#1173/#1380): resolve the caller to their OWN
   * stakeholder record by email within their OWN company, then collect every id
   * shape that record carries. This returns the SET of shapes rather than one
   * per stakeholder, because the GRANT may reference any of the three and we do
   * not control which the row stored.
   *
   * Company scope is a PRECONDITION, not one filter term among several (#970/
   * #1033): a caller with no company gets an empty set rather than a cross-tenant
   * match. Email is re-asserted in JS because ZeroDB substring-matches string
   * fields (#979) and `find()` has no exact-match post-filter (#875) — otherwise
   * `bo@acme.com` would resolve to `turbo@acme.com.au`'s stakeholder.
   *
   * @param {string} email - the caller's own email, from their JWT
   * @param {string} companyId - the caller's own company, from their JWT
   * @returns {Promise<Set<string>>} every id-shape of the caller's stakeholders
   */
  async resolveEmployeeStakeholderIdShapes(email, companyId) {
    const shapes = new Set();
    if (!email || !companyId) return shapes;

    let stakeholders = [];
    try {
      stakeholders = await databaseAdapter.find('Stakeholder', { email, companyId });
    } catch (error) {
      // Resolution failure must not crash the list read, and must not widen
      // access: an empty set means "no own grants matched", which is the safe
      // direction for an isolation-critical filter.
      console.error('[equityGrant #2265] stakeholder resolution failed:', error.message);
      return shapes;
    }

    const wantEmail = String(email).toLowerCase();
    for (const s of (Array.isArray(stakeholders) ? stakeholders : [])) {
      if (!s) continue;
      // Exact company AND exact email, re-asserted against ZeroDB's substring
      // matching (#979/#875) BEFORE any id shape is admitted — so the broader
      // id matching below never widens a cross-tenant or wrong-user leak.
      if (String(s.companyId ?? '') !== String(companyId)) continue;
      if (String(s.email ?? '').toLowerCase() !== wantEmail) continue;
      for (const idShape of [s.stakeholderId, s._id, s.row_id]) {
        if (idShape === undefined || idShape === null || idShape === '') continue;
        shapes.add(String(idShape));
      }
    }
    return shapes;
  }

  /**
   * Issue #2265: keep only the grants that belong to the caller, given the set
   * of their stakeholder id-shapes (from resolveEmployeeStakeholderIdShapes).
   *
   * A grant belongs to the caller when its person reference matches ANY of those
   * shapes. The reference lives in `employeeId` on real rows, but `row_id`,
   * `stakeholderId` and `userId` are checked too so the match survives the
   * id-shape family (#1064/#1784) and any legacy userId-keyed row #2259's
   * fixture assumed. Deny on indeterminate ownership (#970/#1178): a grant whose
   * reference matches no shape — including one carrying no person field at all —
   * is withheld, which is what keeps an employee from seeing another employee's
   * grants or an unassigned row.
   *
   * @param {Array} grants - grants already scoped to the caller's company
   * @param {Set<string>} idShapes - the caller's stakeholder id-shapes
   * @returns {Array} only the caller's own grants
   */
  filterGrantsForEmployee(grants, idShapes) {
    const rows = Array.isArray(grants) ? grants : [];
    if (!(idShapes instanceof Set) || idShapes.size === 0) return [];
    return rows.filter((g) => {
      if (!g) return false;
      for (const ref of [g.employeeId, g.row_id, g.stakeholderId, g.userId]) {
        if (ref === undefined || ref === null || ref === '') continue;
        if (idShapes.has(String(ref))) return true;
      }
      return false;
    });
  }

  /**
   * Get all available grant templates
   * @returns {Array} List of grant templates
   */
  getGrantTemplates() {
    return GRANT_TEMPLATES;
  }

  /**
   * Apply a template to grant data
   * @param {string} templateName - Name of the template
   * @param {Object} grantData - Base grant data
   * @returns {Object} Grant data with template applied
   */
  applyTemplate(templateName, grantData) {
    const template = GRANT_TEMPLATES.find(t => t.name === templateName);

    if (!template) {
      throw new Error('Template not found');
    }

    const grantDate = grantData.grantDate ? new Date(grantData.grantDate) : new Date();

    return {
      ...grantData,
      grantId: grantData.grantId || this.generateGrantId(),
      grantType: template.grantType,
      vestingSchedule: {
        ...template.vestingSchedule,
        vestingStartDate: grantDate
      },
      postTerminationExercisePeriodDays: template.postTerminationExercisePeriodDays,
      status: 'pending'
    };
  }

  /**
   * Calculate total equity value
   * @param {Object} grant - The grant object
   * @param {number} currentPrice - Current share price
   * @returns {Object} Value calculation
   */
  calculateTotalEquityValue(grant, currentPrice) {
    /**
     * Issue #1800: coerced inputs, and a coerced `strikePrice` in the payload.
     *
     * The arithmetic here was already correct by accident — `-` and `*` both
     * coerce, so string operands produced right answers. But `strikePrice` was
     * returned RAW, so a stored `"0.50"` reached the client as a string inside
     * an otherwise all-numeric response. A consumer summing or comparing it
     * gets #1772 one layer out, where it is harder to find.
     *
     * `currentPrice` is coerced too: it is a caller-supplied argument rather
     * than a stored field, and a missing one previously turned every figure
     * here into NaN silently.
     */
    const shares = numericField(grant.numberOfShares);
    const strikePrice = numericField(grant.strikePrice);
    const price = numericField(currentPrice);

    const remainingShares = shares - numericField(grant.exercisedShares);
    const totalValue = remainingShares * price;
    const exerciseCost = remainingShares * strikePrice;
    const netValue = totalValue - exerciseCost;
    const spreadPerShare = price - strikePrice;

    return {
      remainingShares,
      currentPrice: price,
      strikePrice,
      totalValue,
      exerciseCost,
      netValue,
      spreadPerShare,
      inTheMoney: spreadPerShare > 0
    };
  }

  /**
   * Calculate months between two dates
   * @private
   */
  _monthsBetween(startDate, endDate) {
    const start = new Date(startDate);
    const end = new Date(endDate);

    let months = (end.getFullYear() - start.getFullYear()) * 12;
    months += end.getMonth() - start.getMonth();

    // Adjust for partial months
    if (end.getDate() < start.getDate()) {
      months--;
    }

    return Math.max(0, months);
  }
}

module.exports = new EquityGrantService();
