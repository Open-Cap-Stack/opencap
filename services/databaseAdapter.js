/**
 * Database Abstraction Layer
 *
 * ZeroDB-only implementation for OpenCap Stack.
 * Provides unified interface for database operations using ZeroDB.
 *
 * Includes metrics collection and consistent error handling.
 */

const zerodbService = require('./zerodbService');

class DatabaseAdapter {
  constructor() {
    this.metrics = {
      zerodb: { responseTime: [], errorCount: 0, successCount: 0 }
    };
    this.initialized = false;
  }

  /**
   * Get the current migration mode (always ZeroDB-only)
   * @returns {string} Always returns 'zerodb-only'
   */
  getMigrationMode() {
    return 'zerodb-only';
  }

  /**
   * Check if MongoDB is required (always false for ZeroDB-only)
   * @returns {boolean} Always returns false
   */
  isMongoDBRequired() {
    return false;
  }

  /**
   * Initialize database connections
   * @param {string} zerodbToken - JWT token for ZeroDB authentication
   */
  async initialize(zerodbToken) {
    try {
      if (!zerodbToken) {
        throw new Error('ZeroDB token required');
      }
      await zerodbService.initialize(zerodbToken);
      this.initialized = true;
      console.log('DatabaseAdapter initialized with ZeroDB');
    } catch (error) {
      console.error('Failed to initialize DatabaseAdapter:', error);
      throw error;
    }
  }

  /**
   * Create a new document
   * @param {string} modelName - Name of the model
   * @param {Object} data - Document data
   * @returns {Object} Created document
   */
  async create(modelName, data) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      let result;
      try {
        result = await zerodbService.insertRow(tableName, data);
      } catch (insertErr) {
        // If table doesn't exist, create it and retry
        if (insertErr.message && (insertErr.message.includes('404') || insertErr.message.includes('not found') || insertErr.message.includes('500'))) {
          try {
            await zerodbService.createTable(tableName, {});
          } catch { /* table may already exist */ }
          result = await zerodbService.insertRow(tableName, data);
        } else {
          throw insertErr;
        }
      }
      this._recordMetric(Date.now() - startTime, true);

