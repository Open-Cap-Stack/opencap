/**
 * SAFE Conversion Service
 * Feature: Issue #68 - SAFE Conversion Engine
 *
 * ZeroDB-only. ZeroDB has no multi-row transaction primitive, so the round
 * workflows below are sequential and each write stands on its own; a failure
 * part-way through a round leaves the conversions created so far in place,
 * which is why createRoundConversions reports a count rather than claiming
 * atomicity.
 *
 * Issue #931: this file previously carried a `getMongoose()` lazy-require and
 * a MongoDB-transaction branch, which was the FOURTH independent 500 in the
 * conversion feature:
 *
 *   const migrationMode = process.env.MIGRATION_MODE || 'mongodb-only';
 *   const isMongoDBRequired = migrationMode !== 'zerodb-only';
 *   ...
 *   mongoose = require('mongoose');   // <-- threw
 *
 * `mongoose` was removed as a dependency in Phase 6 (Issue #32) — it is not in
 * package.json and not installed — while `MIGRATION_MODE` is set in no env
 * file, so it defaulted to `'mongodb-only'`, `isMongoDBRequired` was `true`,
 * and `getMongoose()` threw `Cannot find module 'mongoose'` on every
 * `createRoundConversions` call. The default pointed at the one mode that
 * could not work, so the "conditional loading" guard protected the mode nobody
 * runs and broke the mode everybody runs.
 *
 * Removed outright rather than flipped to default `'zerodb-only'`: a
 * never-taken branch that requires an absent module is a latent crash, and
 * keeping it would leave the next reader believing transactions are available
 * here. They are not.
 */
const SAFE = require('../models/SAFE');
const SAFEConversion = require('../models/SAFEConversion');
const databaseAdapter = require('./databaseAdapter');
// Issue #1786: ZeroDB returns numeric fields as STRINGS for real rows
// (#1220 measured it on live data), and `+` on strings CONCATENATES. Shared
// util from #1779 — see utils/numericField.js for why it is not a local copy.
const { numericField } = require('../utils/numericField');
// Issue #1786: `calculateMFNTerms` below delegates its COMPARISON RULE here
// rather than keeping a second copy of it — see that method for why the query
// and response shape stay local while the rule does not.
const SAFEDilutionService = require('./safeDilutionService');

class SAFEConversionService {
  /**
   * Calculate conversion for a single SAFE
   */
  static calculateConversion(safeTerms, roundTerms) {
    return SAFEConversion.calculateConversion(safeTerms, roundTerms);
  }

