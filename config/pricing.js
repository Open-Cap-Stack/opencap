/**
 * Server-side pricing. The ONLY source of truth for amounts the platform sets.
 *
 * Issue #1223: `createReviewPaymentIntent` read the charge amount from
 * `req.body` (`const reviewAmount = amount || 99900`), so a caller paid
 * whatever they sent — `{ amount: 1 }` bought a $999 409A review for one cent.
 *
 * That is a different class from everything else in this sweep: not
 * cross-tenant ACCESS but VALUE TAMPERING on a fixed-price transaction. And it
 * is self-legitimising in the same way as #1197's forged principal — the
 * PaymentIntent produced is genuine, succeeds, carries correct metadata, and
 * the accountant's Connect split is computed from the tampered figure. Nothing
 * downstream has reason to question it, and no ownership check would catch it,
 * because ownership is not what is wrong.
 *
 * This file exists rather than a third literal because 99900 was ALREADY
 * duplicated across controllers/accountantController.js and
 * controllers/valuation409AController.js. Two copies of a price is its own bug:
 * they can drift, and a caller charged one figure while the invoice says
 * another is worse than either number being wrong. Adding a third copy to fix
 * a tampering bug would have been a poor trade.
 *
 * Amounts are in the smallest currency unit (cents), matching Stripe's API, so
 * there is no unit conversion anywhere and no rounding to get wrong.
 */

/** 409A valuation report, including accountant review and sign-off. */
const VALUATION_409A_REVIEW_CENTS = 99900;

/** Currency for all platform-set prices above. */
const PLATFORM_CURRENCY = 'usd';

module.exports = {
  VALUATION_409A_REVIEW_CENTS,
  PLATFORM_CURRENCY
};
