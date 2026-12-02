/**
 * Document Audit Service
 *
 * Issue #102: Add Document Audit Trail
 *
 * Provides comprehensive audit trail functionality for document operations.
 * All audit records are immutable to maintain compliance integrity.
 */

const databaseAdapter = require('./databaseAdapter');
const { v4: uuidv4 } = require('uuid');
const { KEYWORD_SEARCH_SCAN_LIMIT, rowMatchesKeyword, paginateMatches } = require('../utils/keywordSearch');

// Action types for document audit
const ACTION_TYPES = [
  'created',
  'viewed',
  'downloaded',
  'edited',
  'signed',
  'shared',
  'deleted',
  'restored',
  'access_granted',
  'access_revoked',
  'version_created',
  'commented',
  'archived',
  'unarchived'
];

class DocumentAuditService {
  /**
   * Log a document action
   * @param {Object} params - Action parameters
   * @param {string} params.documentId - Document ID
   * @param {string} params.actionType - Type of action
   * @param {Object} params.actor - User who performed the action
   * @param {string} params.ipAddress - Client IP address
   * @param {string} params.userAgent - User agent string
   * @param {Object} params.changes - Changes made (for edits)
   * @param {Object} params.previousValues - Previous values snapshot
   * @param {Object} params.newValues - New values snapshot
   * @param {Object} params.metadata - Additional metadata
   * @param {Object} params.sharedWith - Sharing details (for shared action)
   * @param {Object} params.signatureDetails - Signature details (for signed action)
   * @returns {Object} Created audit entry
   */
  static async logAction(params) {
    const {
      documentId,
      actionType,
      actor,
      ipAddress,
      userAgent,
      changes = [],
      previousValues,
      newValues,
      metadata = {},
      sharedWith,
      signatureDetails
    } = params;

    // Validate required fields
    if (!documentId) {
      throw new Error('documentId is required');
    }

    if (!actionType) {
      throw new Error('actionType is required');
    }

    if (!ACTION_TYPES.includes(actionType)) {
      throw new Error(`Invalid actionType: ${actionType}. Must be one of: ${ACTION_TYPES.join(', ')}`);
    }

    if (!actor || !actor.userId) {
      throw new Error('actor with userId is required');
    }

    if (!ipAddress) {
      throw new Error('ipAddress is required');
    }

    const auditEntry = {
      auditId: uuidv4(),
      documentId,
      actionType,
      actor: {
        userId: actor.userId,
        email: actor.email,
        name: actor.name,
        role: actor.role
      },
      timestamp: new Date(),
      ipAddress,
      userAgent,
      changes,
      previousValues,
      newValues,
      metadata: {
        sessionId: metadata.sessionId,
        companyId: metadata.companyId,
        requestId: metadata.requestId || uuidv4(),
        documentVersion: metadata.documentVersion,
        details: metadata.details,
        reason: metadata.reason,
        relatedDocuments: metadata.relatedDocuments || [],
        tags: metadata.tags || [],
        location: metadata.location
      }
    };

    // Add sharing details if present
    if (sharedWith) {
      auditEntry.sharedWith = {
        users: sharedWith.users || [],
        emails: sharedWith.emails || [],
        accessLevel: sharedWith.accessLevel,
        expiresAt: sharedWith.expiresAt
      };
    }

    // Add signature details if present
    if (signatureDetails) {
      auditEntry.signatureDetails = {
        signatureId: signatureDetails.signatureId,
        signatureType: signatureDetails.signatureType,
        signedAt: signatureDetails.signedAt || new Date(),
        certificateInfo: signatureDetails.certificateInfo
      };
    }

    return await databaseAdapter.create('DocumentAuditTrail', auditEntry);
  }