  /**
   * Preview conversions for all eligible SAFEs in a funding round
   */
  static async previewRoundConversions(companyId, roundTerms) {
    // Find all funded SAFEs eligible for conversion.
    //
    // Issue #931: this used to chain `.populate('investorId', 'name email')`.
    // `.populate()` is a Mongoose query-builder method, and `models/SAFE` is a
    // ZeroDB model whose `find()` resolves to a plain array — so there was no
    // `.populate` to call and this threw
    // `SAFE.find(...).populate is not a function` for EVERY caller, including
    // super_admin. That made `conversion/preview` and, because
    // `createRoundConversions` calls through here, `conversion/create` return
    // 500 unconditionally: no SAFE conversion could be previewed or created
    // through the API at all. MongoDB-era leftover, not introduced by #898.
    //
    // The populate is also dead weight, not just broken: `investorName` is
    // already denormalised onto the SAFE row (`models/SAFE.js:19`, required),
    // so nothing downstream ever needed the joined investor document. Dropping
    // it needs no replacement lookup.
    const eligibleSAFEs = await SAFE.find({
      companyId,
      status: 'funded'
    });

    const previews = [];
    let totalShares = 0;
    let totalInvestment = 0;

    for (const safe of eligibleSAFEs) {
      const safeTerms = {
        safeType: safe.safeType,
        investmentAmount: safe.investmentAmount,
        valuationCap: safe.valuationCap,
        discountRate: safe.discountRate
      };

      const calculation = this.calculateConversion(safeTerms, roundTerms);

      previews.push({
        // Issue #931: was `safe._id`. ZeroDB rows carry `row_id` and never
        // `_id` (databaseAdapter flattens a row as `{...row_data, row_id}`), so
        // this was always `undefined` — and it is written straight into
        // `SAFEConversion.safeId`, a REQUIRED field that `executeConversion`
        // later resolves the SAFE by. `safeId` is the business key the rest of
        // the codebase keys SAFEs on, so it is what belongs here; `row_id` is a
        // storage detail that should not leak into a conversion record.
        safeId: safe.safeId,
        safeIdentifier: safe.safeId,
        // Issue #931: was `safe.investorId._id`. `investorId` is declared
        // `'string'` on the model (`models/SAFE.js:18`) — the `._id`
        // dereference only ever worked against the populated Mongoose document
        // the line above pretended to produce. On a real row it is `undefined`,
        // and on a row with no investorId at all it throws TypeError, which
        // would have been the NEXT 500 after the populate was removed.
        investorId: safe.investorId ?? null,
        investorName: safe.investorName,
        investmentAmount: safe.investmentAmount,
        safeType: safe.safeType,
        valuationCap: safe.valuationCap,
        discountRate: safe.discountRate,
        calculation,
        sharesIssued: calculation.sharesIssued,
        effectivePrice: calculation.effectivePrice,
        methodUsed: calculation.methodUsed,
        proRataEligible: safe.proRataRights
      });

      totalShares += calculation.sharesIssued;
      // Issue #1786: was `+= safe.investmentAmount`. `investmentAmount` comes
      // off a ZeroDB row as a STRING, and `+=` on a string concatenates:
      // "250000" then "500000" accumulated to "0250000500000" rather than
      // 750000. Same defect as #1779's `safeDilutionService:232`, and LIVE —
      // `previewRoundConversions` is reached by
      // POST /api/v1/safes/company/:companyId/conversion/preview
      // (routes/v1/safeRoutes.js:69), and `createRoundConversions` calls
      // through here, so `totalInvestment` is a figure a founder reads before
      // signing a round.
      //
      // `calculation.sharesIssued` above needs no coercion: it is computed by
      // `SAFEConversion.calculateConversion` via `Math.floor(... / ...)`, and
      // division coerces where `+` does not. That asymmetry is the whole
      // reason this family hides — only the additions are wrong, so the file
      // looks internally consistent.
      totalInvestment += numericField(safe.investmentAmount);
    }

    // Calculate dilution impact.
    //
    // Issue #931: guarded against a zero denominator. With no eligible SAFEs
    // and a `fullyDilutedShares` of 0 (or absent from the body — the route does
    // not require it), `0 / 0 * 100` is NaN, which serialises to `null` in the
    // JSON response and renders as a blank dilution figure rather than "0%".
    // A preview is the number a founder reads before signing a round, so an
    // empty-but-valid preview must report 0, not nothing.
    const postConversionShares = (roundTerms.fullyDilutedShares || 0) + totalShares;
    const dilutionFromSAFEs = postConversionShares > 0
      ? (totalShares / postConversionShares) * 100
      : 0;

    return {
      eligibleSAFEsCount: eligibleSAFEs.length,
      totalInvestment,
      totalSharesFromConversion: totalShares,
      dilutionFromSAFEs,
      roundTerms,
      previews
    };
  }

