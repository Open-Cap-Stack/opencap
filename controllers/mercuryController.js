/**
 * Mercury Controller
 * Issues #671, #672, #673: Mercury banking integration
 * Issues #674, #679: SAFE funding verification + Mercury snapshots
 *
 * Endpoints:
 * - GET  /status          — Mercury connection status
 * - GET  /accounts        — List connected Mercury bank accounts
 * - GET  /balance         — Aggregated balance, 30-day burn rate, runway months
 * - POST /verify-funding  — Verify SAFE funding via Mercury wire transactions
 * - POST /snapshots       — Create a Mercury balance snapshot
 */

const mercuryService = require('../services/mercuryService');
const zerodbService = require('../services/zerodbService');
const SAFE = require('../models/SAFE');
const { errorResponse } = require('../middleware/errorResponse');
// Issue #1987: Mercury's JSON is passed through untouched, so a transaction
// amount can arrive as a string. Used only on those third-party/stored values —
// the request-body `amount`/`tolerance` are VALIDATED at the boundary instead,
// never coerced; see parseMoneyInput.
const { numericField } = require('../utils/numericField');
const {
  isCompanyScopeSatisfied,
  resolveTargetCompanyId,
} = require('../middleware/companyScope');

/**
 * Issue #1066: scope note, because a file-level grep is misleading here.
 *
 * getAccounts, getBalance, getActivityFeed and getFinancialSummary pass
 * req.user.userId to mercuryService, which resolves THAT USER's own stored
 * banking credential. They are scoped by user identity, not company — the
 * correct model for a personal banking integration. Adding a company check to
 * them would break legitimate access rather than tighten anything.
 *
 * So "zero ownership primitives in this file" is true but does not mean five
 * handlers are vulnerable; it means two are. Same shape as #1007's SPV.js
 * lesson, where a grep said "no company check" about guards answering a
 * different question. Recorded so nobody later "completes" this fix by scoping
 * the Mercury reads.
 */

const MERCURY_SNAPSHOTS_TABLE = 'mercury_snapshots';

/**
 * GET /status
 * Check whether Mercury banking is connected for the authenticated user.
 */
exports.getStatus = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const status = await mercuryService.getConnectionStatus(userId);

    res.status(200).json({
      mercury: status,
    });
  } catch (error) {
    console.error('Mercury status check failed:', error.message);
    errorResponse(res, 500, 'Failed to check Mercury connection status', error);
  }
};

/**
 * GET /accounts
 * List all Mercury bank accounts for the authenticated user.
 */
exports.getAccounts = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const result = await mercuryService.getAccounts(userId);

    res.status(200).json(result);
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected — please connect via OAuth first');
    }
    console.error('Mercury accounts fetch failed:', error.message);
    errorResponse(res, 500, 'Failed to fetch Mercury accounts', error);
  }
};

/**
 * GET /balance
 * Returns aggregated balance across all Mercury accounts,
 * 30-day burn rate (sum of outflows), and estimated runway in months.
 */
exports.getBalance = async (req, res) => {
  try {
    const userId = req.user?.userId;

    // Fetch all accounts
    const { accounts } = await mercuryService.getAccounts(userId);
    const totalBalance = accounts.reduce((sum, a) => sum + (a.currentBalance || 0), 0);

    // Calculate 30-day burn rate across all accounts
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    let totalOutflows = 0;

    for (const account of accounts) {
      try {
        const { transactions } = await mercuryService.getTransactions(userId, {
          accountId: account.id,
          start: thirtyDaysAgo,
        });

        const outflows = (transactions || [])
          .filter((txn) => txn.amount < 0)
          .reduce((sum, txn) => sum + Math.abs(txn.amount), 0);

        totalOutflows += outflows;
      } catch (txnErr) {
        // If we can't fetch transactions for one account, continue
        console.error(`Failed to fetch transactions for account ${account.id}:`, txnErr.message);
      }
    }

    const burnRate30d = totalOutflows;
    const runwayMonths = burnRate30d > 0
      ? Math.round((totalBalance / burnRate30d) * 10) / 10
      : null; // null = infinite runway (no outflows)

    res.status(200).json({
      totalBalance,
      burnRate30d,
      runwayMonths,
      accounts: accounts.map((a) => ({
        id: a.id,
        name: a.name,
        currentBalance: a.currentBalance,
      })),
    });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected — please connect via OAuth first');
    }
    console.error('Mercury balance fetch failed:', error.message);
    errorResponse(res, 500, 'Failed to fetch Mercury balance', error);
  }
};

