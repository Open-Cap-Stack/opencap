/**
 * SecondaryTransaction Service
 * Issue #103: Create Secondary Transaction Model
 *
 * Business logic for secondary share transactions including:
 * - Creating and managing market listings
 * - Processing transactions between stakeholders
 * - Fee calculations
 * - Report generation
 */

const databaseAdapter = require('./databaseAdapter');
const { COMPANY_ID_ALIASES } = require('../middleware/companyScope');
const { v4: uuidv4 } = require('uuid');
// Issue #2125: share counts and dollar amounts are declared `type: 'number'`
// but ZeroDB returns them as STRINGS (#1220), and `+` CONCATENATES — so
// `getMarketStatistics` reported an average price per share of $24.8M instead
// of $5,000. Shared helper rather than a local coercion, per #1784.
const { numericField } = require('../utils/numericField');

/**
 * Issue #1179 — every by-ID method here fetched and mutated rows by business
 * id alone, with no company-ownership check anywhere in the file.
 *
 * NOT EXPLOITABLE TODAY. No controller and no route references this service;
 * verified by grepping controllers/, routes/, app.js and services/. It is dead
 * code, so this fix is pre-emptive — the same "unmounted landmine" shape as
 * #949 and #1095.
 *
 * Both models DO carry tenancy (`companyId: { required: true }` on
 * SecondaryMarketListing and SecondaryTransaction), so unlike #1073/#1044/#1159
 * there is a real field to compare against. This is a #1188 "the check is
 * missing" case rather than "nothing to check against".
 *
 * THE DEFAULT IS THE WHOLE POINT OF THE FIX
 *
 * The hazard in hardening a service with no callers is that an OPTIONAL
 * companyId which confines only when supplied recreates the landmine: whoever
 * writes the controller later gets unscoped behaviour by omission, and their
 * tests pass. So omitting the company is REFUSED, and a deliberate
 * cross-company read must name the PLATFORM sentinel explicitly.
 *
 *   concrete id -> confine to that company
 *   PLATFORM    -> explicit, deliberate cross-company access
 *   undefined   -> refused
 *
 * PLATFORM is a Symbol rather than a string so that no company id can ever
 * collide with it.
 *
 * Severity had this been wired up: these rows carry seller identity, pricing
 * and the full interestedBuyers list, and the mutating methods withdraw,
 * complete, cancel and approve secondary-market transactions.
 */
const PLATFORM = Symbol('secondaryTransaction.platformWideAccess');

/**
 * Issue #1673: the six spellings come from the shared list, not a local copy.
 *
 * This file carried its own correct copy. The hazard is not that it was wrong
 * — it is that a correction to the shared list does not reach a copy, and #970
 * was exactly such a correction (it ADDED `ownerCompanyId` and
 * `ParentCompanyID`). A seventh spelling would leave this file enforcing six
 * while reading as hardened.
 */
const TENANCY_ALIASES = COMPANY_ID_ALIASES;

const rowCompanyId = (row) => {
  if (!row || typeof row !== 'object') return null;
  for (const alias of TENANCY_ALIASES) {
    if (row[alias]) return row[alias];
  }
  return null;
};

/**
 * Returns the row when the caller may act on it, otherwise null.
 * A row whose tenancy cannot be determined is refused (#970) rather than
 * shared, and an absent `companyId` argument is refused rather than widened.
 */
const ownedOrNull = (row, companyId) => {
  if (!row) return null;
  if (companyId === PLATFORM) return row;
  if (!companyId) return null;
  return rowCompanyId(row) === companyId ? row : null;
};