  /**
   * Create conversion records for a funding round.
   *
   * Issue #931: not transactional. ZeroDB has no multi-row transaction, and the
   * `getMongoose()`/`startSession()` scaffolding that claimed otherwise threw
   * `Cannot find module 'mongoose'` on every call (see the file header), so no
   * caller ever reached the body. Conversions are created one at a time and a
   * mid-round failure leaves the earlier ones persisted — hence the returned
   * `conversionsCreated` count, which the caller should compare against the
   * preview's `eligibleSAFEsCount`.
   */
  static async createRoundConversions(companyId, fundingRoundId, roundTerms, shareClassId, userId) {
    // Get preview data
    const preview = await this.previewRoundConversions(companyId, roundTerms);

    const conversions = [];

    for (const previewItem of preview.previews) {
      // Issue #931: was `new SAFEConversion({...})` followed by
      // `conversion.save()`. `models/SAFEConversion.js` exports an OBJECT
      // LITERAL of statics (line 109), not a class or a Mongoose model, so
      // `new SAFEConversion(...)` throws `SAFEConversion is not a
      // constructor` and there is no `.save()` to follow it with. This is a
      // second, independent 500 in `conversion/create` beyond the
      // `.populate()` one in the preview it calls — which is why the issue's
      // "no SAFE conversion can be created through the API at all" held even
      // after the preview was fixed.
      //
      // `SAFEConversion.create` generates the `conversionId` and defaults
      // `status`/`calculatedAt`/`metadata`, so it replaces both the
      // construction and the save.
      const conversion = await SAFEConversion.create({
        safeId: previewItem.safeId,
        companyId,
        fundingRoundId,
        investorId: previewItem.investorId,
        investorName: previewItem.investorName,
        safeTerms: {
          safeType: previewItem.safeType,
          investmentAmount: previewItem.investmentAmount,
          valuationCap: previewItem.valuationCap,
          discountRate: previewItem.discountRate,
          proRataRights: previewItem.proRataEligible
        },
        roundTerms: {
          roundName: roundTerms.roundName,
          roundType: roundTerms.roundType,
          preMoneyValuation: roundTerms.preMoneyValuation,
          pricePerShare: roundTerms.pricePerShare,
          fullyDilutedShares: roundTerms.fullyDilutedShares,
          totalRoundSize: roundTerms.totalRoundSize
        },
        calculation: previewItem.calculation,
        shareClassId,
        shareClassName: roundTerms.shareClassName,
        sharesIssued: previewItem.sharesIssued,
        pricePerShare: previewItem.effectivePrice,
        proRata: {
          eligible: previewItem.proRataEligible,
          allocationAmount: previewItem.proRataEligible
            ? this.calculateProRataAllocation(previewItem, roundTerms)
            : null
        },
        createdBy: userId
      });

      // Issue #931: the `session ? save({session}) : save()` branch is gone
      // along with the Mongoose document — the `SAFEConversion.create` above
      // IS the write.
      conversions.push(conversion);
    }

    return {
      conversionsCreated: conversions.length,
      totalShares: preview.totalSharesFromConversion,
      totalInvestment: preview.totalInvestment,
      conversions
    };
  }

  /**
   * Calculate pro-rata allocation for an investor
   */
  static calculateProRataAllocation(conversionPreview, roundTerms) {
    if (!roundTerms.totalRoundSize) return null;

    // Pro-rata based on ownership percentage
    const ownershipPercent = conversionPreview.calculation.ownershipPercentage / 100;
    return Math.round(roundTerms.totalRoundSize * ownershipPercent);
  }

  /**
   * Approve all pending conversions for a round
   *
   * Issue #1771 (part 2): `companyId` is REQUIRED. This selected on
   * `fundingRoundId` alone — a caller-chosen grouping key, not a tenancy
   * boundary — so it approved EVERY pending conversion sharing that key across
   * all tenants. Measured before the fix: two pending conversions in different
   * companies, both approved, `approvedCount: 2`.
   *
   * Routed through `SAFEConversion.getPendingForRound` rather than keeping the
   * inline `find`, so the scoping has exactly one definition. The inline query
   * here is why part (1) of #1771 missed this call site: the model method it
   * duplicates was on the list and this copy was not.
   *
   * An empty result for a round where the caller owns no conversions is the
   * correct answer and is deliberately indistinguishable from a nonexistent
   * round — no error reveals that OTHER companies hold conversions under the
   * key, matching the 404-not-403 anti-enumeration choice in
   * controllers/safeController.js.
   *
   * @param {string} fundingRoundId
   * @param {string} userId
   * @param {string} companyId - Owning company; required
   */
  static async approveRoundConversions(fundingRoundId, userId, companyId) {
    const pendingConversions = await SAFEConversion.getPendingForRound(
      fundingRoundId, companyId
    );

    const results = [];
    for (const conversion of pendingConversions) {
      // Issue #931: was `conversion.approve(userId)` — the same
      // instance-method-on-a-plain-row mistake as executeConversion below.
      // `approve` is a static with the id first: `approve(conversionId, userId)`
      // (models/SAFEConversion.js:134). Called the old way it threw
      // `conversion.approve is not a function`, so the approve step of the
      // round workflow was 500 too — a conversion could never advance from
      // `pending` to `approved`, which is itself a precondition of
      // `executeConversion`.
      await SAFEConversion.approve(conversion.conversionId, userId);
      results.push({
        conversionId: conversion.conversionId,
        investorName: conversion.investorName,
        status: 'approved'
      });
    }

    return {
      approvedCount: results.length,
      results
    };
  }

