'use strict';

/**
 * 83(b) Election Deadline Tracking Service
 * Issue #667: 83(b) deadline tracking and automated email reminders
 *
 * Calculates 83(b) election deadlines (grant date + 30 calendar days),
 * determines filing status, and sends automated email reminders on a
 * predefined schedule (25, 14, 7, 3, 1 days before deadline).
 */

const databaseAdapter = require('./databaseAdapter');
const emailService = require('./emailService');

/**
 * Issue #1698: build an update filter that addresses a row by a key the row
 * ACTUALLY CARRIES.
 *
 * `databaseAdapter.update(model, query, …)` is not `findByIdAndUpdate`. The
 * latter owns a three-stage fallback — it retries `{_id}` as `{row_id}` and
 * then resolves a business id (databaseAdapter.js). Bare `update()` has none of
 * that: it hands `query` straight to `_updateInZeroDB` verbatim. So a filter
 * built as `{ _id: <value that came from row_id> }` selects NOTHING, silently,
 * and the adapter reports no error because a zero-match update is not an error.
 *
 * Adapter-created rows carry `row_id` and no `_id`: `create` unwraps its result
 * as `{ ...row_data, row_id }`, and in production nothing ever writes an `_id`
 * (zerodbService's local fallback invents one, but that branch is gated out of
 * production — which is exactly why every test passed against this bug).
 * Model-created rows (ZeroDBModel.create) DO carry an `_id`.
 *
 * Hence a KEY/VALUE pair chosen together, rather than a resolved value dropped
 * into a hard-coded key. Swapping the hard-coded `_id` for a hard-coded
 * `row_id` would simply break the other shape instead — the reason this returns
 * the field name as well as the value.
 *
 * Returns `null` when the row carries no usable key, so the caller can decline
 * to write rather than send `{ _id: undefined }` — which serialises away and
 * matches EVERY row in the table (#818 was a real data-loss incident of exactly
 * that shape, and #1033 tracks the pattern).
 *
 * @param {Object} row - a row from databaseAdapter, or a model document
 * @returns {Object|null} a single-key filter, or null if the row has no id
 */
function rowFilter(row) {
  if (!row || typeof row !== 'object') return null;
  // `_id` first so model-created rows keep working unchanged. Explicit
  // undefined/null/'' rejection rather than a truthiness test, so a legitimate
  // id of 0 or '' does not fall through to another key.
  for (const key of ['_id', 'row_id', 'id']) {
    const value = row[key];
    if (value !== undefined && value !== null && value !== '') return { [key]: value };
  }
  return null;
}

// Reminder schedule: days before deadline at which to send reminders
const REMINDER_SCHEDULE = [25, 14, 7, 3, 1];

// 83(b) deadline is 30 calendar days from the grant date
const DEADLINE_DAYS = 30;

/**
 * Calculate the 83(b) election deadline for a given grant date.
 * @param {string|Date} grantDate - The equity grant date
 * @returns {Date} The deadline date (grant date + 30 calendar days)
 */
function calculate83bDeadline(grantDate) {
  const date = new Date(grantDate);
  if (isNaN(date.getTime())) {
    throw new Error('Invalid grant date');
  }
  const deadline = new Date(date);
  deadline.setDate(deadline.getDate() + DEADLINE_DAYS);
  return deadline;
}

/**
 * Determine the 83(b) filing status for a grant.
 * @param {Object} grant - The equity grant object
 * @param {Date} deadline - The calculated deadline
 * @param {number} daysRemaining - Days until the deadline
 * @returns {string} One of: filed, expired, urgent, pending
 */
function determineStatus(grant, deadline, daysRemaining) {
  if (grant.eightythreeBFiled) {
    return 'filed';
  }
  if (daysRemaining < 0) {
    return 'expired';
  }
  if (daysRemaining <= 7) {
    return 'urgent';
  }
  return 'pending';
}

/**
 * Get the 83(b) status for all equity grants in a company.
 * Joins grant data with stakeholder data to include names and emails.
 *
 * @param {string} companyId - The company identifier
 * @returns {Array<Object>} Array of status objects per grant
 */
