'use strict';

/**
 * Activity Log Service (Issue #2229)
 *
 * The FOUNDATION for populating the activity audit trail surfaced at
 * GET /activities. Today that endpoint always returns an empty feed because the
 * entity-mutation controllers never WRITE an activity record — the read infra
 * (controllers/activityController.getActivities) and the model
 * (models/Activity) already exist and are correct. This service is the single
 * write path the controllers will call (wired in a SEPARATE later PR).
 *
 * Two hard contracts, relied on by every future caller:
 *
 *   1. It writes THROUGH the Activity model (Activity.create), not through
 *      databaseAdapter.create('Activity', ...). The adapter path writes raw to
 *      ZeroDB and skips the model entirely, so it would NOT mint `activityId`
 *      (the #1636 `isActivityRow` discriminator keys on that field's presence —
 *      a row without it is invisible to the activity feed) and would NOT
 *      validate `activityType`. Going through the model is what makes a written
 *      row actually appear in the feed.
 *
 *   2. It NEVER throws. A logging failure must never break the underlying
 *      mutation the caller just performed — the activity record is secondary
 *      bookkeeping. Every entry point is wrapped and returns null on failure.
 *      This mirrors services/auditLogService.js's fire-and-forget design.
 */

const Activity = require('../models/Activity');

// resolveTargetCompanyId: non-platform callers are pinned to their JWT
// companyId; platform roles may name a target company. Required lazily-safe —
// if it is ever unavailable the catch below keeps logging non-fatal.
const { resolveTargetCompanyId } = require('../middleware/companyScope');

// Required by the model (userInvolved is required:true and Activity.create does
// not default it). A logging call with no resolvable user must still succeed
// rather than throw on the required field, so it records a safe placeholder.
const SYSTEM_ACTOR = 'system';

/**
 * Write one activity record. Never throws.
 *
 * @param {Object}   params
 * @param {string}  [params.companyId]      - tenant the activity belongs to
 * @param {string}  [params.userId]         - acting user; falls back to 'system'
 * @param {string}   params.activityType    - must be in Activity.activityTypes
 * @param {string}  [params.changesMade]    - short human string, e.g. "Created stakeholder Jane Doe"
 * @param {Array}   [params.relatedObjects] - related object ids (default [])
 * @returns {Promise<Object|null>} the created record, or null on any failure
 */
async function logActivity({
  companyId,
  userId,
  activityType,
  changesMade,
  relatedObjects,
} = {}) {
  try {
    const record = {
      activityType,
      userInvolved: userId || SYSTEM_ACTOR,
      changesMade: changesMade || '',
      relatedObjects: Array.isArray(relatedObjects) ? relatedObjects : [],
    };

    // Only attach companyId when we actually have one — writing `companyId:
    // undefined` would still serialise and could confuse tenancy reads.
    if (companyId) {
      record.companyId = companyId;
    }

    // The model mints activityId + timestamp and validates activityType.
    return await Activity.create(record);
  } catch (err) {
    // Fire-and-forget: a logging failure (bad type, ZeroDB write error, etc.)
    // must never propagate to the caller's mutation flow.
    console.warn(
      `[activityLogService] Failed to log activity "${activityType}":`,
      err && err.message ? err.message : err
    );
    return null;
  }
}

/**
 * Convenience wrapper that resolves userId + companyId from an Express request,
 * using the same JWT fields the controllers use. Never throws.
 *
 * @param {Object} req - Express request (expects req.user)
 * @param {Object} params
 * @param {string}  params.activityType
 * @param {string} [params.changesMade]
 * @param {Array}  [params.relatedObjects]
 * @returns {Promise<Object|null>}
 */
async function logActivityFromReq(req, {
  activityType,
  changesMade,
  relatedObjects,
} = {}) {
  try {
    const userId = req && req.user ? (req.user.userId || req.user.id) : undefined;

    let companyId;
    try {
      companyId = resolveTargetCompanyId(req);
    } catch (resolveErr) {
      // A resolver failure must not stop the (already non-fatal) log attempt;
      // fall back to no company scope. logActivity will omit companyId.
      companyId = undefined;
    }

    return await logActivity({
      companyId,
      userId,
      activityType,
      changesMade,
      relatedObjects,
    });
  } catch (err) {
    console.warn(
      `[activityLogService] logActivityFromReq failed for "${activityType}":`,
      err && err.message ? err.message : err
    );
    return null;
  }
}

module.exports = {
  logActivity,
  logActivityFromReq,
};
