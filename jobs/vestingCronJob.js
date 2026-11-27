/**
 * Vesting Cron Job
 * Issue #78: Implement Automated Vesting Schedules
 *
 * Daily cron job to:
 * - Process active vesting schedules
 * - Update vested shares
 * - Create notifications for vesting events
 * - Mark completed schedules
 */
const databaseAdapter = require('../services/databaseAdapter');
const VestingCalculatorService = require('../services/vestingCalculatorService');
// Issue #1745: rows from `databaseAdapter.find` carry `row_id` and NEVER `_id`
// (`_findInZeroDB` unwraps as `{ ...row_data, row_id }`). Shared resolver rather
// than a local copy — this class has been fixed one subsystem at a time in
// #818, #1618, #1629, #1661, #1698, #1699 and #1714, and a local expression is
// precisely how the next instance gets written (#984/#1148 drift).
const { rowKey } = require('../utils/rowKey');
const { v4: uuidv4 } = require('uuid');

/**
 * Default cron schedule - daily at midnight
 */
const JOB_SCHEDULE = '0 0 * * *';

/**
 * Issue #1745: the id to address a vesting schedule by.
 *
 * THE BUG THIS FIXES. `processSchedule` wrote through
 * `findByIdAndUpdate('VestingSchedule', schedule._id, ...)`, and
 * `databaseAdapter.find` never returns an `_id` — it unwraps rows as
 * `{ ...row_data, row_id }` (databaseAdapter.js). So the id was `undefined`
 * for every row the job read.
 *
 * That does not degrade into a wrong update; it throws. `findByIdAndUpdate`'s
 * falsy-id guard (`if (!id) throw`, #818) runs BEFORE the
 * `_id` -> `row_id` -> business-id fallback cascade, and the cascade only
 * helps a truthy-but-wrong id. `processVestingSchedules` catches per schedule
 * and increments `results.errors`, so the job reported success at the process
 * level while updating ZERO schedules and vesting no shares at all.
 *
 * `scheduleId` is passed as the business-id fallback because `VestingSchedule`
 * IS registered in `databaseAdapter._businessIdField` (as `scheduleId`), so
 * `_resolveById` can resolve it. Checked rather than copied from a sibling:
 * per #1666's correction, a model NOT in that map would make a business id a
 * silent no-op instead of a loud throw, which is strictly worse (#1007).
 *
 * Ordering is rowKey's own — `row_id` first, business id last — which is
 * correct here and deliberately NOT the business-id-first ordering #1618/#1629
 * used for models registered differently.
 */
const scheduleKey = (schedule) => rowKey(schedule, ['scheduleId']);

/**
 * Process all active vesting schedules
 * @returns {Object} Summary of processing results
 */
async function processVestingSchedules() {
  const results = {
    processed: 0,
    updated: 0,
    completed: 0,
    errors: 0,
    notifications: 0,
    startTime: new Date(),
    endTime: null
  };

  try {
    // Fetch all active vesting schedules
    const schedules = await databaseAdapter.find('VestingSchedule', { status: 'active' });

    for (const schedule of schedules) {
      try {
        await processSchedule(schedule, results);
        results.processed++;
      } catch (error) {
        // Issue #1745: identify the schedule by an id it actually carries.
        // This read `schedule._id`, so every logged failure said
        // "Error processing schedule undefined" — the job's only diagnostic
        // output, useless at exactly the moment someone needs it.
        console.error(
          `Error processing schedule ${scheduleKey(schedule)}:`, error
        );
        results.errors++;
      }
    }

    results.endTime = new Date();
    return results;
  } catch (error) {
    results.endTime = new Date();
    console.error('Error in vesting cron job:', error);
    throw error;
  }
}

/**
 * Process a single vesting schedule
 * @param {Object} schedule - Vesting schedule to process
 * @param {Object} results - Results object to update
 */