async function get83bStatus(companyId) {
  if (!companyId) {
    throw new Error('companyId is required');
  }

  // Fetch all equity grants for the company
  const grants = await databaseAdapter.find('EquityGrant', { companyId });
  if (!grants || grants.length === 0) {
    return [];
  }

  // Fetch all stakeholders for the company so we can join by stakeholderId
  const stakeholders = await databaseAdapter.find('Stakeholder', { companyId });
  const stakeholderMap = {};
  if (stakeholders && stakeholders.length > 0) {
    for (const s of stakeholders) {
      // Map by all possible ID fields so grant.stakeholderId or grant.employeeId matches
      if (s._id) stakeholderMap[s._id] = s;
      if (s.row_id) stakeholderMap[s.row_id] = s;
      if (s.id) stakeholderMap[s.id] = s;
      if (s.stakeholderId) stakeholderMap[s.stakeholderId] = s;
    }
  }

  const now = new Date();
  const results = [];

  // 83(b) elections only apply to restricted stock (RSA/RSU) — not to stock options (NSO/ISO)
  // unless they are early-exercised. Filter to RSA/RSU grants only.
  const STOCK_GRANT_TYPES = ['RSA', 'RSU', 'rsa', 'rsu', 'restricted_stock', 'common'];
  const eligibleGrants = grants.filter(g => {
    const type = (g.grantType || g.type || '').toUpperCase();
    return STOCK_GRANT_TYPES.includes(type) || STOCK_GRANT_TYPES.includes(type.toLowerCase());
  });

  for (const grant of eligibleGrants) {
    const grantDate = grant.grantDate || grant.issueDate;
    if (!grantDate) {
      continue; // Skip grants without a date
    }

    const deadline = calculate83bDeadline(grantDate);
    const diffMs = deadline.getTime() - now.getTime();
    const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
    const status = determineStatus(grant, deadline, daysRemaining);

    const grantId = grant._id || grant.row_id || grant.id;
    const stakeholderId = grant.stakeholderId || grant.employeeId;
    const stakeholder = stakeholderMap[stakeholderId] || {};

    results.push({
      grantId,
      stakeholderId,
      stakeholderName: stakeholder.name
        || (stakeholder.firstName ? `${stakeholder.firstName} ${stakeholder.lastName || ''}`.trim() : null)
        || 'Unknown',
      stakeholderEmail: stakeholder.email || null,
      grantDate: new Date(grantDate).toISOString(),
      shares: grant.numberOfShares || grant.quantity || 0,
      deadline: deadline.toISOString(),
      daysRemaining,
      status,
      eightythreeBFiled: !!grant.eightythreeBFiled,
      eightythreeBFiledDate: grant.eightythreeBFiledDate || null,
      remindersSent: grant.remindersSent || [],
    });
  }

  return results;
}

/**
 * Mark an equity grant's 83(b) election as filed.
 *
 * @param {string} grantId - The equity grant identifier
 * @returns {Object} The updated grant record
 */
async function mark83bFiled(grantId) {
  if (!grantId) {
    throw new Error('grantId is required');
  }

  const grant = await databaseAdapter.findOne('EquityGrant', { _id: grantId });
  if (!grant) {
    // Try by row_id
    const grantByRow = await databaseAdapter.findOne('EquityGrant', { row_id: grantId });
    if (!grantByRow) {
      throw new Error('Equity grant not found');
    }
    const updatedGrant = await databaseAdapter.update(
      'EquityGrant',
      { row_id: grantId },
      { eightythreeBFiled: true, eightythreeBFiledDate: new Date().toISOString() }
    );
    return updatedGrant;
  }

  const updatedGrant = await databaseAdapter.update(
    'EquityGrant',
    { _id: grantId },
    { eightythreeBFiled: true, eightythreeBFiledDate: new Date().toISOString() }
  );
  return updatedGrant;
}