  /**
   * Execute a single conversion
   *
   * @param {string} conversionId
   * @param {string} userId
   * @param {string|null} equityGrantId
   * @param {string|null} expectedCompanyId - Issue #898: when supplied, the
   *   conversion must belong to this company or the call throws before any
   *   equity is issued. The controller authorizes the caller, but this lookup
   *   was a bare findOne with no company constraint anywhere in the call chain,
   *   so a future caller that forgets to check would silently re-open a
   *   cross-tenant WRITE that issues shares and mutates cap table state.
   *
   *   Issue #1771 (part 2) CORRECTS what this comment used to say. It read:
   *   "Optional, so the internal executeRoundConversions batch — already scoped
   *   by fundingRoundId — keeps working unchanged." That premise was false.
   *   `fundingRoundId` is a caller-chosen grouping key; selecting on it alone
   *   matched every tenant's conversions sharing the key, so the batch was the
   *   LEAST scoped caller rather than an already-scoped one. The optional
   *   default therefore bought nothing and actively argued against adding the
   *   guard — which is the specific way this stayed open: part (1) of #1771 read
   *   this comment, trusted it, and scoped the batch's severity down because of
   *   it. `executeRoundConversions` now passes `companyId` through, so the
   *   parameter is supplied on every path.
   *
   *   Still optional in SIGNATURE, and that is now the only honest reason: the
   *   single production caller (controllers/safeController.js:1090) passes
   *   `null` DELIBERATELY for a platform role, to keep platform-wide access. So
   *   `null` here means "the caller authorized this without a company
   *   constraint", not "the caller forgot". Making it required would break that
   *   intent, which is why the round batch below is the thing that changed
   *   instead of this signature.
   */
  static async executeConversion(conversionId, userId, equityGrantId = null, expectedCompanyId = null) {
    const conversion = await SAFEConversion.findOne({ conversionId });
    if (!conversion) {
      throw new Error('Conversion not found');
    }

    // Indistinguishable from "not found", so conversionIds at other companies
    // cannot be enumerated through this path.
    if (expectedCompanyId && conversion.companyId
        && conversion.companyId !== expectedCompanyId) {
      throw new Error('Conversion not found');
    }

    // Execute the conversion.
    //
    // Issue #931: was `conversion.execute(userId, equityGrantId)`. Two separate
    // MongoDB-era mistakes in one line, both of which threw:
    //
    //  1. `conversion` is a PLAIN ROW. `SAFEConversion.findOne` resolves to the
    //     flattened ZeroDB object, and `models/SAFEConversion.js` is an object
    //     literal of statics (line 109) with no document class and no
    //     prototype methods — so `conversion.execute` is `undefined` and this
    //     threw `conversion.execute is not a function`.
    //  2. Even reached correctly, the signature is
    //     `execute(conversionId, userId, equityGrantId)` — id FIRST. The old
    //     call passed `userId` where `conversionId` was expected, so it would
    //     have looked up a conversion by the user's id.
    //
    // Same cause as the `.populate()` in previewRoundConversions above: this
    // file was written against Mongoose documents and never retested after the
    // ZeroDB migration, which is why the whole conversion feature was 500 end
    // to end rather than just at preview.
    const executed = await SAFEConversion.execute(conversionId, userId, equityGrantId);

    // Update the SAFE status.
    //
    // Issue #931: was `SAFE.findById(conversion.safeId)`.
    // `ZeroDBModel.findById` filters on `{ _id: id }` and falls back to
    // `item._id === id` — and ZeroDB rows have no `_id` under any path, so this
    // resolved to `null` for every conversion that has ever run. Because the
    // result is consumed under `if (safe)`, the failure was SILENT: the
    // conversion flipped to `executed` while the SAFE it converted stayed
    // `funded` forever, leaving the two records permanently disagreeing about
    // whether the investor's SAFE had converted.
    //
    // `conversion.safeId` holds the SAFE's business key (`safeId`), so look it
    // up by that field. Note this only started holding a real value with the
    // `safe._id` -> `safe.safeId` fix in previewRoundConversions above; before
    // that it was `undefined`, so this lookup had two independent reasons to
    // miss.
    const safe = conversion.safeId
      ? await SAFE.findOne({ safeId: conversion.safeId })
      : null;
    if (safe) {
      // Issue #931: `recordConversion` is likewise a static with the id first —
      // `recordConversion(safeId, conversionData, userId)` (models/SAFE.js:299).
      // The old `safe.recordConversion(data, userId)` both called a method the
      // row does not have and omitted the id argument.
      await SAFE.recordConversion(conversion.safeId, {
        fundingRoundId: conversion.fundingRoundId,
        shareClassId: conversion.shareClassId,
        shares: conversion.sharesIssued,
        pricePerShare: conversion.pricePerShare,
        methodUsed: conversion.calculation?.methodUsed,
        effectivePrice: conversion.calculation?.effectivePrice,
        calculationDetails: conversion.calculation
      }, userId);
    }

    // Return the post-execution row rather than the pre-execution snapshot, so
    // the caller sees status 'executed'/executedAt rather than the 'approved'
    // state read before the write.
    return executed || conversion;
  }

