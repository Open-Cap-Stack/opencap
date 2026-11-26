'use strict';

/**
 * Mercury Payment Controller
 * Issue #676-#678: Mercury payment capabilities
 *
 * Endpoints:
 * - POST /recipients       — Add a payment recipient
 * - GET  /recipients       — List payment recipients
 * - POST /payments         — Send a wire/ACH payment
 * - POST /transfers        — Create an internal transfer
 * - GET  /transactions/:id — Get a single transaction by ID
 */

const mercuryService = require('../services/mercuryService');
const { errorResponse } = require('../middleware/errorResponse');

/**
 * Issue #1532: refuse an irreversible money movement that was not explicitly
 * confirmed.
 *
 * `POST /payments` and `POST /transfers` validated their inputs and then sent
 * the money on the same request. One call, real funds out, typically
 * irreversible once an ACH or wire clears.
 *
 * WHY THE GATE BELONGS HERE AND NOT ONLY IN THE MCP TOOL
 *
 * The MCP tool's `confirm` field is advisory: it is a hint a cooperative client
 * respects, and any other caller — a script, curl, a second MCP server, a
 * model that sets the flag on its own initiative — bypasses it entirely. The
 * endpoint is the only place the requirement is actually enforced. So the
 * schema change makes the gate VISIBLE and this makes it REAL; neither is
 * sufficient alone.
 *
 * The convention is the one `packages/opencap-mcp/src/tools/reconciliation.ts`
 * introduced for cap-table writes, which that file's own comment notes was
 * left unapplied here ("mercury_send_payment sends money with no gate at
 * all"). Same shape rather than a second one: a refusal that NAMES the pending
 * action, because "confirmation required" alone asks a human to consent to an
 * unnamed transfer, which is not meaningful consent.
 *
 * Deliberately strict about what counts as confirmation. `Boolean(req.body
 * .confirm)` would accept the string "false", and a client that round-trips
 * form values would send exactly that — a truthy string meaning the opposite
 * of itself. Only a real `true`, or the string "true", passes.
 *
 * Returns true when the request was refused and the caller must return.
 */
function refuseUnconfirmedMoneyMovement(req, res, summary) {
  const raw = req.body?.confirm;
  const confirmed = raw === true || raw === 'true';
  if (confirmed) return false;

  res.status(428).json({
    success: false,
    error: 'Confirmation required',
    pendingAction: summary,
    details:
      'This moves real money and is typically irreversible once sent. Nothing '
      + 'has been done. Re-send the identical request with "confirm": true '
      + 'after a human has explicitly approved this exact amount and recipient.',
  });
  return true;
}

/**
 * POST /recipients
 * Add a payment recipient for outgoing payments.
 * Body: { name, email, accountNumber, routingNumber, type }
 */
exports.addRecipient = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { name, email, accountNumber, routingNumber, type } = req.body;

    if (!name) {
      return res.status(400).json({ success: false, error: 'name is required' });
    }

    const result = await mercuryService.addRecipient(userId, {
      name,
      email: email || null,
      accountNumber: accountNumber || null,
      routingNumber: routingNumber || null,
      type: type || 'individual',
    });

    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury add recipient failed:', error.message);
    errorResponse(res, 500, 'Failed to add Mercury recipient', error);
  }
};

/**
 * GET /recipients
 * List all payment recipients.
 */
exports.getRecipients = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const result = await mercuryService.getRecipients(userId);

    res.status(200).json({ success: true, data: result });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury list recipients failed:', error.message);
    errorResponse(res, 500, 'Failed to list Mercury recipients', error);
  }
};

/**
 * POST /payments
 * Send a wire or ACH payment.
 * Body: { recipientId, amount, paymentMethod, note }
 */
exports.sendPayment = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { recipientId, amount, paymentMethod, note } = req.body;

    if (!recipientId) {
      return res.status(400).json({ success: false, error: 'recipientId is required' });
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, error: 'amount must be a positive number' });
    }

    // #1532: gate AFTER validation, so the refusal can name a well-formed
    // action. Refusing before validation would echo an unvalidated amount back
    // as the thing the user is being asked to approve.
    if (refuseUnconfirmedMoneyMovement(
      req,
      res,
      `Send ${(paymentMethod || 'ach').toUpperCase()} payment of ${amount} USD to recipient ${recipientId}`
      + `${note ? ` (note: ${note})` : ''}`,
    )) return;

    const result = await mercuryService.sendPayment(userId, {
      recipientId,
      amount,
      paymentMethod: paymentMethod || 'ach',
      note: note || null,
    });

    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury send payment failed:', error.message);
    errorResponse(res, 500, 'Failed to send Mercury payment', error);
  }
};

/**
 * POST /transfers
 * Create an internal transfer between Mercury accounts.
 * Body: { fromAccountId, toAccountId, amount, note }
 */
exports.createTransfer = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { fromAccountId, toAccountId, amount, note } = req.body;

    if (!fromAccountId || !toAccountId) {
      return res.status(400).json({ success: false, error: 'fromAccountId and toAccountId are required' });
    }
    if (!amount || amount <= 0) {
      return res.status(400).json({ success: false, error: 'amount must be a positive number' });
    }

    // #1532: gated too. An internal transfer between the company's own
    // accounts is less dangerous than an outbound payment — the money stays
    // with the company — but it is still an unattended balance change, and the
    // issue notes createTransfer has the identical ungated shape.
    if (refuseUnconfirmedMoneyMovement(
      req,
      res,
      `Transfer ${amount} USD from account ${fromAccountId} to account ${toAccountId}`,
    )) return;

    const result = await mercuryService.createInternalTransfer(userId, {
      fromAccountId,
      toAccountId,
      amount,
      note: note || null,
    });

    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury internal transfer failed:', error.message);
    errorResponse(res, 500, 'Failed to create Mercury internal transfer', error);
  }
};

/**
 * GET /transactions/:id
 * Get a single transaction by ID.
 */
exports.getTransaction = async (req, res) => {
  try {
    const userId = req.user?.userId;
    const { id } = req.params;

    if (!id) {
      return res.status(400).json({ success: false, error: 'transaction id is required' });
    }

    const result = await mercuryService.getTransactionById(userId, id);
    res.status(200).json({ success: true, data: result });
  } catch (error) {
    if (error.message.includes('not connected')) {
      return errorResponse(res, 401, 'Mercury not connected');
    }
    console.error('Mercury get transaction failed:', error.message);
    errorResponse(res, 500, 'Failed to fetch Mercury transaction', error);
  }
};