/**
 * Send a manual 83(b) reminder for a specific grant/stakeholder.
 *
 * @param {string} stakeholderId - The stakeholder to remind
 * @param {string} grantId - The grant to remind about
 * @returns {Object} Result with success status
 */
async function sendManualReminder(stakeholderId, grantId) {
  if (!stakeholderId || !grantId) {
    throw new Error('stakeholderId and grantId are required');
  }

  const grant = await databaseAdapter.findOne('EquityGrant', {
    _id: grantId,
  }) || await databaseAdapter.findOne('EquityGrant', { row_id: grantId });

  if (!grant) {
    throw new Error('Equity grant not found');
  }

  const stakeholder = await databaseAdapter.findOne('Stakeholder', {
    _id: stakeholderId,
  }) || await databaseAdapter.findOne('Stakeholder', { row_id: stakeholderId });

  if (!stakeholder) {
    throw new Error('Stakeholder not found');
  }

  if (!stakeholder.email) {
    throw new Error('Stakeholder has no email address');
  }

  const grantDate = grant.grantDate || grant.issueDate;
  if (!grantDate) {
    throw new Error('Grant has no grant date');
  }

  const deadline = calculate83bDeadline(grantDate);
  const now = new Date();
  const diffMs = deadline.getTime() - now.getTime();
  const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  const name = stakeholder.name
    || `${stakeholder.firstName || ''} ${stakeholder.lastName || ''}`.trim()
    || 'there';

  await emailService.send83bDeadlineReminder(
    stakeholder.email,
    name,
    {
      shares: grant.numberOfShares || grant.quantity || 0,
      grantDate: new Date(grantDate).toISOString(),
      companyName: grant.companyName || 'your company',
    },
    daysRemaining,
    deadline
  );

  return { success: true, email: stakeholder.email, daysRemaining };
}

/**
 * Automated reminder check: finds all grants needing reminders and sends them.
 * Uses the REMINDER_SCHEDULE to decide which grants should receive emails.
 * Tracks sent reminders in the grant's `remindersSent` metadata array.
 *
 * @returns {number} Number of reminders sent
 */