// ── GET /activity — transaction activity feed (#677) ──────────────────────

/**
 * GET /activity
 * Returns recent transactions formatted as activity feed items.
 * Query params: limit (default 25), offset (default 0), startDate, endDate
 */
exports.getActivityFeed = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const limit = parseInt(req.query.limit, 10) || 25;
    const offset = parseInt(req.query.offset, 10) || 0;
    const { startDate, endDate } = req.query;

    // Fetch all accounts
    const { accounts } = await mercuryService.getAccounts(userId);

    let allTransactions = [];
    for (const account of (accounts || [])) {
      try {
        const queryParams = {};
        if (startDate) queryParams.start = startDate;
        if (endDate) queryParams.end = endDate;

        const { transactions } = await mercuryService.getTransactions(userId, {
          accountId: account.id,
          ...queryParams,
        });

        // Tag each transaction with account info
        for (const txn of (transactions || [])) {
          allTransactions.push({
            ...txn,
            _accountId: account.id,
            _accountName: account.name,
          });
        }
      } catch (txnErr) {
        console.error(`Failed to fetch transactions for account ${account.id}:`, txnErr.message);
      }
    }

    // Sort by date descending
    allTransactions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    // Apply pagination
    const paginated = allTransactions.slice(offset, offset + limit);

    // Format as activity feed items
    const items = paginated.map((txn) => ({
      id: txn.id,
      type: txn.kind || 'transaction',
      amount: txn.amount,
      direction: txn.amount >= 0 ? 'credit' : 'debit',
      description: txn.note || txn.bankDescription || txn.counterpartyName || 'Transaction',
      counterparty: txn.counterpartyName || null,
      date: txn.createdAt,
      status: txn.status || 'completed',
      accountId: txn._accountId,
      accountName: txn._accountName,
    }));

    res.status(200).json({
      items,
      total: allTransactions.length,
      limit,
      offset,
    });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury activity feed failed:', error.message);
    errorResponse(res, 500, 'Failed to fetch Mercury activity feed', error);
  }
};

// ── GET /financial-summary — auto-populate investor update template (#676) ─

/**
 * GET /financial-summary
 * Returns financial metrics for investor update templates.
 * Calculates burn rate, runway, revenue, expenses from Mercury data.
 */
exports.getFinancialSummary = async (req, res) => {
  try {
    const userId = req.user?.userId;

    // Fetch all accounts
    const { accounts } = await mercuryService.getAccounts(userId);
    const totalBalance = accounts.reduce((sum, a) => sum + (a.currentBalance || 0), 0);

    // Calculate 30-day metrics across all accounts
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    let totalInflows = 0;
    let totalOutflows = 0;

    for (const account of accounts) {
      try {
        const { transactions } = await mercuryService.getTransactions(userId, {
          accountId: account.id,
          start: thirtyDaysAgo,
        });

        for (const txn of (transactions || [])) {
          if (txn.amount >= 0) {
            totalInflows += txn.amount;
          } else {
            totalOutflows += Math.abs(txn.amount);
          }
        }
      } catch (txnErr) {
        console.error(`Failed to fetch transactions for account ${account.id}:`, txnErr.message);
      }
    }

    const burnRate30d = totalOutflows;
    const monthlyRevenue = totalInflows;
    const monthlyExpenses = totalOutflows;
    const runwayMonths = burnRate30d > 0
      ? Math.round((totalBalance / burnRate30d) * 10) / 10
      : null;

    res.status(200).json({
      totalBalance,
      burnRate30d,
      runwayMonths,
      monthlyRevenue,
      monthlyExpenses,
      cashOnHand: totalBalance,
      lastUpdated: new Date().toISOString(),
    });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury financial summary failed:', error.message);
    errorResponse(res, 500, 'Failed to generate financial summary', error);
  }
};

// ── mercury_snapshots table seeding (#679) ─────────────────────────────────

/**
 * Ensure the mercury_snapshots table exists in ZeroDB.
 * Called at app startup (same pattern as reconstruction_jobs in app.js).
 */
