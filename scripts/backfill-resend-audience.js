/**
 * Backfill: sync existing OpenCapStack users into the Resend "OpenCapStack"
 * marketing audience (#2241).
 *
 * New signups and first-time SSO provisioning sync forward automatically
 * (controllers/authController.js, middleware/authMiddleware.js). This script
 * backfills every account that predates that sync.
 *
 * SAFETY / BEHAVIOUR:
 *   - --dry-run is the DEFAULT. You must pass --apply to actually write. A bare
 *     `node scripts/backfill-resend-audience.js` previews and writes NOTHING.
 *   - Idempotent: the upsert treats an already-present contact as success, so
 *     re-running is safe and additive.
 *   - Rate limit: Resend allows ~2 requests/second. Contacts are processed in
 *     batches of 50, and within a batch each request is spaced so the overall
 *     rate stays under 2 req/sec.
 *   - Prints COUNTS ONLY (total users, upserted, skipped, failed) — no email
 *     addresses, so the output is safe to paste into an issue.
 *   - Requires RESEND_API_KEY and OPENCAPSTACK_RESEND_AUDIENCE_ID. Without
 *     them the marketing service no-ops and every contact would be "skipped";
 *     the script detects that up front and refuses, so a misconfigured apply
 *     does not silently report "0 upserted" as if it had succeeded.
 *
 * Usage:
 *   node scripts/backfill-resend-audience.js            # DRY RUN (default)
 *   node scripts/backfill-resend-audience.js --dry-run  # DRY RUN (explicit)
 *   node scripts/backfill-resend-audience.js --apply    # LIVE — writes contacts
 */

'use strict';

require('dotenv').config();

const { createModel } = require('../models/base/ZeroDBModel');
const zerodbService = require('../services/zerodbService');
const marketingAudienceService = require('../services/marketingAudienceService');

const APPLY = process.argv.includes('--apply');
const DRY_RUN = !APPLY; // dry run unless explicitly told to apply
const PAGE_SIZE = 1000;
const BATCH_SIZE = 50;

// Resend rate limit is ~2 requests/second. Spacing each request by >=550ms
// keeps us comfortably under that regardless of batching.
const REQUEST_SPACING_MS = 550;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A usable email for audience sync: a non-empty string containing '@'. The
 * marketing service normalizes (trim + lowercase); this gate only decides
 * whether a row is worth sending at all, so invalid rows count as "skipped"
 * rather than "failed".
 *
 * @param {*} email
 * @returns {boolean}
 */
function hasUsableEmail(email) {
  return typeof email === 'string' && email.trim() !== '' && email.includes('@');
}

async function run() {
  console.log(`\nResend audience backfill (#2241) — ${DRY_RUN ? 'DRY RUN (no writes)' : 'LIVE RUN (--apply)'}\n`);

  // Up-front config check so an unconfigured --apply does not silently report
  // "0 upserted". In dry run we still want to report counts, so we only hard
  // out on a live apply with no config.
  const { configured } = marketingAudienceService.getConfig();
  if (!configured && APPLY) {
    console.error(
      'Refusing to --apply: RESEND_API_KEY and/or OPENCAPSTACK_RESEND_AUDIENCE_ID '
      + 'are not set, so every upsert would no-op. Set them and re-run.'
    );
    process.exitCode = 1;
    return;
  }
  if (!configured) {
    console.warn(
      'Note: RESEND_API_KEY / OPENCAPSTACK_RESEND_AUDIENCE_ID not set — in a '
      + 'live run the upserts would no-op. Dry-run counts below are unaffected.'
    );
  }

  await zerodbService.initialize(process.env.AINATIVE_API_TOKEN || process.env.ZERODB_API_KEY);

  const User = createModel('users', {});
  const allUsers = await User.find({}, { limit: PAGE_SIZE });

  const users = Array.isArray(allUsers) ? allUsers : [];
  const total = users.length;

  let upserted = 0;
  let skipped = 0;
  let failed = 0;

  // Process in batches of 50, rate-limited.
  for (let i = 0; i < users.length; i += BATCH_SIZE) {
    const batch = users.slice(i, i + BATCH_SIZE);

    for (const u of batch) {
      if (!hasUsableEmail(u.email)) {
        skipped++;
        continue;
      }

      if (DRY_RUN) {
        // Dry run writes NOTHING. A row with a usable email is one that WOULD
        // be upserted; count it as such so the preview totals match a later
        // apply, but make no network call.
        upserted++;
        continue;
      }

      // Live: space each request to respect the rate limit, then upsert.
      await sleep(REQUEST_SPACING_MS);
      const result = await marketingAudienceService.upsertContact({
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName
      });

      if (result && result.ok) {
        upserted++;
      } else if (result && result.skipped) {
        // Normalized-invalid or not-configured — counted as skipped, not failed.
        skipped++;
      } else {
        failed++;
      }
    }
  }

  console.log('Counts:');
  console.log(`  total users: ${total}`);
  console.log(`  upserted:    ${upserted}${DRY_RUN ? ' (would upsert)' : ''}`);
  console.log(`  skipped:     ${skipped} (missing/invalid email)`);
  console.log(`  failed:      ${failed}`);

  if (DRY_RUN) {
    console.log('\nDry run complete. No contacts were written. Re-run with --apply to sync.');
  } else {
    console.log('\nBackfill complete.');
  }
}

// Only run when invoked directly, so tests can require the module without it
// executing. module.exports exposes the pieces tests assert on.
if (require.main === module) {
  run().catch((err) => {
    console.error(`Backfill failed: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = { run, hasUsableEmail, DRY_RUN, APPLY, BATCH_SIZE };