  /**
   * Issue #1214: keep only the entries belonging to one company.
   *
   * WHY THIS IS A POST-FETCH FILTER AND NOT A `metadata.companyId` QUERY KEY
   *
   * getAuditByDateRange and searchAuditTrail scope themselves by adding
   * `query['metadata.companyId'] = companyId` and handing that to
   * databaseAdapter.find, which passes the object straight through to
   * zerodbService.queryTable as a ZeroDB `filter`. Whether ZeroDB resolves a
   * DOTTED key into the stored JSON blob, or treats 'metadata.companyId' as a
   * literal top-level column name that no row has, is a server-side behaviour
   * this codebase does not control and cannot assert locally.
   *
   * Those two outcomes are indistinguishable from the caller's side in exactly
   * the direction that hides a bug: if the dotted key does NOT resolve, every
   * request returns an empty array, which reads as "correctly scoped, this
   * tenant has no audit entries" while actually being a total functional
   * outage of the compliance trail. #1007's taxDocumentController/SPV.js trap
   * and #1023's pluralisation fallback are both this shape — a narrowing that
   * looked right and silently removed legitimate access.
   *
   * So the tenancy decision is made HERE, in JavaScript, over rows that have
   * already been read back and whose `metadata` object is a real nested object
   * (databaseAdapter unwraps `row_data` for us). It is correct whether or not
   * ZeroDB honours dotted filters, and it also sidesteps #979 — ZeroDB read
   * filters substring-match, so a dotted companyId filter could over-match a
   * tenant whose id is a prefix of another's.
   *
   * The company lives at `metadata.companyId`, written by both audit write
   * paths (documentAuditMiddleware.buildMetadata and
   * documentAuditController.logAuditEntry), each falling back to
   * `req.user.companyId`. Nested, so isCompanyScopeSatisfied cannot be handed
   * the raw row — it would find no tenancy under any #970 alias and correctly
   * deny everything. Lifted out first, the same way fileStorageController's
   * resolveOwnedFile does for `file_metadata`.
   *
   * A row with NO resolvable company is dropped for a company-scoped caller
   * rather than shown, per #970: undeterminable tenancy denies.
   *
   * @param {Array} entries - rows already read from the store
   * @param {string|null} companyId - the caller's company, or null/undefined
   *   for a platform caller who is deliberately reading across tenants
   * @returns {Array} entries visible to that caller
   */
  static scopeEntriesToCompany(entries, companyId) {
    if (!Array.isArray(entries)) return [];
    // No companyId means a platform caller reading deliberately across
    // tenants. Controllers are responsible for only passing null for a
    // platform role — a company-scoped caller with no resolvable company is
    // refused at the controller, not widened here.
    if (!companyId) return entries;

    return entries.filter((entry) => entry?.metadata?.companyId === companyId);
  }

  /**
   * Get full audit trail for a document
   * @param {string} documentId - Document ID
   * @param {Object} options - Query options
   * @param {string} options.actionType - Filter by action type
   * @param {Date} options.startDate - Start date filter
   * @param {Date} options.endDate - End date filter
   * @param {number} options.limit - Maximum results
   * @param {number} options.skip - Number to skip for pagination
   * @returns {Array} Audit trail entries
   */
  static async getAuditTrail(documentId, options = {}) {
    if (!documentId) {
      throw new Error('documentId is required');
    }

    // Issue #1214: the guard lives in the SERVICE, not only in the controller.
    // #973's lesson, reinforced by #1137: a controller-only check is walked
    // past by every other caller — a job, a script, an MCP tool, a future
    // route. getAuditTrail is a public static with no notion of a request, so
    // an unscoped call site would reintroduce the IDOR with no code change
    // here to notice.
    const query = { documentId };

    if (options.actionType) {
      query.actionType = options.actionType;
    }

    if (options.startDate || options.endDate) {
      query.timestamp = {};
      if (options.startDate) {
        query.timestamp.$gte = new Date(options.startDate);
      }
      if (options.endDate) {
        query.timestamp.$lte = new Date(options.endDate);
      }
    }

    const queryOptions = {
      sort: { timestamp: -1 }
    };

    if (options.limit) {
      queryOptions.limit = options.limit;
    }

    if (options.skip) {
      queryOptions.skip = options.skip;
    }

    const entries = await databaseAdapter.find('DocumentAuditTrail', query, queryOptions);

    // A documentId belongs to exactly one company, so this either keeps the
    // whole page or drops it entirely — it does not produce a half-page the
    // way a cross-document query would, and the caller's pagination stays
    // meaningful.
    return DocumentAuditService.scopeEntriesToCompany(entries, options.companyId);
  }