exports.ensureMercurySnapshotsTable = async function ensureMercurySnapshotsTable() {
  try {
    await zerodbService.createTable(MERCURY_SNAPSHOTS_TABLE, {
      fields: {
        companyId: { type: 'string' },
        accountId: { type: 'string' },
        accountName: { type: 'string' },
        balance: { type: 'number' },
        currency: { type: 'string' },
        snapshotAt: { type: 'string' },
        burnRate30d: { type: 'number' },
        runwayMonths: { type: 'number' },
      },
    });
  } catch (err) {
    const detail = err.response?.data?.detail || '';
    const alreadyExists =
      err.response?.status === 409 ||
      err.message?.includes('already exist') ||
      detail.includes('UniqueViolation') ||
      detail.includes('already exists');

    if (!alreadyExists) {
      console.warn(`Could not pre-create table "${MERCURY_SNAPSHOTS_TABLE}": ${err.message}`);
    }
  }
};

// ── POST /verify-funding (#674) ────────────────────────────────────────────

/**
 * Resolve a SAFE by safeId first, then fall back to _id.
 * Mirrors the pattern in controllers/safeController.js.
 */
async function resolveSafe(id) {
  let safe = await SAFE.findOne({ safeId: id });
  if (!safe) safe = await SAFE.findOne({ _id: id });
  return safe;
}

/**
 * POST /verify-funding
 * Verify that a SAFE's investment amount was received via Mercury wire transfer.
 *
 * Body: { safeId, amount, tolerance?: 1 }
 *
 * Logic:
 * 1. Look up the SAFE by safeId
 * 2. Search Mercury for incoming wires matching amount +/- tolerance in last 30 days
 * 3. If match found: transition SAFE to 'funded', store fundingVerification object
 * 4. If no match: return verified:false
 */
/**
 * Issue #1987: parse a request-body money/tolerance value, or report why not.
 *
 * REJECTING RATHER THAN COERCING IS THE POINT. `utils/numericField.js` exists
 * for exactly this coercion, and its own docblock rules it out here: "do not use
 * it to paper over a field that should have been validated at the boundary — it
 * is a read-side adaptation to a store that does not enforce types". Running
 * `amount: 'abc'` through it yields 0, and this endpoint would then hunt for a
 * $0 wire; if one matched, a real SAFE would be marked funded on it. A confident
 * wrong number is worse than the concatenation this replaces.
 *
 * Arrays and objects are refused explicitly because `Number([250000])` is 250000
 * and `Number([])` is 0 — JS coercion makes a container look like a scalar, which
 * is how a `{$gt:0}`-shaped body reaches arithmetic in the first place.
 */
function parseMoneyInput(value, label, { allowZero = false } = {}) {
  if (value === undefined || value === null || value === '') {
    return { error: `${label} is required` };
  }
  if (typeof value === 'object') {
    return { error: `${label} must be a number` };
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return { error: `${label} must be a finite number` };
  }
  if (n < 0 || (!allowZero && n === 0)) {
    return { error: `${label} must be a positive number` };
  }
  return { value: n };
}