async function processSchedule(schedule, results) {
  const today = new Date();

  // Calculate current vesting
  const vestingResult = VestingCalculatorService.calculateVestedShares(schedule, today);

  // Check if vesting has changed
  const previousVested = schedule.vestedShares || 0;
  const newVested = vestingResult.vestedShares;
  const sharesVestedToday = newVested - previousVested;

  // Get next vesting event
  const nextEvent = VestingCalculatorService.getNextVestingEvent(schedule, today);

  // Prepare update data
  const updateData = {
    vestedShares: newVested,
    unvestedShares: vestingResult.unvestedShares,
    lastVestingDate: sharesVestedToday > 0 ? today : schedule.lastVestingDate,
    nextVestingDate: nextEvent ? nextEvent.eventDate : null
  };

  // Check if fully vested
  if (newVested >= schedule.totalShares) {
    updateData.status = 'completed';
    updateData.unvestedShares = 0;
    updateData.vestedShares = schedule.totalShares;
    results.completed++;
  }

  // Update schedule in database. Issue #1745: see scheduleKey's docblock —
  // this read `schedule._id`, which `databaseAdapter.find` never provides, so
  // every update threw and no share was ever vested.
  await databaseAdapter.findByIdAndUpdate(
    'VestingSchedule',
    scheduleKey(schedule),
    updateData,
    { new: true }
  );
  results.updated++;

  // Create notification if shares vested today
  if (sharesVestedToday > 0) {
    try {
      await createVestingNotification({
        scheduleId: schedule.scheduleId,
        stakeholderId: schedule.stakeholderId,
        sharesVested: sharesVestedToday,
        totalVested: newVested,
        totalShares: schedule.totalShares,
        vestingPercentage: vestingResult.vestingPercentage,
        isComplete: newVested >= schedule.totalShares
      });
      results.notifications++;
    } catch (notifError) {
      // Issue #1745: see the sibling log in processVestingSchedules.
      console.error(
        `Error creating notification for schedule ${scheduleKey(schedule)}:`,
        notifError
      );
    }
  }
}

/**
 * Create a notification for a vesting event
 * @param {Object} vestingEvent - Vesting event details
 */
async function createVestingNotification(vestingEvent) {
  const {
    scheduleId,
    stakeholderId,
    sharesVested,
    totalVested,
    totalShares,
    vestingPercentage,
    isComplete
  } = vestingEvent;

  const title = isComplete
    ? 'Vesting Complete'
    : 'Vesting Event';

  const message = isComplete
    ? `Congratulations! Your vesting schedule (${scheduleId}) is now complete. All ${totalShares.toLocaleString()} shares have vested.`
    : `${sharesVested.toLocaleString()} shares have vested from schedule ${scheduleId}. Total vested: ${totalVested.toLocaleString()} of ${totalShares.toLocaleString()} (${vestingPercentage.toFixed(2)}%)`;

  const notification = {
    notificationId: `NOTIF-${uuidv4().slice(0, 8).toUpperCase()}`,
    notificationType: 'system',
    title,
    message,
    recipient: stakeholderId,
    Timestamp: new Date(),
    RelatedObjects: scheduleId,
    UserInvolved: stakeholderId
  };

  await databaseAdapter.create('Notification', notification);
  return notification;
}

/**
 * Prepare email data for a vesting event
 * @param {Object} vestingEvent - Vesting event details
 * @returns {Object} Email data
 */
function prepareVestingEmailData(vestingEvent) {
  const {
    scheduleId,
    email,
    sharesVested,
    totalVested,
    totalShares
  } = vestingEvent;

  const vestingPercentage = ((totalVested / totalShares) * 100).toFixed(2);
  const isComplete = totalVested >= totalShares;

  return {
    to: email,
    subject: isComplete
      ? `Vesting Complete - Schedule ${scheduleId}`
      : `Vesting Event - ${sharesVested.toLocaleString()} Shares Vested`,
    body: {
      scheduleId,
      sharesVested,
      totalVested,
      totalShares,
      vestingPercentage,
      isComplete,
      date: new Date().toISOString()
    },
    template: isComplete ? 'vesting-complete' : 'vesting-event'
  };
}

/**
 * Get the cron job schedule expression
 * @returns {string} Cron schedule expression
 */
function getJobSchedule() {
  return process.env.VESTING_CRON_SCHEDULE || JOB_SCHEDULE;
}

/**
 * Initialize the cron job (if using node-cron or similar)
 * @param {Object} cron - Cron library instance (e.g., node-cron)
 * @returns {Object} Scheduled job
 */
function initializeJob(cron) {
  if (!cron || typeof cron.schedule !== 'function') {
    console.warn('Cron library not provided, job not scheduled');
    return null;
  }

  const schedule = getJobSchedule();
  console.log(`Scheduling vesting cron job with schedule: ${schedule}`);

  return cron.schedule(schedule, async () => {
    console.log('Running vesting cron job...');
    try {
      const results = await processVestingSchedules();
      console.log('Vesting cron job completed:', results);
    } catch (error) {
      console.error('Vesting cron job failed:', error);
    }
  });
}

module.exports = {
  processVestingSchedules,
  createVestingNotification,
  prepareVestingEmailData,
  getJobSchedule,
  initializeJob
};