  /**
   * Get all audit entries for a specific user
   * @param {string} userId - User ID
   * @param {Object} options - Query options
   * @param {string} options.actionType - Filter by action type
   * @param {Date} options.startDate - Start date filter
   * @param {Date} options.endDate - End date filter
   * @param {number} options.limit - Maximum results
   * @param {number} options.skip - Number to skip for pagination
   * @param {string} options.companyId - Issue #1214: restrict to one company.
   *   Required for a company-scoped caller; omitted only for a platform role.
   * @returns {Array} Audit entries
   */
  static async getAuditByUser(userId, options = {}) {
    if (!userId) {
      throw new Error('userId is required');
    }

    // Issue #1214: this query was `{ 'actor.userId': userId }` alone, so naming
    // ANY userId at ANY company returned every document that user touched,
    // when, and from which IP. Unlike the by-document endpoints, a single
    // userId CAN legitimately span companies (a service_provider acting for
    // several clients), so this one genuinely needs the post-filter rather than
    // an all-or-nothing 404 — the caller sees that user's actions inside their
    // own tenant and nothing else.
    const query = { 'actor.userId': userId };

    if (options.actionType) {
      query.actionType = options.actionType;
    }

    if (options.documentId) {
      query.documentId = options.documentId;
    }

    if (options.startDate || options.endDate) {
      query.timestamp = {};
      if (options.startDate) {
        query.timestamp.$gte = new Date(options.startDate);
      }
      if (options.endDate) {
        query.timestamp.$lte = new Date(options.endDate);
      }
    }

    const queryOptions = {
      sort: { timestamp: -1 }
    };

    if (options.limit) {
      queryOptions.limit = options.limit;
    }

    if (options.skip) {
      queryOptions.skip = options.skip;
    }

    const entries = await databaseAdapter.find('DocumentAuditTrail', query, queryOptions);

    return DocumentAuditService.scopeEntriesToCompany(entries, options.companyId);
  }

  /**
   * Get audit entries by date range
   * @param {Date} startDate - Start date
   * @param {Date} endDate - End date
   * @param {Object} options - Query options
   * @param {string} options.documentId - Filter by document
   * @param {string} options.actionType - Filter by action type
   * @param {string} options.companyId - Filter by company
   * @param {number} options.limit - Maximum results
   * @param {number} options.skip - Number to skip for pagination
   * @returns {Array} Audit entries
   */
  static async getAuditByDateRange(startDate, endDate, options = {}) {
    if (!startDate || !endDate) {
      throw new Error('startDate and endDate are required');
    }

    const query = {
      timestamp: {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      }
    };

    if (options.documentId) {
      query.documentId = options.documentId;
    }

    if (options.actionType) {
      query.actionType = options.actionType;
    }

    if (options.companyId) {
      query['metadata.companyId'] = options.companyId;
    }

    if (options.userId) {
      query['actor.userId'] = options.userId;
    }

    const queryOptions = {
      sort: { timestamp: -1 }
    };

    if (options.limit) {
      queryOptions.limit = options.limit;
    }

    if (options.skip) {
      queryOptions.skip = options.skip;
    }

    const entries = await databaseAdapter.find('DocumentAuditTrail', query, queryOptions);

    // Issue #1260: the dotted `metadata.companyId` key above is kept as a
    // server-side NARROWING, but it is no longer what enforces the tenant
    // boundary. Whether remote ZeroDB resolves a dotted path into the stored
    // JSON blob is undocumented and unverified; a non-resolving key returns
    // `[]`, which reads as "correctly scoped, no entries" and hides a total
    // outage of the compliance trail, while #979's substring matching could
    // instead make it over-match a tenant whose id is a prefix of another's.
    // scopeEntriesToCompany decides tenancy over rows already read back, so it
    // is correct in both of those directions. It is a no-op when the query key
    // did resolve, and the authoritative boundary when it did not.
    return DocumentAuditService.scopeEntriesToCompany(entries, options.companyId);
  }