class SecondaryTransactionService {
  /**
   * Issue #1179: the explicit sentinel for deliberate cross-company access.
   * Exported so a future controller must name the intent rather than omit an
   * argument.
   */
  static PLATFORM = PLATFORM;
  /**
   * Fee rates for different transaction types (as percentages)
   */
  static FEE_RATES = {
    private_sale: { platform: 1.5, legal: 0.5 },
    tender_offer: { platform: 1.0, legal: 0.75 },
    rofr_exercise: { platform: 1.0, legal: 0.5 },
    gift: { platform: 0.25, legal: 0.25 },
    estate_transfer: { platform: 0.5, legal: 0.5 },
    company_buyback: { platform: 0.5, legal: 0.25 }
  };

  /**
   * Generate a unique listing ID
   * @returns {string}
   */
  static generateListingId() {
    return `LST-${uuidv4().slice(0, 8).toUpperCase()}`;
  }

  /**
   * Generate a unique transaction ID
   * @returns {string}
   */
  static generateTransactionId() {
    return `TXN-${uuidv4().slice(0, 8).toUpperCase()}`;
  }

  /**
   * Create a new market listing for selling shares
   * @param {Object} listingData - Listing data
   * @returns {Object} Created listing
   */
  static async createListing(listingData) {
    const listing = {
      ...listingData,
      listingId: listingData.listingId || this.generateListingId(),
      status: listingData.status || 'active',
      sharesAvailable: listingData.sharesAvailable || listingData.numberOfShares,
      listedAt: new Date()
    };

    // Calculate price per share if not provided
    if (listing.askingPrice && listing.numberOfShares && !listing.pricePerShare) {
      listing.pricePerShare = listing.askingPrice / listing.numberOfShares;
    }

    return await databaseAdapter.create('SecondaryMarketListing', listing);
  }

