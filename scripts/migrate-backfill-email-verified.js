/**
 * Migration: grandfather existing accounts as email-verified
 * Issue #851
 *
 * Issue #851 re-gates self-registration on email verification: new accounts are
 * created with status='pending' / emailVerified=false and cannot call any
 * authenticated route until they click a verification link.
 *
 * Every account that already existed when that shipped predates the gate. Those
 * users never had a verification link to click, and `emailVerified` is simply
 * absent from their row (the users table is schemaless at the ZeroDB layer, so
 * the field only exists on rows a write path actually set). An absent value is
 * falsy, so without this backfill every real account — toby@opencapstack.com,
 * the SpaceTime Industries users, every customer — would read as unverified.
 *
 * Requiring them to re-verify would be a user-facing regression, not a security
 * improvement: their mailboxes are already proven by the fact that they have been
 * using the product. So this marks them verified and leaves status untouched.
 *
 * What this deliberately does NOT do:
 *   - It does not change `status`. A user who is genuinely 'inactive' or
 *     'suspended' stays that way; this only records that their email is known.
 *   - It does not activate anything. Contrast
 *     scripts/migrate-activate-pending-accounts.js (#514), which flipped
 *     status='pending' -> 'active' because verification links were broken.
 *     That is the bug this change fixes, so it must not be repeated here:
 *     flipping pending->active now would defeat the gate.
 *
 * Idempotent: rows that already carry emailVerified===true are skipped, so it is
 * safe to re-run.
 *
 * Usage:
 *   node scripts/migrate-backfill-email-verified.js --dry-run  # preview only
 *   node scripts/migrate-backfill-email-verified.js            # live run
 */

require('dotenv').config();

const { createModel } = require('../models/base/ZeroDBModel');
const zerodbService = require('../services/zerodbService');

const DRY_RUN = process.argv.includes('--dry-run');
const PAGE_SIZE = 1000;

async function run() {
  console.log(`\nEmail-verified backfill (#851) — ${DRY_RUN ? 'DRY RUN (no writes)' : 'LIVE RUN'}\n`);

  await zerodbService.initialize(process.env.AINATIVE_API_TOKEN || process.env.ZERODB_API_KEY);

  const User = createModel('users', {});
  const allUsers = await User.find({}, { limit: PAGE_SIZE });

  if (!Array.isArray(allUsers) || allUsers.length === 0) {
    console.log('No user rows returned. Nothing to do.');
    return;
  }

  console.log(`Scanned ${allUsers.length} user row(s).`);

  // Only rows that do not already record a proven email need touching.
  const needsBackfill = allUsers.filter((u) => u.emailVerified !== true);

  if (needsBackfill.length === 0) {
    console.log('Every account already carries emailVerified=true. Nothing to do.');
    return;
  }

  console.log(`\n${needsBackfill.length} account(s) to grandfather as verified:\n`);
  for (const u of needsBackfill) {
    console.log(`  ${u.email} (${u.userId}) — status=${u.status} created=${u.createdAt}`);
  }

  if (DRY_RUN) {
    console.log('\nDry run complete. Re-run without --dry-run to apply.');
    return;
  }

  console.log('\nBackfilling...\n');
  let updated = 0;
  let failed = 0;

  for (const u of needsBackfill) {
    // Not every row has an `_id`. ZeroDB rows are keyed by `row_id`, and some
    // older rows carry no `_id` in row_data at all (toby@opencapstack.com is
    // one). Filtering such a row by { _id: undefined } matches nothing, and the
    // update then silently no-ops while still resolving — so it would be
    // reported as success having written nothing. Prefer row_id, which always
    // exists, and fall back to _id only when row_id is missing.
    if (!u.row_id && !u._id) {
      console.error(`  ERR ${u.email}: row has neither row_id nor _id — cannot address`);
      failed++;
      continue;
    }

    try {
      if (u.row_id) {
        // row_id is a top-level ZeroDB column, not a field inside row_data, so
        // queryTable cannot match on it. updateRows has a dedicated fast path
        // for a lone row_id filter that fetches the row, merges, and PUTs it
        // back — this is the only reliable way to address a row by row_id.
        // Note the options-object call shape: updateRows(table, {filter, update}).
        await zerodbService.updateRows('users', {
          filter: { row_id: u.row_id },
          update: { $set: { emailVerified: true, updatedAt: new Date().toISOString() } }
        });
      } else {
        await User.updateOne(
          { _id: u._id },
          { $set: { emailVerified: true, updatedAt: new Date() } }
        );
      }
      console.log(`  ok  ${u.email}`);
      updated++;
    } catch (err) {
      console.error(`  ERR ${u.email}: ${err.message}`);
      failed++;
    }
  }

  // Read back and confirm the writes actually landed. A silent no-op is the
  // failure mode this backfill is most exposed to, so success is verified
  // rather than assumed.
  const after = await User.find({}, { limit: PAGE_SIZE });
  const stillUnverified = after.filter((u) => u.emailVerified !== true);

  console.log(`\nDone. Backfilled: ${updated}, Failed: ${failed}`);
  console.log(`Verified by read-back: ${after.length - stillUnverified.length}/${after.length} rows now emailVerified=true`);

  if (stillUnverified.length > 0) {
    console.log('\nStill not verified:');
    for (const u of stillUnverified) {
      console.log(`  ${u.email} (status=${u.status}) row_id=${u.row_id} _id=${u._id}`);
    }
    console.log('\nNote: accounts that are legitimately awaiting verification are expected here.');
  }

  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