      // Unwrap: { data: [{ row_id, row_data }] } → flat object
      const rows = result?.data || result?.rows || [];
      if (Array.isArray(rows) && rows.length > 0) {
        const item = rows[0];
        if (item.row_data) {
          return { ...item.row_data, row_id: item.row_id };
        }
        return item;
      }
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB create error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Find documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} options - Query options (limit, sort, etc.)
   * @returns {Array} Found documents
   */
  async find(modelName, query = {}, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._findInZeroDB(tableName, query, options);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB find error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Find a single document by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} options - Query options (select, etc.)
   * @returns {Object} Found document
   */
  async findOne(modelName, query = {}, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const results = await this._findInZeroDB(tableName, query, { limit: 1, ...options });
      this._recordMetric(Date.now() - startTime, true);
      return results && results.length > 0 ? results[0] : null;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findOne error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Issue #964: the business-id field for models whose API-facing identifier is
   * NOT the internal row id.
   *
   * These services generate a human-readable, prefixed id (TERM-2026-1234,
   * WF-XXXXXXXX, SIG-XXXXXXXX…), return it to the client as the record's
   * primary identifier, document it as such, and then pass it straight back
   * into findById — which only ever matched `_id` or `row_id`. Neither column
   * holds the business id, so every single-record read/write through the
   * documented identifier 404'd for EVERY caller, regardless of role or
   * company. Functional break, not a security gap. Recurred independently at
   * least 5 times (#469, #829, #844, #961, #963).
   *
   * Resolving it here fixes the whole family at once, rather than adding a
   * bespoke resolver to each of the ~12 affected callers — and it leaves the
   * callers that ALREADY resolve correctly (equityGrantController's
   * resolveGrantId, safeController's updateOne({ safeId })) working unchanged,
   * because this is only consulted after `_id` and `row_id` both miss.
   */
  _businessIdField(modelName) {
    const map = {
      Termination: 'terminationId',
      WaterfallAnalysis: 'analysisId',
      DigitalSignature: 'signatureId',
      InvestorRights: 'rightId',
      TenderOffer: 'offerId',
      TenderSubmission: 'submissionId',
      Subscription: 'subscriptionId',
      SubscriptionPlan: 'planId',
      VestingSchedule: 'scheduleId',
      TaxDocument: 'documentId',
      Activity: 'activityId',
      Notification: 'notificationId',
      InvestorCommunication: 'communicationId',
      BulkMessage: 'messageId',
      EmailTracking: 'trackingId',
      ReportTemplate: 'templateId',
      ReportCategory: 'categoryId',
      // #964 added ReportTemplate and ReportCategory but not ReportShare, so
      // reportLibraryService.revokeShare — the third findByIdAndUpdate caller
      // in that same file — was still unreachable (issue #961).
      ReportShare: 'shareId',
      EquityGrant: 'grantId',
      SAFE: 'safeId',
    };
    return map[modelName] || null;
  }

  /**
   * Issue #964: resolve a caller-supplied id to the row's real internal id.
   * Tries `_id`, then `row_id`, then the model's business-id field. Returns the
   * found row, or null.
   */
  async _resolveById(modelName, id, options = {}) {
    const tableName = this._modelToTableName(modelName);

    let results = await this._findInZeroDB(tableName, { _id: id }, { limit: 1, ...options });
    if (results && results.length > 0) return results[0];

    results = await this._findInZeroDB(tableName, { row_id: id }, { limit: 1, ...options });
    if (results && results.length > 0) return results[0];

    const field = this._businessIdField(modelName);
    if (!field) return null;

    results = await this._findInZeroDB(tableName, { [field]: id }, { limit: 1, ...options });
    if (!results || results.length === 0) return null;

    // ZeroDB substring-matches string fields, so confirm an exact match rather
    // than trusting the filter — a prefixed business id is exactly the shape
    // that collides (TERM-2026-1 would match TERM-2026-12).
    const row = results[0];
    return String(row?.[field]) === String(id) ? row : null;
  }

  /**
   * Find document by ID
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID
   * @param {Object} options - Query options (select, etc.)
   * @returns {Object} Found document
   */
  async findById(modelName, id, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      // Issue #964: also resolves the model's business-id field, so a caller
      // passing the id the API returned to them no longer 404s.
      const row = await this._resolveById(modelName, id, options);
      this._recordMetric(Date.now() - startTime, true);
      return row;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findById error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Update documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @param {Object} update - Update data
   * @param {Object} options - Update options
   * @returns {Object} Update result
   */
  async update(modelName, query, update, options = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._updateInZeroDB(tableName, query, update);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB update error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Update a single document by ID
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID
   * @param {Object} update - Update data
   * @returns {Object} Updated document
   */
  async findByIdAndUpdate(modelName, id, update, options = {}) {
    await this._ensureInitialized();
    // A falsy id (undefined/null/'') must never reach a ZeroDB filter: the
    // post-filter in zerodbService treats an undefined/null filter value as
    // "match everything", which previously let a single bad caller update
    // every row in a table (issue #818).
    if (!id) {
      throw new Error(`findByIdAndUpdate called with no id for model ${modelName}`);
    }

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      // Try _id first, fall back to row_id for ZeroDB compatibility
      let result = await this._updateInZeroDB(tableName, { _id: id }, update);
      if ((!result || result.modified_count === 0) && id) {
        result = await this._updateInZeroDB(tableName, { row_id: id }, update);
      }

      // Issue #964: if neither internal column matched, the caller may have
      // passed the BUSINESS id — the one the API returned to them. Resolve it
      // to the real row and write by that row's internal key, so the update
      // targets exactly one record rather than re-filtering on a prefixed
      // string that ZeroDB would substring-match.
      if (!result || result.modified_count === 0) {
        const row = await this._resolveById(modelName, id);
        const internalId = row?.row_id || row?._id;
        if (internalId && internalId !== id) {
          result = await this._updateInZeroDB(tableName, { row_id: internalId }, update);
          if (!result || result.modified_count === 0) {
            result = await this._updateInZeroDB(tableName, { _id: internalId }, update);
          }
        }
      }

      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findByIdAndUpdate error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Delete documents by query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @returns {Object} Delete result
   */
  async delete(modelName, query) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._deleteInZeroDB(tableName, query);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB delete error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Delete document by ID
   * @param {string} modelName - Name of the model
   * @param {string} id - Document ID
   * @returns {Object} Deleted document
   */
  async findByIdAndDelete(modelName, id) {
    await this._ensureInitialized();
    // A falsy id (undefined/null/'') must never reach a ZeroDB filter: the
    // post-filter in zerodbService treats an undefined/null filter value as
    // "match everything", which previously let a single bad caller delete
    // every row in a table (issue #818, a real production data-loss
    // incident). Fail loudly instead of silently deleting everything.
    if (!id) {
      throw new Error(`findByIdAndDelete called with no id for model ${modelName}`);
    }

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      // Try _id first, then fall back to row_id (ZeroDB uses row_id as primary key)
      let result = await this._deleteInZeroDB(tableName, { _id: id });
      if (!result || result.deleted_count === 0) {
        result = await this._deleteInZeroDB(tableName, { row_id: id });
      }

      // Issue #964: same business-id resolution as findByIdAndUpdate. Resolving
      // to the row's internal key first matters even more for a delete: the
      // business ids are prefixed strings and ZeroDB substring-matches, so
      // deleting by the raw business id could match more than one row.
      if (!result || result.deleted_count === 0) {
        const row = await this._resolveById(modelName, id);
        const internalId = row?.row_id || row?._id;
        if (internalId && internalId !== id) {
          result = await this._deleteInZeroDB(tableName, { row_id: internalId });
          if (!result || result.deleted_count === 0) {
            result = await this._deleteInZeroDB(tableName, { _id: internalId });
          }
        }
      }

      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB findByIdAndDelete error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Count documents matching query
   * @param {string} modelName - Name of the model
   * @param {Object} query - Query object
   * @returns {number} Count of matching documents
   */
  async count(modelName, query = {}) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);
      const result = await this._countInZeroDB(tableName, query);
      this._recordMetric(Date.now() - startTime, true);
      return result;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB count error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Perform aggregation operations
   * @param {string} modelName - Name of the model
   * @param {Array} pipeline - Aggregation pipeline
   * @returns {Array} Aggregation result
   */
  async aggregate(modelName, pipeline) {
    await this._ensureInitialized();

    try {
      const startTime = Date.now();
      const tableName = this._modelToTableName(modelName);

      // Since ZeroDB may not support MongoDB-style aggregation,
      // we implement basic aggregation manually
      let results = [];

      // Process pipeline stages
      for (const stage of pipeline) {
        if (stage.$match) {
          // $match stage - filter documents
          results = await this._findInZeroDB(tableName, stage.$match, {});
        } else if (stage.$group) {
          // $group stage - group and aggregate
          const groupKey = stage.$group._id;
          const groups = {};

          for (const doc of results) {
            // Get the group key value (handle $fieldName syntax)
            const keyField = groupKey?.startsWith('$') ? groupKey.slice(1) : groupKey;
            const keyValue = keyField ? doc[keyField] : null;

            if (!groups[keyValue]) {
              groups[keyValue] = { _id: keyValue, docs: [] };
            }
            groups[keyValue].docs.push(doc);
          }

          // Apply aggregation operators
          results = Object.values(groups).map(group => {
            const result = { _id: group._id };

            for (const [outputField, operator] of Object.entries(stage.$group)) {
              if (outputField === '_id') continue;

              if (operator.$sum) {
                const sumField = operator.$sum.startsWith('$') ? operator.$sum.slice(1) : operator.$sum;
                result[outputField] = group.docs.reduce((sum, doc) => sum + (doc[sumField] || 0), 0);
              } else if (operator.$avg) {
                const avgField = operator.$avg.startsWith('$') ? operator.$avg.slice(1) : operator.$avg;
                const values = group.docs.map(doc => doc[avgField] || 0);
                result[outputField] = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
              } else if (operator.$count) {
                result[outputField] = group.docs.length;
              } else if (operator.$max) {
                const maxField = operator.$max.startsWith('$') ? operator.$max.slice(1) : operator.$max;
                result[outputField] = Math.max(...group.docs.map(doc => doc[maxField] || 0));
              } else if (operator.$min) {
                const minField = operator.$min.startsWith('$') ? operator.$min.slice(1) : operator.$min;
                result[outputField] = Math.min(...group.docs.map(doc => doc[minField] || 0));
              }
            }

            return result;
          });
        }
      }

      this._recordMetric(Date.now() - startTime, true);
      return results;
    } catch (error) {
      this._recordMetric(0, false);
      console.error(`ZeroDB aggregate error for ${modelName}:`, error);
      throw error;
    }
  }

  /**
   * Get metrics for ZeroDB
   * @returns {Object} Metrics data
   */
  getMetrics() {
    const calculateAverage = (arr) => arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;

    return {
      zerodb: {
        averageResponseTime: calculateAverage(this.metrics.zerodb.responseTime),
        errorCount: this.metrics.zerodb.errorCount,
        successCount: this.metrics.zerodb.successCount,
        errorRate: this.metrics.zerodb.successCount > 0
          ? (this.metrics.zerodb.errorCount / (this.metrics.zerodb.errorCount + this.metrics.zerodb.successCount)) * 100
          : 0
      }
    };
  }

  /**
   * Reset metrics
   */
  resetMetrics() {
    this.metrics = {
      zerodb: { responseTime: [], errorCount: 0, successCount: 0 }
    };
  }

  // Private helper methods

  async _ensureInitialized() {
    if (!this.initialized) {
      const token = process.env.AINATIVE_API_TOKEN;
      if (!token) {
        throw new Error('DatabaseAdapter not initialized and AINATIVE_API_TOKEN not set.');
      }
      await this.initialize(token);
    }
  }

  _checkInitialized() {
    if (!this.initialized) {
      throw new Error('DatabaseAdapter not initialized. Call initialize() first.');
    }
  }

  _recordMetric(responseTime, success) {
    if (responseTime > 0) {
      this.metrics.zerodb.responseTime.push(responseTime);
      // Keep only last 1000 measurements to prevent memory issues
      if (this.metrics.zerodb.responseTime.length > 1000) {
        this.metrics.zerodb.responseTime.shift();
      }
    }

    if (success) {
      this.metrics.zerodb.successCount++;
    } else {
      this.metrics.zerodb.errorCount++;
    }
  }

  _modelToTableName(modelName) {
    // Convert model name to ZeroDB table name
    // Convention: lowercase with underscores
    // Handle special cases like "SPV" -> "spv" (not "s_p_v")
    // e.g., "ShareClass" -> "share_classes", "SPVAsset" -> "spv_assets"

    // Special model to table mappings
    const tableNameMap = {
      'SPV': 'spvs',
      'SPVAsset': 'spv_assets',
      'User': 'users',
      'Document': 'documents',
      'Company': 'companies',
      'Stakeholder': 'stakeholders',
      'Transaction': 'transactions',
      'Security': 'securities',
      'Valuation': 'valuations',
      'AuditLog': 'audit_logs',
      'ComplianceEvent': 'compliance_events',
      'DocumentFolder': 'document_folders',
      'DocumentAccessLog': 'document_access_logs',
      'UserSettings': 'user_settings',
      'EventAuditLog': 'event_audit_log',
      'Task': 'tasks',
      'Communication': 'communications',
      'Notification': 'notifications',
      'Activity': 'activities',
      'EquityPlan': 'equity_plans',
      'EquityGrant': 'equity_grants',
      'EquityPlanReport': 'equity_plan_reports',
      'ShareClass': 'share_classes',
      'FinancialReport': 'financial_reports',
      'IntegrationMarketplaceItem': 'integration_marketplace_items',
      'InstalledIntegration': 'installed_integrations',
      'ComplianceCheck': 'compliance_checks',
      'TenderSubmission': 'tender_submissions',
      'TenderOffer': 'tender_offers',
      'Termination': 'terminations',
      'TriggerHistory': 'trigger_history',
      'WebhookDelivery': 'webhook_deliveries',
      'WebhookEvent': 'webhook_events',
      'DataRoom': 'data_rooms',
      'CustomReport': 'custom_reports',
      'BoardApproval': 'board_approvals',
      'TransferRequest': 'transfer_requests',
      'ExerciseRequest': 'exercise_requests',
      'SignatureRequest': 'signature_requests',
      'DocumentEmbedding': 'document_embeddings',
      'DocumentVersion': 'document_versions',
      'DocumentFolder': 'document_folders',
      'DocumentAccessLog': 'document_access_logs',
      'TaxDocument': 'tax_documents',
      'TaxCalculation': 'tax_calculations',
      'TaxWithholding': 'tax_withholdings',
      'ValuationDocument': 'valuation_documents',
      'WaterfallAnalysis': 'waterfall_analyses',
      'InvestorPreference': 'investor_preferences',
      'InvestorCommunicationTemplate': 'investor_communication_templates',
      'SecurityIssuance': 'security_issuances',
      'ReportExecution': 'report_executions',
      'ScheduledTrigger': 'scheduled_triggers',
      'PreferredTerms': 'preferred_terms',
      'SubscriptionPlan': 'subscription_plans',
      'EmailTracking': 'email_tracking',
      'Form3921': 'form3921',
      'InviteManagement': 'invite_management',
      'SPVAssetModel': 'spv_asset_models',
      'FundraisingRound': 'fundraising_rounds',
      'EmailTemplate': 'email_templates'
    };

    // Check for direct mapping first
    if (tableNameMap[modelName]) {
      return tableNameMap[modelName];
    }

    // Fall back to conversion algorithm that handles consecutive uppercase
    // "SPVAsset" -> handled above, "ShareClass" -> "share_class"
    return modelName
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')  // Handle consecutive uppercase followed by lowercase
      .replace(/([a-z])([A-Z])/g, '$1_$2')        // Handle lowercase followed by uppercase
      .toLowerCase();
  }

  // ZeroDB-specific operations

  /**
   * Find documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @param {Object} options - Query options (limit, sort, skip, projection)
   * @returns {Array} Found documents
   */
  async _findInZeroDB(tableName, query, options) {
    const { limit, sort, skip, projection } = options;
    try {
      const result = await zerodbService.queryTable(tableName, {
        filter: query,
        limit,
        sort,
        skip,
        projection
      });

      // Unwrap ZeroDB response: { data: [{ row_id, row_data }] } → flat array
      const rawData = result?.data || result?.rows || result || [];
      if (Array.isArray(rawData)) {
        return rawData.map(item => {
          if (item.row_data) {
            return { ...item.row_data, row_id: item.row_id };
          }
          return item;
        });
      }
      return rawData;
    } catch (error) {
      // Handle table not found gracefully - return empty array
      if (error.response?.data?.detail?.includes('not found') ||
          error.message?.includes('not found')) {
        console.warn(`Table '${tableName}' not found, returning empty results`);
        return [];
      }
      throw error;
    }
  }

  /**
   * Update documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @param {Object} update - Update operations
   * @returns {Object} Update result
   */
  async _updateInZeroDB(tableName, query, update) {
    return await zerodbService.updateRows(tableName, {
      filter: query,
      update: update
    });
  }

  /**
   * Delete documents from ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @returns {Object} Delete result
   */
  async _deleteInZeroDB(tableName, query) {
    return await zerodbService.deleteRows(tableName, {
      filter: query
    });
  }

  /**
   * Count documents in ZeroDB
   * @param {string} tableName - Name of the table
   * @param {Object} query - Query filter
   * @returns {number} Count of matching documents
   */
  async _countInZeroDB(tableName, query) {
    try {
      const results = await zerodbService.queryTable(tableName, {
        filter: query,
        countOnly: true
      });

      if (typeof results === 'number') return results;

      // Issue #875: a countOnly query resolves to
      //   { total, skip, limit, has_more, filter_summary, execution_time_ms, data }
      // so neither `count` nor `length` exists on it and this always returned 0.
      // That is why GET /notifications reported total:0 / unreadCount:0 while
      // the notifications array held rows. `total` is the real count; the other
      // keys stay as fallbacks for differently-shaped or already-unwrapped
      // responses.
      if (Number.isFinite(results?.total)) return results.total;
      if (Number.isFinite(results?.count)) return results.count;
      if (Array.isArray(results?.data)) return results.data.length;
      if (Number.isFinite(results?.length)) return results.length;
      return 0;
    } catch (error) {
      // Handle table not found gracefully - return 0 count
      if (error.response?.data?.detail?.includes('not found') ||
          error.message?.includes('not found')) {
        console.warn(`Table '${tableName}' not found, returning 0 count`);
        return 0;
      }
      throw error;
    }
  }
}

// Export singleton instance
module.exports = new DatabaseAdapter();
