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
    try {
      // Update by _id — ZeroDB cannot reliably filter an update by arbitrary
      // fields, which is why the invite flows resolve to _id first too.
      await User.updateOne(
        { _id: u._id },
        { $set: { emailVerified: true, updatedAt: new Date() } }
      );
      console.log(`  ok  ${u.email}`);
      updated++;
    } catch (err) {
      console.error(`  ERR ${u.email}: ${err.message}`);
      failed++;
    }
  }

  console.log(`\nDone. Backfilled: ${updated}, Failed: ${failed}`);
  if (failed > 0) process.exitCode = 1;
}

run().catch((err) => {
  console.error('Migration failed:', err.message);
  process.exit(1);
});