exports.verifyFunding = async (req, res) => {
  const { safeId } = req.body;

  // Validate required fields
  if (!safeId) {
    return res.status(400).json({ success: false, error: 'safeId is required' });
  }

  /**
   * Issue #1987: `amount` and `tolerance` are parsed to real numbers HERE,
   * before any arithmetic. The band below was built as `amount + tolerance`
   * on these raw body values, and `+` with a string operand CONCATENATES:
   *
   *   {"amount":"250000","tolerance":1}  -> maxAmount "2500001"
   *   {"amount":250000,"tolerance":"1"}  -> maxAmount "2500001"
   *
   * Both spellings turn a ±$1 window into a $2,250,002-wide one. The defect is
   * two-sided — either operand alone reproduces it — so coercing only `amount`
   * would have left half of it live.
   *
   * `minAmount` used `-`, which coerces, so the FLOOR was always correct. That
   * asymmetry is why this survived review: the band reads as sane from the side
   * a reviewer checks first.
   *
   * A zero `tolerance` is legitimate (an exact-amount match), so only `amount`
   * requires a positive value.
   */
  const parsedAmount = parseMoneyInput(req.body.amount, 'amount');
  if (parsedAmount.error) {
    return res.status(400).json({ success: false, error: parsedAmount.error });
  }
  const parsedTolerance = req.body.tolerance === undefined
    ? { value: 1 }
    : parseMoneyInput(req.body.tolerance, 'tolerance', { allowZero: true });
  if (parsedTolerance.error) {
    return res.status(400).json({ success: false, error: parsedTolerance.error });
  }

  const amount = parsedAmount.value;
  const tolerance = parsedTolerance.value;

  // Resolve the SAFE
  let safe;
  try {
    safe = await resolveSafe(safeId);
  } catch (err) {
    return res.status(500).json({ success: false, error: `Failed to look up SAFE: ${err.message}` });
  }

  if (!safe) {
    return res.status(404).json({ success: false, error: 'SAFE not found' });
  }

  // Issue #1066: resolveSafe resolves by a client-supplied safeId with no
  // company comparison, and this handler then writes Mercury transaction
  // details onto the SAFE and transitions its status to 'funded'. So a caller
  // who knew or guessed another company's safeId marked THAT company's SAFE as
  // funded against their own Mercury transactions — a cross-tenant financial
  // state write on the instrument governing when equity converts, which the
  // affected company would not notice until a cap-table or 409A review
  // disagreed with reality.
  //
  // 404 rather than 403 so safeIds cannot be enumerated. SAFEs declare
  // companyId as required (models/SAFE.js:15); isCompanyScopeSatisfied is used
  // so #970's alias handling and the platform-role exemption are inherited
  // rather than reimplemented (#984).
  if (!isCompanyScopeSatisfied(safe, req.user)) {
    return res.status(404).json({ success: false, error: 'SAFE not found' });
  }

  // Search Mercury for matching transactions
  let matchingTxns;
  try {
    const userId = req.user?.userId || req.user?._id;
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    matchingTxns = await mercuryService.searchTransactions({
      userId,
      minAmount: amount - tolerance,
      maxAmount: amount + tolerance,
      direction: 'credit',
      since: thirtyDaysAgo,
    });
  } catch (err) {
    console.error('Mercury API call failed during funding verification:', err.message);
    return res.status(502).json({
      success: false,
      error: `Mercury API error: ${err.message}`,
    });
  }

  // No matching transaction found
  if (!matchingTxns || matchingTxns.length === 0) {
    return res.status(200).json({
      success: true,
      data: {
        verified: false,
        safeId: safe.safeId,
        message: 'No matching wire found in the last 30 days',
      },
    });
  }

  /**
   * Issue #1987: the CLOSEST wire to the requested amount, not whichever the
   * iteration reached first.
   *
   * `searchTransactions` walks accounts then transactions and pushes in arrival
   * order, and this used to take `matchingTxns[0]`. With the tight band restored
   * above that is usually harmless — but it is the step that turned a wide band
   * into a WRONG PERSISTED RECORD rather than merely a noisy search: the chosen
   * transaction's id and amount are written into `fundingVerification`, the
   * audit record for why this SAFE is funded, and `funded` is the sole
   * precondition `validTransitions` allows for `converted`. An unrelated $2M
   * Series A wire could therefore be attested as having funded a $250K SAFE.
   *
   * Ranked on `Math.abs`, so a credit recorded with either sign convention
   * ranks by magnitude, and through `numericField` because Mercury's JSON is
   * passed through untouched — a string amount must not sort lexicographically.
   * This is a STORED/third-party value being read, which is what numericField is
   * for; the request-body validation above is a different job, done differently.
   */
  const bestMatch = matchingTxns.reduce((closest, txn) => {
    const distance = Math.abs(Math.abs(numericField(txn.amount)) - amount);
    const closestDistance = Math.abs(Math.abs(numericField(closest.amount)) - amount);
    return distance < closestDistance ? txn : closest;
  }, matchingTxns[0]);
  const fundingVerification = {
    method: 'mercury_auto',
    mercuryTransactionId: bestMatch.id,
    verifiedAt: new Date().toISOString(),
    // Issue #1987: coerced, so a string Mercury amount is recorded as a number
    // rather than persisted into the audit record as "250000".
    verifiedAmount: Math.abs(numericField(bestMatch.amount)),
    wireDate: bestMatch.createdAt,
  };

  // Attempt to transition SAFE status to 'funded' if valid
  const canTransition = SAFE.canTransitionTo(safe.status, 'funded');
  let statusUpdated = false;

  // Issue #1350: the status flip and the evidence for it used to be TWO writes
  // — `transitionTo` to 'funded', then a separate `updateOne` carrying
  // `fundingVerification`. Anything landing in between (a crash, a restart, a
  // transient ZeroDB error on the second call, a concurrent SAFE mutation) left
  // the SAFE marked `funded` with no record of WHY: no mercuryTransactionId, no
  // verifiedAmount, no wireDate.
  //
  // That matters more here than a torn write usually would, because `funded` is
  // the precondition for conversion — `validTransitions` permits `converted`
  // only from `funded`, and `recordConversion` enforces it. So a SAFE could
  // become eligible to convert into equity while carrying no auditable evidence
  // of the wire that funded it, on the one endpoint where that evidence is the
  // entire point: auto-verification against a real Mercury transaction rather
  // than a human attesting.
  //
  // `transitionTo`'s 6th `extraFields` argument exists for exactly this (added
  // with guardedTransition for #1264): the payload is written in the SAME row
  // write as the status, which removes the window rather than narrowing it, and
  // inherits the version assertion so a concurrent transition out of the same
  // state is refused rather than silently overwritten.
  let persistError = null;

  if (canTransition) {
    try {
      const userId = req.user?._id || req.user?.userId;
      await SAFE.transitionTo(
        safe.safeId,
        'funded',
        userId,
        'Auto-verified via Mercury wire match',
        {},
        { fundingVerification }
      );
      statusUpdated = true;
    } catch (err) {
      console.error('Failed to update SAFE status after verification:', err.message);
      persistError = err;
    }
  }

  // Issue #1350, second half: the catch block used to swallow the failure and
  // this handler still answered 200 with `verified: true` AND the
  // `fundingVerification` payload — evidence that was never persisted. The
  // caller was told the funding was verified and shown the proof, while the
  // stored row agreed with neither. An unrecorded verification reported as a
  // success is how a cap table and reality diverge without anyone noticing.
  //
  // A failure to record is now reported as a failure. 500 rather than 200: the
  // Mercury match genuinely happened, but this endpoint's job is to record it,
  // and a caller must not treat an unrecorded verification as done. The matched
  // transaction id is still returned so the operation can be retried or
  // reconciled by hand, but `verified` is not asserted and the evidence is not
  // presented as though it were stored.
  if (persistError) {
    return res.status(500).json({
      success: false,
      error: 'A matching wire was found but the verification could not be recorded on the SAFE. '
        + 'The SAFE has NOT been marked funded. Please retry.',
      data: {
        safeId: safe.safeId,
        statusUpdated: false,
        matchedTransactionId: bestMatch.id,
      },
    });
  }

  return res.status(200).json({
    success: true,
    data: {
      verified: true,
      safeId: safe.safeId,
      statusUpdated,
      fundingVerification,
    },
  });
};

