#!/usr/bin/env node

/**
 * Compare Stripe subscriptions against OpenCapStack's local records.
 *
 * READ-ONLY. Makes no writes to Stripe or to local data — lists Stripe
 * subscriptions and local Subscription/SubscriptionPlan rows, and reports
 * drift between them. Written to answer "what might the billing webhook
 * have missed while it was disabled" (issue #2361) without changing any
 * customer's plan.
 *
 * Usage:
 *   STRIPE_SECRET_KEY=sk_live_xxx node scripts/compare-stripe-subscriptions.js
 *
 * Output is a summary to stdout. No Stripe IDs, customer emails, or amounts
 * are printed — only counts and status buckets — so the output is safe to
 * paste into a public-repo issue/PR comment.
 *
 * Corrections from the first version of this script (issue #2367 review):
 *   1. current_period_end/start now read from items.data[0], the real
 *      location in the pinned Stripe API version — the original version read
 *      a field that no longer exists on Subscription, so it always reported
 *      zero period drift, which was wrong, not reassuring.
 *   2. The Stripe account is SHARED across several AINative products. A
 *      subscription "missing locally" is only meaningful for one that is
 *      actually OpenCapStack's. This now classifies each Stripe subscription
 *      as OURS (its current price id matches a local SubscriptionPlan row) or
 *      ANOTHER PRODUCT'S, and reports them separately rather than counting
 *      every other product's subscription as a gap.
 *   3. databaseAdapter.find() has no default limit of its own — the
 *      underlying ZeroDB query defaults to limit: 100 when none is passed.
 *      The original version called find() with no options and would have
 *      silently reported on at most the first 100 Subscription rows. This
 *      now paginates explicitly until a short page confirms the end.
 */

try {
  require('dotenv').config();
} catch (_) {
  // dotenv not installed — rely on env vars being set externally
}

const databaseAdapter = require('../services/databaseAdapter');

async function listAllStripeSubscriptions(stripe) {
  const subs = [];
  let startingAfter;
  for (;;) {
    const page = await stripe.subscriptions.list({
      limit: 100,
      status: 'all',
      starting_after: startingAfter,
    });
    subs.push(...page.data);
    if (!page.has_more) break;
    startingAfter = page.data[page.data.length - 1].id;
  }
  return subs;
}

/** Paginate a local table fully — databaseAdapter.find() has no implicit "all rows" mode. */
async function findAllPaginated(modelName, query = {}) {
  const PAGE_SIZE = 200;
  const all = [];
  let skip = 0;
  for (;;) {
    const page = await databaseAdapter.find(modelName, query, { limit: PAGE_SIZE, skip });
    if (!Array.isArray(page) || page.length === 0) break;
    all.push(...page);
    if (page.length < PAGE_SIZE) break;
    skip += PAGE_SIZE;
  }
  return all;
}

/** Issue #2367: current_period_start/end live on the item, not the Subscription, in the pinned API version. */
function resolveStripePeriod(stripeSub) {
  const item = stripeSub.items?.data?.[0];
  return {
    start: item?.current_period_start ?? stripeSub.current_period_start ?? null,
    end: item?.current_period_end ?? stripeSub.current_period_end ?? null,
  };
}

/** Stripe status -> the local status it should map to (mirrors billingService.js's statusMap). */
const STRIPE_TO_LOCAL_STATUS = {
  active: 'active',
  trialing: 'trialing',
  past_due: 'past_due',
  canceled: 'canceled',
  unpaid: 'past_due',
  incomplete: 'trialing',
  incomplete_expired: 'canceled',
  paused: 'paused',
};

async function main() {
  if (!process.env.STRIPE_SECRET_KEY) {
    console.error('STRIPE_SECRET_KEY is required (read-only — no writes are made).');
    process.exitCode = 1;
    return;
  }

  const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

  console.log('Fetching Stripe subscriptions (read-only)...');
  const stripeSubs = await listAllStripeSubscriptions(stripe);
  console.log(`Fetched ${stripeSubs.length} Stripe subscriptions (all products on this shared account).`);

  console.log('Fetching local SubscriptionPlan price ids (to recognize which Stripe subscriptions are ours)...');
  const localPlans = await findAllPaginated('SubscriptionPlan');
  const ourPriceIds = new Set(localPlans.map((p) => p.stripePriceId).filter(Boolean));
  console.log(`OpenCapStack has ${ourPriceIds.size} known Stripe price ids.`);

  console.log('Fetching local Subscription records (paginated, no row-count cap)...');
  const localSubs = await findAllPaginated('Subscription');
  const localByStripeId = new Map();
  for (const row of localSubs) {
    if (row.stripeSubscriptionId) localByStripeId.set(row.stripeSubscriptionId, row);
  }
  console.log(`Fetched ${localSubs.length} local Subscription records (${localByStripeId.size} with a stripeSubscriptionId).`);

  const ours = [];
  const otherProducts = [];
  for (const sub of stripeSubs) {
    const priceId = sub.items?.data?.[0]?.price?.id;
    (ourPriceIds.has(priceId) ? ours : otherProducts).push(sub);
  }

  const missingLocally = [];
  const statusDrift = [];
  const periodDrift = [];

  for (const stripeSub of ours) {
    const local = localByStripeId.get(stripeSub.id);
    if (!local) {
      missingLocally.push(stripeSub.id);
      continue;
    }

    const expectedLocalStatus = STRIPE_TO_LOCAL_STATUS[stripeSub.status] || 'active';
    if (local.status !== expectedLocalStatus) {
      statusDrift.push({
        id: stripeSub.id,
        stripeStatus: stripeSub.status,
        localStatus: local.status,
        expectedLocalStatus,
      });
    }

    const { end: stripePeriodEndSeconds } = resolveStripePeriod(stripeSub);
    const stripePeriodEnd = typeof stripePeriodEndSeconds === 'number'
      ? new Date(stripePeriodEndSeconds * 1000).toISOString()
      : null;
    if (stripePeriodEnd && local.currentPeriodEnd && stripePeriodEnd !== local.currentPeriodEnd) {
      periodDrift.push({ id: stripeSub.id, stripePeriodEnd, localPeriodEnd: local.currentPeriodEnd });
    }
  }

  console.log('\n=== Summary (no Stripe IDs, emails, or amounts below) ===');
  console.log(`Stripe subscriptions on the shared account: ${stripeSubs.length}`);
  console.log(`  Belonging to OpenCapStack (price id match): ${ours.length}`);
  console.log(`  Belonging to another product on this account: ${otherProducts.length} (not evaluated below)`);
  console.log(`OpenCapStack subscriptions missing locally entirely (never synced): ${missingLocally.length}`);
  console.log(`Status drift (Stripe says X, local says Y): ${statusDrift.length}`);
  console.log(`Billing-period drift: ${periodDrift.length}`);

  if (missingLocally.length > 0 || statusDrift.length > 0 || periodDrift.length > 0) {
    console.log(
      '\nDrift found among OpenCapStack\'s own subscriptions. Each entry corresponds to one Stripe ' +
      'subscription whose Stripe state and local OpenCapStack state disagree -- exactly the kind of ' +
      'gap the disabled webhook (#2361) could cause. This script makes NO changes; resolving the drift ' +
      '(e.g. by re-running _syncSubscriptionFromStripe for each affected id) is a separate, deliberate ' +
      'action that should not be automated here.'
    );
  } else {
    console.log('\nNo drift found between Stripe and local records for OpenCapStack\'s own subscriptions.');
  }
}

main().catch((err) => {
  console.error('compare-stripe-subscriptions failed:', err.message);
  process.exitCode = 1;
});