async function checkAndSendReminders() {
  // Fetch all companies, then iterate grants
  // For efficiency we query all grants that are not yet filed
  const allGrants = await databaseAdapter.find('EquityGrant', {
    eightythreeBFiled: { $ne: true },
  });

  if (!allGrants || allGrants.length === 0) {
    return 0;
  }

  // Build a set of unique stakeholder IDs so we can batch-fetch
  const stakeholderIds = new Set();
  for (const g of allGrants) {
    if (g.stakeholderId) stakeholderIds.add(g.stakeholderId);
  }

  // Fetch all relevant stakeholders in one query per company
  // For simplicity, fetch all stakeholders (the set may span companies)
  const stakeholders = await databaseAdapter.find('Stakeholder', {});
  const stakeholderMap = {};
  if (stakeholders) {
    for (const s of stakeholders) {
      const id = s._id || s.row_id || s.id;
      stakeholderMap[id] = s;
    }
  }

  const now = new Date();
  let sentCount = 0;

  for (const grant of allGrants) {
    const grantDate = grant.grantDate || grant.issueDate;
    if (!grantDate) continue;

    const deadline = calculate83bDeadline(grantDate);
    const diffMs = deadline.getTime() - now.getTime();
    const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

    // Skip grants where the deadline has already passed
    if (daysRemaining < 0) continue;

    const remindersSent = grant.remindersSent || [];

    // Find the matching reminder threshold.
    //
    // Issue #1721: mark every threshold the grant has ALREADY passed as
    // covered, not just the one being sent.
    //
    // This is a SECOND defect, independent of #1698's wrong-filter-key fix
    // directly below. #1698 made the write land; this one decides what the
    // write records, and on its own it reproduces the same symptom — the same
    // reminder re-sending run after run. Verified against main WITH #1698
    // merged: 6 of this change's tests were still red.
    //
    // `REMINDER_SCHEDULE` is ordered DESCENDING ([25, 14, 7, 3, 1]) and this
    // loop takes the FIRST unsent match, so "first" is the furthest-out
    // threshold — the opposite of the "most relevant threshold per grant per
    // run" the comment at the bottom of the loop claims.
    //
    // A grant with 5 days remaining satisfies 25, 14 AND 7 at once. Sending one
    // per run and recording only that one left the nearer ones unsent, so each
    // subsequent run found a different unsent threshold and sent again:
    //
    //     run 1: fires 25   (remindersSent [])
    //     run 2: fires 14   (remindersSent [25])
    //     run 3: fires 7    (remindersSent [25,14])
    //
    // And those emails are IDENTICAL: `send83bDeadlineReminder` renders the
    // real `daysRemaining` (emailService.js:295-299), not the threshold, so all
    // three say "5 days remaining". That is three copies of one message, not an
    // escalation.
    //
    // Backfilling the passed thresholds preserves what the schedule is for — a
    // grant found early still gets 25, then 14, then 7, then 3, then 1 as each
    // becomes due — while a grant first seen late gets ONE reminder for where
    // it genuinely is, and still escalates as later thresholds arrive.
    const alreadyPassed = REMINDER_SCHEDULE.filter((t) => daysRemaining <= t);
    const nextThreshold = alreadyPassed.find((t) => !remindersSent.includes(t));

    for (const threshold of REMINDER_SCHEDULE) {
      if (threshold === nextThreshold) {
        const stakeholder = stakeholderMap[grant.stakeholderId];
        if (!stakeholder || !stakeholder.email) continue;

        const name = stakeholder.name
          || `${stakeholder.firstName || ''} ${stakeholder.lastName || ''}`.trim()
          || 'there';

        try {
          await emailService.send83bDeadlineReminder(
            stakeholder.email,
            name,
            {
              shares: grant.numberOfShares || grant.quantity || 0,
              grantDate: new Date(grantDate).toISOString(),
              companyName: grant.companyName || 'your company',
            },
            daysRemaining,
            deadline
          );

          // Record that this threshold was sent.
          //
          // Issue #1698: this previously resolved the id correctly (falling
          // through to `row_id`) and then filtered on a hard-coded `_id`
          // anyway, so in production the write matched zero rows. The email had
          // already gone out, `remindersSent` never grew, and since that array
          // is the job's ONLY idempotency key — the suppression check above
          // reads it — the same deadline reminder re-sent on every run while
          // this function reported a success count.
          // Issue #1721: record every threshold this grant has already passed,
          // not only the one just sent — see the `alreadyPassed` reasoning
          // above. Union, so a threshold recorded by an earlier run is never
          // dropped.
          const updatedReminders = [...new Set([...remindersSent, ...alreadyPassed])];
          const filter = rowFilter(grant);
          if (!filter) {
            // No usable key. Writing `{ _id: undefined }` here would serialise
            // away and match every grant in the table, stamping one
            // stakeholder's reminder state across the tenant (#818/#1033), so
            // refuse loudly instead and leave the row untouched.
            //
            // `break`, not `continue`: this loop's own contract is "only the
            // most relevant threshold per grant per run" (the `break` at the
            // bottom). A `continue` would advance to the NEXT threshold and
            // send this stakeholder a SECOND email in the same run — the very
            // duplicate-send this fix exists to stop.
            console.error('[83b] grant has no addressable id; reminder sent but not recorded');
            break;
          }
          await databaseAdapter.update(
            'EquityGrant',
            filter,
            { remindersSent: updatedReminders }
          );

          sentCount++;
        } catch (err) {
          console.error(`[83b] Failed to send reminder for grant ${grant._id || grant.row_id}:`, err.message);
        }

        // Only send the most relevant threshold per grant per run
        break;
      }
    }
  }

  return sentCount;
}

module.exports = {
  calculate83bDeadline,
  determineStatus,
  get83bStatus,
  mark83bFiled,
  sendManualReminder,
  checkAndSendReminders,
  REMINDER_SCHEDULE,
  DEADLINE_DAYS,
};