// ── POST /snapshots (#679) ─────────────────────────────────────────────────

/**
 * POST /snapshots
 * Create a Mercury balance snapshot for a company account.
 *
 * Body: { companyId, accountId, accountName, balance, currency, burnRate30d, runwayMonths }
 */
exports.createSnapshot = async (req, res) => {
  const { accountId, accountName, balance, currency, burnRate30d, runwayMonths } = req.body;

  // Issue #1066: companyId was destructured from the BODY and written verbatim,
  // so a caller could file a financial snapshot — balance, burn rate, runway —
  // against another company. Not in the original report; found by checking
  // every export rather than only the named handler. Pin it server-side.
  const companyId = resolveTargetCompanyId(req);

  // 403, not the old 400 'companyId is required': the company is no longer
  // client-supplied, so its absence means the CALLER has no company scope —
  // an authorization failure, not a malformed request. Returning 400 here
  // would tell a scopeless caller to supply a companyId, which is exactly the
  // input this fix removes.
  if (!companyId) {
    return res.status(403).json({ success: false, error: 'Access denied: no company scope' });
  }
  if (!accountId) {
    return res.status(400).json({ success: false, error: 'accountId is required' });
  }

  try {
    const snapshot = {
      companyId,
      accountId,
      accountName: accountName || null,
      balance: balance || 0,
      currency: currency || 'USD',
      snapshotAt: new Date().toISOString(),
      burnRate30d: burnRate30d || 0,
      runwayMonths: runwayMonths || null,
    };

    const result = await zerodbService.insertRow(MERCURY_SNAPSHOTS_TABLE, snapshot);

    return res.status(201).json({
      success: true,
      data: { ...snapshot, _rowId: result?.row_id || null },
    });
  } catch (err) {
    console.error('Failed to create Mercury snapshot:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};