  /**
   * Update an existing listing
   * @param {string} listingId - Listing ID
   * @param {Object} updateData - Update data
   * @returns {Object|null} Updated listing or null if not found
   */
  static async updateListing(listingId, updateData, companyId) {
    // Issue #1179: fetch and check ownership BEFORE writing. A refusal that
    // arrives after findByIdAndUpdate has already mutated another company's
    // listing is not a refusal.
    const existing = await databaseAdapter.findById('SecondaryMarketListing', listingId);
    if (!ownedOrNull(existing, companyId)) return null;

    // Tenancy is never reassignable through an update payload: moving a row to
    // another company is self-legitimising, since every later ownership check
    // then agrees (#1161/#1162).
    const safeUpdate = { ...updateData };
    for (const alias of TENANCY_ALIASES) delete safeUpdate[alias];

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryMarketListing',
      listingId,
      { ...safeUpdate, updatedAt: new Date() },
      { new: true }
    );
  }

  /**
   * Get a listing by ID
   * @param {string} listingId - Listing ID
   * @returns {Object|null} Listing or null
   */
  static async getListingById(listingId, companyId) {
    // Issue #1179: null for both "absent" and "not yours", so the result
    // cannot be used as an id oracle.
    const listing = await databaseAdapter.findById('SecondaryMarketListing', listingId);
    return ownedOrNull(listing, companyId);
  }

  /**
   * Get listings with optional filters
   * @param {Object} filters - Filter criteria
   * @returns {Array} List of listings
   */
  static async getListings(filters = {}) {
    const query = {};

    if (filters.companyId) query.companyId = filters.companyId;
    if (filters.sellerId) query.sellerId = filters.sellerId;
    if (filters.shareClassId) query.shareClassId = filters.shareClassId;
    if (filters.status) query.status = filters.status;
    if (filters.visibility) query.visibility = filters.visibility;

    return await databaseAdapter.find('SecondaryMarketListing', query, {
      sort: { listedAt: -1 }
    });
  }

  /**
   * Express interest in a listing
   * @param {Object} interestData - Interest data
   * @returns {Object} Updated listing
   */
  static async expressInterest(interestData) {
    const { listingId, buyerId, buyerName, offeredPrice, offeredShares, message, companyId } = interestData;

    const fetched = await databaseAdapter.findById('SecondaryMarketListing', listingId);

    // Issue #1179: without this, a buyer at any company could both write into
    // another tenant's interestedBuyers array and read the whole listing —
    // seller, pricing, rival buyers — back out of the response.
    const listing = ownedOrNull(fetched, companyId);

    if (!listing) {
      throw new Error('Listing not found');
    }

    if (listing.status !== 'active' && listing.status !== 'partially_sold') {
      throw new Error('Listing is not active');
    }

    // Build the update for interested buyers
    const interestedBuyers = listing.interestedBuyers || [];
    const existingBuyerIndex = interestedBuyers.findIndex(b => b.buyerId === buyerId);

    const buyerInterest = {
      buyerId,
      buyerName,
      offeredPrice,
      offeredShares,
      message,
      expressedAt: new Date(),
      status: 'interested'
    };

    if (existingBuyerIndex >= 0) {
      interestedBuyers[existingBuyerIndex] = buyerInterest;
    } else {
      interestedBuyers.push(buyerInterest);
    }

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryMarketListing',
      listingId,
      { interestedBuyers },
      { new: true }
    );
  }

  /**
   * Withdraw a listing from the market
   * @param {string} listingId - Listing ID
   * @param {string} withdrawnBy - User ID who withdrew
   * @returns {Object} Updated listing
   */
  static async withdrawListing(listingId, withdrawnBy, companyId) {
    const fetched = await databaseAdapter.findById('SecondaryMarketListing', listingId);
    const listing = ownedOrNull(fetched, companyId);   // Issue #1179

    if (!listing) {
      throw new Error('Listing not found');
    }

    if (listing.status !== 'active' && listing.status !== 'partially_sold') {
      throw new Error('Listing cannot be withdrawn');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryMarketListing',
      listingId,
      {
        status: 'withdrawn',
        withdrawnAt: new Date(),
        updatedBy: withdrawnBy
      },
      { new: true }
    );
  }

  /**
   * Initiate a new transaction
   * @param {Object} transactionData - Transaction data
   * @returns {Object} Created transaction
   */
  static async initiateTransaction(transactionData) {
    const transaction = {
      ...transactionData,
      transactionId: transactionData.transactionId || this.generateTransactionId(),
      status: 'pending',
      totalAmount: transactionData.totalAmount || (transactionData.numberOfShares * transactionData.pricePerShare),
      initiatedAt: new Date()
    };

    return await databaseAdapter.create('SecondaryTransaction', transaction);
  }

  /**
   * Get a transaction by ID
   * @param {string} transactionId - Transaction ID
   * @returns {Object|null} Transaction or null
   */
  static async getTransactionById(transactionId, companyId) {
    const transaction = await databaseAdapter.findById('SecondaryTransaction', transactionId);
    return ownedOrNull(transaction, companyId);   // Issue #1179
  }

  /**
   * Complete a transaction
   * @param {string} transactionId - Transaction ID
   * @param {Object} completionData - Additional completion data
   * @returns {Object} Updated transaction
   */
  static async completeTransaction(transactionId, completionData = {}, companyId) {
    const fetched = await databaseAdapter.findById('SecondaryTransaction', transactionId);
    const transaction = ownedOrNull(fetched, companyId);   // Issue #1179

    if (!transaction) {
      throw new Error('Transaction not found');
    }

    const completableStatuses = ['pending', 'approved', 'in_escrow'];
    if (!completableStatuses.includes(transaction.status)) {
      throw new Error('Transaction cannot be completed');
    }

    const safeCompletionData = { ...completionData };
    for (const alias of TENANCY_ALIASES) delete safeCompletionData[alias];

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryTransaction',
      transactionId,
      {
        status: 'completed',
        completedAt: new Date(),
        settlementDate: completionData.settlementDate || new Date(),
        // Issue #1179: completionData is spread wholesale, so it could carry a
        // companyId and MOVE the transaction to another tenant — the
        // resolve-then-spread shape from #1128, in a new place. Tenancy keys
        // are stripped so the ownership check above cannot be undone by the
        // very payload it just authorised.
        ...safeCompletionData
      },
      { new: true }
    );
  }

  /**
   * Cancel a transaction
   * @param {string} transactionId - Transaction ID
   * @param {string} reason - Cancellation reason
   * @param {string} canceledBy - User ID who canceled
   * @returns {Object} Updated transaction
   */
  static async cancelTransaction(transactionId, reason, canceledBy, companyId) {
    const fetched = await databaseAdapter.findById('SecondaryTransaction', transactionId);
    const transaction = ownedOrNull(fetched, companyId);   // Issue #1179

    if (!transaction) {
      throw new Error('Transaction not found');
    }

    const cancelableStatuses = ['pending', 'approved', 'in_escrow'];
    if (!cancelableStatuses.includes(transaction.status)) {
      throw new Error('Transaction cannot be canceled');
    }

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryTransaction',
      transactionId,
      {
        status: 'canceled',
        cancellationReason: reason,
        canceledBy,
        canceledAt: new Date()
      },
      { new: true }
    );
  }

  /**
   * Add approval to a transaction
   * @param {string} transactionId - Transaction ID
   * @param {Object} approvalData - Approval data
   * @returns {Object} Updated transaction
   */
  static async approveTransaction(transactionId, approvalData, companyId) {
    const fetched = await databaseAdapter.findById('SecondaryTransaction', transactionId);
    const transaction = ownedOrNull(fetched, companyId);   // Issue #1179

    if (!transaction) {
      throw new Error('Transaction not found');
    }

    const approvals = transaction.approvals || [];
    approvals.push({
      approverType: approvalData.approverType,
      approverId: approvalData.approverId,
      status: approvalData.status,
      approvedAt: approvalData.status === 'approved' ? new Date() : null,
      notes: approvalData.notes
    });

    // Check if all required approvals are obtained
    const allApproved = approvals.every(a => a.status === 'approved');
    const newStatus = allApproved && transaction.status === 'pending' ? 'approved' : transaction.status;

    return await databaseAdapter.findByIdAndUpdate(
      'SecondaryTransaction',
      transactionId,
      {
        approvals,
        status: newStatus
      },
      { new: true }
    );
  }

  /**
   * Get transaction history with filters
   * @param {Object} filters - Filter criteria
   * @returns {Array} List of transactions
   */
  static async getTransactionHistory(filters = {}) {
    const query = {};

    if (filters.companyId) query.companyId = filters.companyId;
    if (filters.sellerId) query.sellerId = filters.sellerId;
    if (filters.buyerId) query.buyerId = filters.buyerId;
    if (filters.shareClassId) query.shareClassId = filters.shareClassId;
    if (filters.status) query.status = filters.status;
    if (filters.transactionType) query.transactionType = filters.transactionType;

    // Date range filter
    if (filters.startDate || filters.endDate) {
      query.transactionDate = {};
      if (filters.startDate) query.transactionDate.$gte = new Date(filters.startDate);
      if (filters.endDate) query.transactionDate.$lte = new Date(filters.endDate);
    }

    return await databaseAdapter.find('SecondaryTransaction', query, {
      sort: { transactionDate: -1 }
    });
  }

  /**
   * Calculate transaction fees
   * @param {Object} transactionData - Transaction data
   * @returns {Object} Fee breakdown
   */
  static async calculateFees(transactionData) {
    const { totalAmount, transactionType = 'private_sale' } = transactionData;
    const feeRates = this.FEE_RATES[transactionType] || this.FEE_RATES.private_sale;

    const platformFee = (totalAmount * feeRates.platform) / 100;
    const legalFees = (totalAmount * feeRates.legal) / 100;
    const transferAgentFee = Math.min(totalAmount * 0.001, 250); // 0.1% capped at $250
    const escrowFee = totalAmount >= 50000 ? 500 : 250; // Flat fee based on amount

    const totalFees = platformFee + legalFees + transferAgentFee + escrowFee;

    return {
      platformFee: Math.round(platformFee * 100) / 100,
      legalFees: Math.round(legalFees * 100) / 100,
      transferAgentFee: Math.round(transferAgentFee * 100) / 100,
      escrowFee,
      totalFees: Math.round(totalFees * 100) / 100,
      netAmount: Math.round((totalAmount - totalFees) * 100) / 100,
      feePercentage: Math.round((totalFees / totalAmount) * 10000) / 100
    };
  }

  /**
   * Generate a transaction report
   * @param {string} transactionId - Transaction ID
   * @returns {Object} Transaction report
   */
  static async generateTransactionReport(transactionId, companyId) {
    const fetched = await databaseAdapter.findById('SecondaryTransaction', transactionId);
    // Issue #1179: not named in the report, but this is a by-ID read of the
    // same row and discloses the same seller/buyer/pricing detail in report
    // form — so it needs the same gate as getTransactionById.
    const transaction = ownedOrNull(fetched, companyId);

    if (!transaction) {
      throw new Error('Transaction not found');
    }

    // Calculate fees for the transaction
    const fees = await this.calculateFees({
      totalAmount: transaction.totalAmount,
      transactionType: transaction.transactionType
    });

    const report = {
      transaction,
      summary: {
        transactionId: transaction.transactionId,
        status: transaction.status,
        transactionType: transaction.transactionType,
        sellerId: transaction.sellerId,
        buyerId: transaction.buyerId,
        shareClassId: transaction.shareClassId,
        numberOfShares: transaction.numberOfShares,
        pricePerShare: transaction.pricePerShare,
        totalAmount: transaction.totalAmount,
        transactionDate: transaction.transactionDate,
        completedAt: transaction.completedAt
      },
      fees,
      timeline: this.generateTransactionTimeline(transaction),
      approvals: transaction.approvals || [],
      documents: transaction.documents || []
    };

    return report;
  }

  /**
   * Generate a timeline of events for a transaction
   * @param {Object} transaction - Transaction object
   * @returns {Array} Timeline events
   */
  static generateTransactionTimeline(transaction) {
    const timeline = [];

    if (transaction.initiatedAt) {
      timeline.push({
        event: 'Transaction Initiated',
        date: transaction.initiatedAt,
        description: `Transaction ${transaction.transactionId} was initiated`
      });
    }

    // Add approval events
    if (transaction.approvals) {
      for (const approval of transaction.approvals) {
        if (approval.approvedAt) {
          timeline.push({
            event: `${approval.approverType} Approval`,
            date: approval.approvedAt,
            description: `${approval.status} by ${approval.approverType}`
          });
        }
      }
    }

    if (transaction.escrow?.fundsReceivedAt) {
      timeline.push({
        event: 'Funds Received in Escrow',
        date: transaction.escrow.fundsReceivedAt,
        description: 'Buyer funds have been received in escrow'
      });
    }

    if (transaction.escrow?.fundsReleasedAt) {
      timeline.push({
        event: 'Funds Released from Escrow',
        date: transaction.escrow.fundsReleasedAt,
        description: 'Funds have been released to the seller'
      });
    }

    if (transaction.completedAt) {
      timeline.push({
        event: 'Transaction Completed',
        date: transaction.completedAt,
        description: 'Share transfer has been completed'
      });
    }

    if (transaction.canceledAt) {
      timeline.push({
        event: 'Transaction Canceled',
        date: transaction.canceledAt,
        description: transaction.cancellationReason || 'Transaction was canceled'
      });
    }

    // Sort by date
    timeline.sort((a, b) => new Date(a.date) - new Date(b.date));

    return timeline;
  }

  /**
   * Get market statistics for a company
   * @param {string} companyId - Company ID
   * @returns {Object} Market statistics
   */
  static async getMarketStatistics(companyId) {
    const [transactions, listings] = await Promise.all([
      databaseAdapter.find('SecondaryTransaction', { companyId }),
      databaseAdapter.find('SecondaryMarketListing', { companyId })
    ]);

    const completedTransactions = transactions.filter(t => t.status === 'completed');
    const activeListings = listings.filter(l => l.status === 'active' || l.status === 'partially_sold');

    /**
     * Issue #2125: sum these, don't concatenate them.
     *
     * `models/SecondaryTransaction.js:39-41` declares `numberOfShares`,
     * `pricePerShare` and `totalAmount` all `{ type: 'number', required: true }`,
     * and `models/SecondaryMarketListing.js:35` declares `sharesAvailable:
     * { type: 'number', default: null }`. But rows come straight from
     * `databaseAdapter.find` above, so per #1220 every numeric arrives as a
     * STRING, and the base model enforces neither declared types nor `required`
     * (#1189).
     *
     * MEASURED — $250,000 for 100 shares and $500,000 for 50 shares:
     *
     *   totalVolume           "0250000500000"   correct  750000
     *   totalShares           "010050"          correct  150
     *   averagePricePerShare  $24,875,671.64    correct  $5,000     4,975x
     *
     * THE DERIVED AVERAGE WAS THE DANGEROUS ONE, and it is why this was worth
     * fixing rather than noting. `averagePricePerShare` uses `/`, which
     * COERCES, so it returned a clean-looking dollar figure rather than obvious
     * nonsense — and the `Math.round(x * 100) / 100` below formatted it to two
     * decimal places. So the field a reader is most likely to trust at a glance
     * was a plausibly-shaped share price wrong by three orders of magnitude,
     * sitting beside two fields that were visibly digit salad. `totalVolume` is
     * rounded the same way, so it too reported a number rather than showing its
     * working.
     *
     * LATENT, NOT LIVE — stated so the diff is not mistaken for an outage fix.
     * `getMarketStatistics` has no callers: a grep across services/,
     * controllers/, routes/ and tests/ finds only its own definition. Fixed
     * anyway on the reasoning this codebase already applies at
     * `services/safeDilutionService.js:149-153` (#1709): a dead function that
     * is silently wrong is worse than no function, because whoever wires it up
     * will assume it works. That applies with force here, since
     * `averagePricePerShare` is exactly the figure someone would put on a
     * dashboard without re-deriving it.
     *
     * `numericField(x, 0)` and not `Number(x) || 0`: the helper rejects the
     * trailing garbage `parseFloat` would half-read (a '250000 USD' would
     * otherwise contribute 250000), and collapses a non-numeric value to the
     * fallback instead of letting NaN poison the whole total. The `0` is NOT
     * the #1973 trap — a transaction with no recorded amount contributes
     * nothing to a volume total, and `sharesAvailable` is declared `default:
     * null`, so null is the DECLARED absent value rather than an anomaly.
     */
    const totalVolume = completedTransactions.reduce(
      (sum, t) => sum + numericField(t && t.totalAmount, 0), 0
    );
    const totalShares = completedTransactions.reduce(
      (sum, t) => sum + numericField(t && t.numberOfShares, 0), 0
    );
    const averagePricePerShare = totalShares > 0 ? totalVolume / totalShares : 0;

    return {
      companyId,
      totalTransactions: transactions.length,
      completedTransactions: completedTransactions.length,
      pendingTransactions: transactions.filter(t => t.status === 'pending').length,
      totalListings: listings.length,
      activeListings: activeListings.length,
      totalVolume: Math.round(totalVolume * 100) / 100,
      totalSharesTraded: totalShares,
      averagePricePerShare: Math.round(averagePricePerShare * 100) / 100,
      // Issue #2125: the third concatenation site. `|| 0` guarded absence, not
      // type, so a string availability concatenated just like the two above.
      sharesAvailableForSale: activeListings.reduce(
        (sum, l) => sum + numericField(l && l.sharesAvailable, 0), 0
      )
    };
  }
}

module.exports = SecondaryTransactionService;