  /**
   * Execute all approved conversions for a round
   *
   * Issue #1771 (part 2): `companyId` is REQUIRED, and this is the severe one.
   * Executing a conversion ISSUES EQUITY and writes `SAFE.recordConversion`, so
   * an unscoped round execute finalized every tenant's approved conversions
   * sharing the grouping key into real shares. Measured before the fix: two
   * approved conversions in different companies, both executed,
   * `executedCount: 2`.
   *
   * TWO layers, deliberately:
   *
   *  1. The LIST is scoped, so a foreign conversionId never reaches
   *     `executeConversion` at all. This is the layer that bounds the damage —
   *     #898 established for the single-conversion path that a check placed
   *     after the service call is worthless because the equity is already
   *     issued, and the same holds here.
   *  2. `companyId` is also passed through as `expectedCompanyId`, so the
   *     per-row execute re-asserts tenancy on the record it actually loaded.
   *
   * Either alone suffices today. Both together survive one of them being
   * edited, and (2) is what finally gives #898's parameter a caller on this
   * path — see the correction in its doc comment above.
   *
   * @param {string} fundingRoundId
   * @param {string} userId
   * @param {boolean} createEquityGrants
   * @param {string} companyId - Owning company; required
   */
  static async executeRoundConversions(
    fundingRoundId, userId, createEquityGrants = false, companyId
  ) {
    // Routed through the model's scoped selector rather than scoping inline, so
    // the tenancy rule has ONE definition. An inline copy here is exactly how
    // the approve path above drifted out of part (1)'s list.
    const approvedConversions = await SAFEConversion.getApprovedForRound(
      fundingRoundId, companyId
    );

    const results = [];
    for (const conversion of approvedConversions) {
      try {
        // In a real implementation, this would create equity grants
        let equityGrantId = null;
        if (createEquityGrants) {
          // equityGrantId = await this.createEquityGrant(conversion);
        }

        // Issue #1771 (part 2): layer (2). The list above is already scoped, so
        // this is defence in depth on the record `executeConversion` re-loads.
        await this.executeConversion(
          conversion.conversionId, userId, equityGrantId, companyId
        );

        results.push({
          conversionId: conversion.conversionId,
          investorName: conversion.investorName,
          sharesIssued: conversion.sharesIssued,
          status: 'executed'
        });
      } catch (error) {
        results.push({
          conversionId: conversion.conversionId,
          investorName: conversion.investorName,
          status: 'failed',
          error: error.message
        });
      }
    }

    return {
      executedCount: results.filter(r => r.status === 'executed').length,
      failedCount: results.filter(r => r.status === 'failed').length,
      results
    };
  }