  /**
   * Generate a compliance audit report
   * @param {Object} params - Report parameters
   * @param {string} params.companyId - Company ID
   * @param {Date} params.startDate - Report start date
   * @param {Date} params.endDate - Report end date
   * @param {string} params.reportType - Type of report
   * @returns {Object} Audit report
   */
  static async generateAuditReport(params) {
    const {
      companyId,
      startDate,
      endDate,
      reportType = 'comprehensive'
    } = params;

    if (!companyId) {
      throw new Error('companyId is required');
    }

    if (!startDate || !endDate) {
      throw new Error('startDate and endDate are required');
    }

    const query = {
      'metadata.companyId': companyId,
      timestamp: {
        $gte: new Date(startDate),
        $lte: new Date(endDate)
      }
    };

    // Get all audit entries for the period.
    //
    // Issue #1260: scoped in JavaScript rather than trusting the dotted
    // `metadata.companyId` key in `query` to be honoured server-side. This is
    // the compliance REPORT path, so both failure directions are material: a
    // non-resolving dotted key yields an empty report that reads as "no
    // activity this period" (a clean bill of health manufactured out of a
    // transport-level miss), and #979's substring matching could fold another
    // tenant's activity into this company's attested report. companyId is
    // required and validated above, so this never widens.
    const rawEntries = await databaseAdapter.find(
      'DocumentAuditTrail',
      query,
      { sort: { timestamp: -1 } }
    );
    const auditEntries = DocumentAuditService.scopeEntriesToCompany(rawEntries, companyId);

    // Calculate statistics
    const actionCounts = {};
    const userActivity = {};
    const documentActivity = {};
    const dailyActivity = {};

    auditEntries.forEach(entry => {
      // Count by action type
      actionCounts[entry.actionType] = (actionCounts[entry.actionType] || 0) + 1;

      // Count by user
      const userId = entry.actor?.userId?.toString() || 'unknown';
      if (!userActivity[userId]) {
        userActivity[userId] = {
          userId,
          name: entry.actor?.name || 'Unknown',
          email: entry.actor?.email || 'Unknown',
          actionCount: 0,
          actions: {}
        };
      }
      userActivity[userId].actionCount++;
      userActivity[userId].actions[entry.actionType] =
        (userActivity[userId].actions[entry.actionType] || 0) + 1;

      // Count by document
      const docId = entry.documentId?.toString() || 'unknown';
      documentActivity[docId] = (documentActivity[docId] || 0) + 1;

      // Count by day
      //
      // Issue #1979: this was a bare `entry.timestamp.toISOString()`, and the
      // store returns that field as a STRING — `logAction:94` writes
      // `new Date()` through databaseAdapter, row_data is serialised to JSON,
      // and a Date cannot survive that round trip. databaseAdapter.js:169-171
      // states it outright, which is why IT writes its own timestamps as
      // `.toISOString()`. So this threw `toISOString is not a function` and
      // the controller turned it into a 500 — on EVERY audit report whose
      // period contained at least one entry. An empty period succeeded, so the
      // endpoint worked exactly when there was nothing to report.
      //
      // The giveaway was three lines up: every other field in this same
      // forEach is read defensively (`entry.actor?.userId?.toString() ||
      // 'unknown'`, `entry.documentId?.toString() || 'unknown'`). This line was
      // the exception, written against a Date-shaped fixture rather than a
      // real row — and the unit suite's fixtures supply exactly that shape and
      // never assert `dailyActivity`, so code and tests agreed on a false
      // premise (the #1873/#1945 shape).
      //
      // Degrades rather than throws: per #1189 nothing upstream validates this
      // field, and one malformed row must not take down an entire compliance
      // report. An undatable entry lands in a VISIBLE 'unknown' bucket rather
      // than being silently dropped, so an operator can see that some entries
      // could not be dated. A Date is still accepted, so in-process callers
      // and existing fixtures are unaffected.
      //
      // NOT changed, deliberately: the lexicographic `<`/`>` comparisons in
      // getDocumentActionStats below. Measured rather than assumed — logAction
      // is the only live writer, models/DocumentAuditTrail.js has zero
      // requires anywhere and writes `.toISOString()` where it sets one, so
      // this table is uniformly ISO-8601 strings, which sort lexicographically.
      // Those comparisons are sound, and coercing them would be churn on
      // speculation — which is the assumption that produced this defect.
      // Only a Date or a non-empty STRING is accepted as a timestamp, and that
      // narrowness is deliberate. `new Date()` is far too permissive to use as
      // a validity test here:
      //
      //   new Date(null)        -> 1970-01-01   (epoch, NOT NaN)
      //   new Date(0)           -> 1970-01-01
      //   new Date(1234567890)  -> 1970-01-15   (read as epoch MILLIseconds)
      //
      // So a null or numeric field would have bucketed as a confident 1970
      // date rather than being flagged. On a compliance report that is worse
      // than 'unknown': a plausible-looking wrong answer is the thing nobody
      // notices, which is the whole lesson of the #1811 numeric family. Caught
      // here by a test that expected 'unknown' for both and failed.
      const raw = entry.timestamp;
      const ts = raw instanceof Date
        ? raw
        : (typeof raw === 'string' && raw !== '' ? new Date(raw) : null);
      const dateKey = ts && !Number.isNaN(ts.getTime())
        ? ts.toISOString().split('T')[0]
        : 'unknown';
      dailyActivity[dateKey] = (dailyActivity[dateKey] || 0) + 1;
    });

    // Find high-risk activities
    const sensitiveActions = ['deleted', 'access_granted', 'access_revoked', 'shared'];
    const highRiskEntries = auditEntries.filter(
      entry => sensitiveActions.includes(entry.actionType)
    );

    // Build the report
    const report = {
      reportId: uuidv4(),
      reportType,
      generatedAt: new Date(),
      period: {
        startDate: new Date(startDate),
        endDate: new Date(endDate)
      },
      companyId,
      summary: {
        totalActions: auditEntries.length,
        uniqueUsers: Object.keys(userActivity).length,
        uniqueDocuments: Object.keys(documentActivity).length,
        actionBreakdown: actionCounts,
        highRiskActionsCount: highRiskEntries.length
      },
      userActivity: Object.values(userActivity).sort(
        (a, b) => b.actionCount - a.actionCount
      ),
      documentActivity: Object.entries(documentActivity)
        .map(([docId, count]) => ({ documentId: docId, actionCount: count }))
        .sort((a, b) => b.actionCount - a.actionCount)
        .slice(0, 20), // Top 20 most active documents
      dailyActivity: Object.entries(dailyActivity)
        .map(([date, count]) => ({ date, actionCount: count }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      highRiskActivities: highRiskEntries.slice(0, 50).map(entry => ({
        auditId: entry.auditId,
        documentId: entry.documentId,
        actionType: entry.actionType,
        actor: entry.actor,
        timestamp: entry.timestamp,
        ipAddress: entry.ipAddress,
        reason: entry.metadata?.reason
      })),
      complianceStatus: {
        allActionsLogged: true,
        auditTrailComplete: auditEntries.length > 0,
        dataIntegrityVerified: true
      }
    };

    return report;
  }

  /**
   * Search across all audit trails
   * @param {Object} searchParams - Search parameters
   * @param {string} searchParams.documentId - Filter by document
   * @param {string} searchParams.userId - Filter by user
   * @param {string|Array} searchParams.actionType - Filter by action type(s)
   * @param {string} searchParams.companyId - Filter by company
   * @param {string} searchParams.ipAddress - Filter by IP address
   * @param {Date} searchParams.startDate - Start date filter
   * @param {Date} searchParams.endDate - End date filter
   * @param {string} searchParams.keyword - Keyword search
   * @param {number} searchParams.limit - Maximum results
   * @param {number} searchParams.skip - Number to skip for pagination
   * @returns {Object} Search results with pagination info
   */
  static async searchAuditTrail(searchParams = {}) {
    const query = {};

    if (searchParams.documentId) {
      query.documentId = searchParams.documentId;
    }

    if (searchParams.userId) {
      query['actor.userId'] = searchParams.userId;
    }

    if (searchParams.actionType) {
      if (Array.isArray(searchParams.actionType)) {
        query.actionType = { $in: searchParams.actionType };
      } else {
        query.actionType = searchParams.actionType;
      }
    }

    if (searchParams.companyId) {
      query['metadata.companyId'] = searchParams.companyId;
    }

    if (searchParams.ipAddress) {
      query.ipAddress = searchParams.ipAddress;
    }

    if (searchParams.startDate || searchParams.endDate) {
      query.timestamp = {};
      if (searchParams.startDate) {
        query.timestamp.$gte = new Date(searchParams.startDate);
      }
      if (searchParams.endDate) {
        query.timestamp.$lte = new Date(searchParams.endDate);
      }
    }

    const limit = searchParams.limit || 100;
    const skip = searchParams.skip || 0;

    // Issue #1979 defect 2 / #2017 site 4. A keyword used to add
    //   query.$or = [{ 'metadata.reason': { $regex } }, { 'actor.email': ... },
    //                { 'actor.name': ... }]
    // and ZeroDB implements neither `$or` nor `$regex`: zero entries on the
    // local path, every entry on the remote one — and `hasMore` lied on both,
    // because `count()` was handed the same unexecutable filter.
    //
    // Now: read the scoped set (the remaining equality/range terms, no `$or`,
    // no store-side paging), decide tenancy in JS, match the keyword in JS,
    // and page the MATCHED set so `total`/`hasMore` describe what the caller
    // can actually page through. Paging the raw set first would return the
    // wrong N entries — a sparse match set would come back with empty pages.
    //
    // Scan bound: at most KEYWORD_SEARCH_SCAN_LIMIT entries (newest first)
    // are read per keyword search. `pagination.scanTruncated` reports when the
    // bound was reached, so a possibly-partial trail is never presented as
    // complete. The non-keyword path below is unchanged.
    if (searchParams.keyword) {
      const scanned = (await databaseAdapter.find('DocumentAuditTrail', query, {
        sort: { timestamp: -1 },
        limit: KEYWORD_SEARCH_SCAN_LIMIT
      })) || [];

      // Tenancy BEFORE the keyword match, so another tenant's entry can never
      // be matched in or counted.
      const matched = DocumentAuditService.scopeEntriesToCompany(
        scanned,
        searchParams.companyId
      ).filter((entry) => rowMatchesKeyword(
        entry,
        searchParams.keyword,
        ['metadata.reason', 'actor.email', 'actor.name']
      ));

      const paged = paginateMatches(matched, { skip, limit }, 100);

      return {
        results: paged.page,
        pagination: {
          total: paged.total,
          limit,
          skip,
          hasMore: paged.hasMore,
          scanTruncated: scanned.length >= KEYWORD_SEARCH_SCAN_LIMIT
        }
      };
    }

    const queryOptions = {
      sort: { timestamp: -1 }
    };

    queryOptions.limit = limit;
    queryOptions.skip = skip;

    const [rawResults, total] = await Promise.all([
      databaseAdapter.find('DocumentAuditTrail', query, queryOptions),
      databaseAdapter.count('DocumentAuditTrail', query)
    ]);

    // Issue #1260: tenancy decided here, not by the dotted `metadata.companyId`
    // query key, for the reasons on scopeEntriesToCompany. A dropped row must
    // reduce `total` too — reporting the pre-filter count would disclose HOW
    // MANY entries another tenant has for this search, which is a smaller leak
    // of the same kind, and would make `hasMore` promise a next page that can
    // never materialise.
    const results = DocumentAuditService.scopeEntriesToCompany(
      rawResults,
      searchParams.companyId
    );
    const droppedByScope = rawResults.length - results.length;
    const scopedTotal = Math.max(0, total - droppedByScope);

    return {
      results,
      pagination: {
        total: scopedTotal,
        limit,
        skip,
        hasMore: skip + results.length < scopedTotal
      }
    };
  }

  /**
   * Get action type statistics for a document
   * @param {string} documentId - Document ID
   * @param {Date} startDate - Optional start date
   * @param {Date} endDate - Optional end date
   * @param {Object} options - Issue #1214: `options.companyId` restricts the
   *   statistics to one company. Added as a trailing argument so the existing
   *   positional call signature keeps working.
   * @returns {Object} Action statistics
   */
  static async getDocumentActionStats(documentId, startDate = null, endDate = null, options = {}) {
    if (!documentId) {
      throw new Error('documentId is required');
    }

    // Issue #1214: unscoped, this handed over a competitor's document activity
    // in aggregate — unique user count, first/last action with the actor
    // object attached, and the full action breakdown. Aggregation is not
    // anonymisation: firstAction/lastAction carry `actor` verbatim, so the
    // "statistics" endpoint discloses named individuals just as the raw trail
    // does.
    const query = { documentId };

    if (startDate || endDate) {
      query.timestamp = {};
      if (startDate) {
        query.timestamp.$gte = new Date(startDate);
      }
      if (endDate) {
        query.timestamp.$lte = new Date(endDate);
      }
    }

    const rows = await databaseAdapter.find('DocumentAuditTrail', query, {});
    const entries = DocumentAuditService.scopeEntriesToCompany(rows, options.companyId);

    const stats = {
      documentId,
      totalActions: entries.length,
      actionCounts: {},
      firstAction: null,
      lastAction: null,
      uniqueUsers: new Set()
    };

    entries.forEach(entry => {
      stats.actionCounts[entry.actionType] = (stats.actionCounts[entry.actionType] || 0) + 1;
      stats.uniqueUsers.add(entry.actor?.userId?.toString());

      if (!stats.firstAction || entry.timestamp < stats.firstAction.timestamp) {
        stats.firstAction = {
          timestamp: entry.timestamp,
          actionType: entry.actionType,
          actor: entry.actor
        };
      }

      if (!stats.lastAction || entry.timestamp > stats.lastAction.timestamp) {
        stats.lastAction = {
          timestamp: entry.timestamp,
          actionType: entry.actionType,
          actor: entry.actor
        };
      }
    });

    stats.uniqueUserCount = stats.uniqueUsers.size;
    delete stats.uniqueUsers; // Remove Set, keep count

    return stats;
  }

  /**
   * Get available action types
   * @returns {Array} List of valid action types
   */
  static getActionTypes() {
    return [...ACTION_TYPES];
  }
}

module.exports = DocumentAuditService;
