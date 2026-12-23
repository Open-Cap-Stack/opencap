#!/usr/bin/env node

/**
 * Compare Stripe subscriptions against OpenCapStack's local records.
 *
 * READ-ONLY. Makes no writes to Stripe or to local data — lists Stripe
 * subscriptions and local Subscription/StripeCustomer rows, and reports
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

async function loadLocalSubscriptionsBySripeId() {
  const all = await databaseAdapter.find('Subscription', {});
  const byStripeId = new Map();
  for (const row of all) {
    if (row.stripeSubscriptionId) byStripeId.set(row.stripeSubscriptionId, row);
  }
  return byStripeId;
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
  console.log(`Fetched ${stripeSubs.length} Stripe subscriptions.`);

  console.log('Fetching local Subscription records...');
  const localByStripeId = await loadLocalSubscriptionsBySripeId();
  console.log(`Fetched ${localByStripeId.size} local Subscription records with a stripeSubscriptionId.`);

  const missingLocally = [];
  const statusDrift = [];
  const periodDrift = [];

  for (const stripeSub of stripeSubs) {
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

    const stripePeriodEnd = stripeSub.current_period_end
      ? new Date(stripeSub.current_period_end * 1000).toISOString()
      : null;
    if (stripePeriodEnd && local.currentPeriodEnd && stripePeriodEnd !== local.currentPeriodEnd) {
      periodDrift.push({ id: stripeSub.id, stripePeriodEnd, localPeriodEnd: local.currentPeriodEnd });
    }
  }

  console.log('\n=== Summary (no Stripe IDs, emails, or amounts below) ===');
  console.log(`Stripe subscriptions checked: ${stripeSubs.length}`);
  console.log(`Missing locally entirely (never synced): ${missingLocally.length}`);
  console.log(`Status drift (Stripe says X, local says Y): ${statusDrift.length}`);
  console.log(`Billing-period drift: ${periodDrift.length}`);

  if (missingLocally.length > 0 || statusDrift.length > 0 || periodDrift.length > 0) {
    console.log(
      '\nDrift found. Each entry above corresponds to one Stripe subscription whose Stripe ' +
      'state and local OpenCapStack state disagree -- exactly the kind of gap the disabled ' +
      'webhook (#2361) could cause. This script makes NO changes; resolving the drift (e.g. ' +
      'by re-running _syncSubscriptionFromStripe for each affected id) is a separate, deliberate ' +
      'action that should not be automated here.'
    );
  } else {
    console.log('\nNo drift found between Stripe and local records.');
  }
}

main().catch((err) => {
  console.error('compare-stripe-subscriptions failed:', err.message);
  process.exitCode = 1;
});