  /**
   * Get conversion summary for a company
   */
  static async getCompanyConversionSummary(companyId) {
    const conversions = await SAFEConversion.find({ companyId });

    const summary = {
      total: conversions.length,
      byStatus: {},
      totalSharesIssued: 0,
      totalInvestmentConverted: 0,
      byMethod: {}
    };

    for (const conversion of conversions) {
      // Count by status
      summary.byStatus[conversion.status] = (summary.byStatus[conversion.status] || 0) + 1;

      // Sum executed conversions
      if (conversion.status === 'executed') {
        // Issue #2034: was bare `+= conversion.sharesIssued` and
        // `+= conversion.safeTerms.investmentAmount`. Both come off a ZeroDB
        // row as STRINGS (#1220) and `+=` on a string CONCATENATES, so two
        // conversions of 100,000 and 250,000 shares accumulated to
        // '0100000250000' — a hundred billion shares — rather than 350,000,
        // and $250k + $500k to '0250000500000' rather than $750k.
        //
        // The identical defect #1786 fixed fourteen lines into this same file,
        // which documents the family at :121-137. This function was simply
        // never reached by that sweep.
        //
        // Fixed although no caller exists — the only reference outside this
        // file is a jest mock at
        // tests/security/safeConversionOwnership.test.js:46, which stubs it and
        // never calls the real implementation. This file's own standard
        // applies: a dead function that is silently wrong is worse than no
        // function, because whoever wires it up reasonably assumes it works.
        // The same reasoning already covered `calculateMultiSAFEDilution` and
        // `calculateMFNTerms`.
        summary.totalSharesIssued += numericField(conversion.sharesIssued);
        summary.totalInvestmentConverted += numericField(conversion.safeTerms?.investmentAmount);

        // Count by method
        //
        // Issue #2034: `?.` added. This read `conversion.calculation.methodUsed`
        // and `conversion.safeTerms.investmentAmount` bare, so a conversion row
        // missing either sub-object threw a TypeError and took down the whole
        // summary — not a wrong number, no number at all. Neither nested object
        // is guaranteed present on a stored row (#1189: declared `required` is
        // never enforced), and this reads the SHARED securities table, so a row
        // shaped by a sibling model can reach here.
        const method = conversion.calculation?.methodUsed;
        if (method !== undefined && method !== null) {
          summary.byMethod[method] = (summary.byMethod[method] || 0) + 1;
        }
      }
    }

    return summary;
  }

  /**
   * Model MFN conversion - find best terms among all SAFEs
   *
   * Issue #1786: the comparison loop that stood here was a byte-for-byte copy
   * of `SAFEDilutionService.calculateMFNTerms`, carrying the identical
   * lexicographic defect that #1779 fixed in that copy and not this one:
   *
   *     '9000000' < '10000000'  ->  false   (9M < 10M is true)
   *     '20' > '9'              ->  false   (20 > 9  is true)
   *
   * So on real rows — which store these as STRINGS (#1220) — MFN selected the
   * HIGHER cap and the LOWER discount, the worse term on both axes, while
   * still reporting a result that looked authoritative. An MFN ("Most Favored
   * Nation") clause is a contractual promise that an early investor receives
   * the best terms granted to any later investor, so this computed the
   * opposite of the obligation.
   *
   * LATENT, NOT LIVE: neither copy has a caller
   * (`grep -rn 'calculateMFNTerms' controllers/ routes/` finds none). Said
   * plainly so this is not read as a second live MFN bug.
   *
   * DELEGATED RATHER THAN DELETED OR RE-COERCED. I intended to delete the
   * duplicate, and checked before doing it: the two are NOT interchangeable.
   * This one takes a `companyId` and queries, returns `safesAnalyzed`, and
   * applies a real `safeType: { $ne: 'mfn' }` exclusion that the other has no
   * equivalent for — deleting it would have silently lost that exclusion.
   * Equally, coercing both copies would have preserved the exact trap that
   * produced this bug: one implementation fixed, its twin not.
   *
   * So the QUERY and the response shape stay here (they are genuinely this
   * service's), and the COMPARISON RULE now has exactly one definition.
   */
  static async calculateMFNTerms(companyId) {
    const safes = await SAFE.find({
      companyId,
      status: 'funded',
      safeType: { $ne: 'mfn' }
    });

    const best = SAFEDilutionService.calculateMFNTerms(safes);

    return {
      valuationCap: best.valuationCap,
      discountRate: best.discountRate,
      safesAnalyzed: safes.length
    };
  }
}

module.exports = SAFEConversionService;
