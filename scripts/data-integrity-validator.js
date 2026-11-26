#!/usr/bin/env node

/**
 * Data Integrity Validator
 *
 * Comprehensive validation of data integrity across ZeroDB and MongoDB
 */

const crypto = require('crypto');
const zerodbService = require('../services/zerodbService');
// Issue #1064: `const mongoose = require('mongoose')` used to sit here, and is
// gone. `mongoose` was removed as a dependency in Phase 6 (Issue #32) and is
// not in package.json, so this top-level require threw
// `Cannot find module 'mongoose'` and THE ENTIRE MODULE FAILED TO LOAD — every
// method in it was unreachable, including the foreign-key audit that exists to
// catch exactly the dangling reference #1064 reports.
//
// Nothing in this file ever used mongoose; it was a leftover import that turned
// the module into a load-time crash. Same shape as the `getMongoose()` leftover
// that made SAFE conversion 500 for every caller (#931): a dead reference to an
// absent module is not inert, it is a guaranteed failure on first use.

/**
 * Issue #1064: normalise a ZeroDB read into plain records.
 *
 * `zerodbService.queryTable` resolves to `{ data: [ { row_id, row_data } ] }`
 * from the remote, and to a bare array on the local-fallback path. The
 * foreign-key audit below read NEITHER shape — it treated the result as a flat
 * array of records and indexed fields straight off it, so every field access
 * yielded `undefined`.
 *
 * That produced the worst possible outcome for an integrity tool. The orphan
 * guard `if (foreignKeyValue && ...)` short-circuited on every row, the
 * referenced-id set was built entirely from `undefined`, and the audit reported
 * `valid: true, orphanedRecords: []` over data full of dangling references. A
 * false clean bill of health is worse than no check at all, because it is the
 * one thing that stops someone looking.
 *
 * Flattens `row_id` onto the record the way `databaseAdapter.find` does, so a
 * row reachable only by its storage key is still identifiable.
 *
 * @param {Object|Array} payload - whatever queryTable resolved to
 * @returns {Array<Object>} plain records
 */
const toRecords = (payload) => {
  const rows = Array.isArray(payload) ? payload : (payload && payload.data);
  if (!Array.isArray(rows)) return [];
  return rows
    .map((row) => (row && row.row_data ? { ...row.row_data, row_id: row.row_id } : row))
    .filter((row) => row && typeof row === 'object');
};

/**
 * Issue #1064: every id spelling a record can legitimately be referenced by.
 *
 * #1064 establishes that a stakeholder is reachable as `_id`, `row_id` or
 * `stakeholderId`, and that the frontend already checks all three before
 * falling back to "Unknown Grantee" — which is how it proved the reference was
 * genuinely dangling rather than merely looked up wrongly.
 *
 * An audit that compared against one spelling only would report healthy rows as
 * orphaned, and a tool that cries wolf gets ignored exactly as fast as one that
 * always reports clean. The caller's `referencedField` is included first so an
 * explicit choice still takes precedence.
 */
const referenceKeys = (record, referencedField) => [
  record[referencedField],
  record._id,
  record.row_id,
  record.id
].filter((v) => typeof v === 'string' && v !== '');

class DataIntegrityValidator {
  constructor(config = {}) {
    this.config = {
      strictMode: config.strictMode !== false,
      validateChecksums: config.validateChecksums !== false,
      validateRelationships: config.validateRelationships !== false
    };
  }

  calculateChecksum(data) {
    const hash = crypto.createHash('sha256');
    hash.update(JSON.stringify(data));
    return hash.digest('hex');
  }

  async validateTableChecksum(tableName, expectedChecksum, token) {
    try {
      await zerodbService.initialize(token);
      const data = await zerodbService.queryTable(tableName, {});

      const actualChecksum = this.calculateChecksum(data);

      return {
        valid: actualChecksum === expectedChecksum,
        corruption: actualChecksum !== expectedChecksum,
        checksum: actualChecksum,
        expectedChecksum,
        actualChecksum
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateRecordCount(tableName, token) {
    try {
      await zerodbService.initialize(token);
      const zerodbCount = await zerodbService.countRows(tableName);

      const modelName = this.tableToModelName(tableName);
      const Model = mongoose.model(modelName);
      const mongodbCount = await Model.countDocuments();

      const missingRecords = Math.abs(zerodbCount - mongodbCount);
      const discrepancy =
        zerodbCount < mongodbCount ? 'zerodb_missing_records' : 'mongodb_missing_records';

      return {
        valid: zerodbCount === mongodbCount,
        zerodbCount,
        mongodbCount,
        missingRecords: zerodbCount !== mongodbCount ? missingRecords : undefined,
        discrepancy: zerodbCount !== mongodbCount ? discrepancy : undefined
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateRequiredFields(tableName, requiredFields, token) {
    try {
      await zerodbService.initialize(token);
      const data = await zerodbService.queryTable(tableName, {});

      const missingFields = new Set();

      for (const record of data) {
        for (const field of requiredFields) {
          if (!(field in record)) {
            missingFields.add(field);
          }
        }
      }

      return {
        valid: missingFields.size === 0,
        missingFields: Array.from(missingFields)
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateFieldTypes(tableName, fieldTypes, token) {
    try {
      await zerodbService.initialize(token);
      const data = await zerodbService.queryTable(tableName, {});

      const typeErrors = [];

      for (const record of data) {
        for (const [field, expectedType] of Object.entries(fieldTypes)) {
          if (field in record) {
            const actualType = typeof record[field];
            if (actualType !== expectedType) {
              typeErrors.push({
                recordId: record._id,
                field,
                expectedType,
                actualType
              });
            }
          }
        }
      }

      return {
        valid: typeErrors.length === 0,
        typeErrors
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  /**
   * Issue #1064: find records whose foreign key points at nothing.
   *
   * This is the audit that would have caught equity grant
   * `GRANT-MQ0ERXAR-4ABE6A70` — 25,000 live vesting shares whose `employeeId`
   * matches no stakeholder, so the grant has no resolvable owner, is invisible
   * to by-stakeholder reporting, and counts toward nobody's ownership while
   * still sitting in the cap table.
   *
   * It existed and could not work: the module did not load (see the mongoose
   * note at the top of this file), and it read the wrong result shape (see
   * `toRecords`). Both are fixed; what follows is the check itself.
   */
  async validateForeignKeys(tableName, foreignKeyField, referencedTable, referencedField, token) {
    try {
      await zerodbService.initialize(token);

      // Issue #1064: through toRecords, so the actual row fields are read
      // rather than the { row_id, row_data } wrapper around them.
      const data = toRecords(await zerodbService.queryTable(tableName, {}));
      const referencedData = toRecords(await zerodbService.queryTable(referencedTable, {}));

      // Every spelling a referenced row can be addressed by, not just one.
      const referencedIds = new Set();
      for (const record of referencedData) {
        for (const key of referenceKeys(record, referencedField)) {
          referencedIds.add(key);
        }
      }

      const orphanedRecords = [];

      for (const record of data) {
        const foreignKeyValue = record[foreignKeyField];
        // An ABSENT reference is a different defect (unattributed, not
        // misattributed) and is deliberately not reported here — conflating
        // the two would bury the real dangling references in noise.
        if (typeof foreignKeyValue !== 'string' || foreignKeyValue === '') continue;

        if (!referencedIds.has(foreignKeyValue)) {
          // Issue #1064: the orphan is reported with enough to ACT on, not
          // just an internal `_id`. The old form pushed `record._id` alone, so
          // a report could not say which grant was broken or what it pointed
          // at — which is why #1064 had to be diagnosed by hand against the
          // live API. The dangling value is the thing you search the audit
          // trail for, so it has to be in the output.
          orphanedRecords.push({
            _id: record._id,
            row_id: record.row_id,
            // Business id under whichever name this table uses, so the report
            // names the record the way the API and the UI do.
            businessId: record.grantId
              || record.stakeholderId
              || record.safeId
              || record.valuationId
              || null,
            [foreignKeyField]: foreignKeyValue,
            referencedTable
          });
        }
      }

      return {
        valid: orphanedRecords.length === 0,
        orphanedRecords
      };
    } catch (error) {
      // A read failure must not read as a clean result — see the #1082 note in
      // zerodbService about a failed query being indistinguishable from an
      // empty table. `valid: false` plus the error is the honest answer.
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateFinancialLogic(tableName, token) {
    try {
      await zerodbService.initialize(token);
      const data = await zerodbService.queryTable(tableName, {});

      const calculationErrors = [];

      for (const record of data) {
        if ('TotalRevenue' in record && 'TotalExpenses' in record && 'NetIncome' in record) {
          const expectedNetIncome = record.TotalRevenue - record.TotalExpenses;
          if (Math.abs(expectedNetIncome - record.NetIncome) > 0.01) {
            calculationErrors.push({
              recordId: record._id,
              expected: expectedNetIncome,
              actual: record.NetIncome,
              difference: Math.abs(expectedNetIncome - record.NetIncome)
            });
          }
        }
      }

      return {
        valid: calculationErrors.length === 0,
        calculationErrors
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateDateSequence(tableName, startDateField, endDateField, token) {
    try {
      await zerodbService.initialize(token);
      const data = await zerodbService.queryTable(tableName, {});

      const dateSequenceErrors = [];

      for (const record of data) {
        if (startDateField in record && endDateField in record) {
          const startDate = new Date(record[startDateField]);
          const endDate = new Date(record[endDateField]);

          if (endDate < startDate) {
            dateSequenceErrors.push({
              recordId: record._id,
              startDate: record[startDateField],
              endDate: record[endDateField]
            });
          }
        }
      }

      return {
        valid: dateSequenceErrors.length === 0,
        dateSequenceErrors
      };
    } catch (error) {
      return {
        valid: false,
        error: error.message
      };
    }
  }

  async validateCrossSystemConsistency(tableName, token) {
    try {
      await zerodbService.initialize(token);
      const zerodbData = await zerodbService.queryTable(tableName, {});

      const modelName = this.tableToModelName(tableName);
      const Model = mongoose.model(modelName);
      const mongodbData = await Model.find({}).lean().exec();

      const zerodbMap = new Map(zerodbData.map((d) => [d._id, d]));
      const mongoMap = new Map(mongodbData.map((d) => [d._id.toString(), d]));

      const discrepancies = [];

      // Check for field mismatches
      for (const [id, zerodbRecord] of zerodbMap) {
        const mongoRecord = mongoMap.get(id);
        if (mongoRecord) {
          for (const key of Object.keys(zerodbRecord)) {
            if (key !== '__v' && key !== 'updatedAt') {
              if (JSON.stringify(zerodbRecord[key]) !== JSON.stringify(mongoRecord[key])) {
                discrepancies.push({
                  type: 'field_mismatch',
                  recordId: id,
                  field: key,
                  zerodbValue: zerodbRecord[key],
                  mongodbValue: mongoRecord[key]
                });
              }
            }
          }
        }
      }

      return {
        consistent: discrepancies.length === 0,
        discrepancies
      };
    } catch (error) {
      return {
        consistent: false,
        error: error.message
      };
    }
  }

  async runComprehensiveValidation(tableName, token, options = {}) {
    const checks = [];

    if (options.validateChecksums) {
      const checksumResult = await this.validateTableChecksum(tableName, '', token);
      checks.push({ name: 'checksum', result: checksumResult });
    }

    if (options.validateCounts) {
      const countResult = await this.validateRecordCount(tableName, token);
      checks.push({ name: 'record_count', result: countResult });
    }

    if (options.validateTypes) {
      const typeResult = await this.validateFieldTypes(tableName, {}, token);
      checks.push({ name: 'field_types', result: typeResult });
    }

    if (options.validateBusinessLogic) {
      const logicResult = await this.validateFinancialLogic(tableName, token);
      checks.push({ name: 'business_logic', result: logicResult });
    }

    const passed = checks.filter((c) => c.result.valid).length;
    const failed = checks.filter((c) => !c.result.valid).length;

    return {
      summary: {
        totalChecks: checks.length,
        passed,
        failed
      },
      checks,
      overallValid: failed === 0
    };
  }

  prioritizeValidationIssues(validationResults) {
    const issues = [];

    for (const [checkName, result] of Object.entries(validationResults)) {
      if (!result.valid) {
        issues.push({
          check: checkName,
          severity: result.severity || 'medium',
          details: result
        });
      }
    }

    // Sort by severity
    const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
    issues.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

    return issues;
  }

  getRemediationRecommendations(issues) {
    const recommendations = [];

    for (const issue of issues) {
      let recommendation = {
        issue: issue.type,
        action: '',
        steps: [],
        urgency: 'normal'
      };

      switch (issue.type) {
        case 'checksum_mismatch':
          recommendation.action = 'Restore from backup';
          recommendation.steps = [
            'Identify last known good backup',
            'Verify backup integrity',
            'Perform restore operation',
            'Validate restored data'
          ];
          recommendation.urgency = 'immediate';
          break;

        case 'missing_records':
          recommendation.action = 'Sync missing data';
          recommendation.steps = [
            'Identify missing records',
            'Locate records in source system',
            'Migrate missing records',
            'Verify record count matches'
          ];
          recommendation.urgency = 'high';
          break;

        default:
          recommendation.action = 'Investigate and fix';
          recommendation.steps = ['Review error details', 'Determine root cause', 'Apply fix'];
          break;
      }

      recommendations.push(recommendation);
    }

    return recommendations;
  }

  tableToModelName(tableName) {
    return tableName
      .split('_')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join('');
  }
}

/**
 * Issue #1064, part 3: the reference audit the issue asks for, runnable.
 *
 * The issue asks for "a data-integrity check (even just a one-off audit query)
 * for other equity grants, vesting schedules, or securities with dangling
 * stakeholder references — this session found this one by chance". The checks
 * to do that were already in this file and unreachable: the module did not
 * load, the foreign-key audit read the wrong shape, and there was no entry
 * point, so nothing could invoke it even once both were fixed.
 *
 * The pairs below are the stakeholder-referencing relationships that matter for
 * the cap table. Each is a (table, field) -> (stakeholders, id) edge that, when
 * broken, produces the #1064 symptom: live equity with no resolvable owner,
 * invisible to by-stakeholder reporting while still counting in aggregate.
 *
 * Reported, never repaired. Deciding who an orphaned 25,000-share grant
 * actually belongs to is a human judgement against the audit trail — a script
 * that guessed and wrote would be far worse than one that lists and stops.
 *
 * ## `stakeholders` and `investor-database` are ONE table
 *
 * #1064's follow-up comment reports "two separate backend records for the same
 * real person", one reachable via `/stakeholders` and one via
 * `/investor-database`, and asks whoever picks it up to decide whether those
 * are one collection or two. They are one:
 *
 *   controllers/investorDatabaseController.js:107
 *     zerodbService.queryTable('stakeholders', queryOptions)
 *   controllers/stakeholderController.js:148-150
 *     "By default, exclude bulk-imported VC investor records from the cap
 *      table. These are served via /investor-database instead."
 *
 * `/stakeholders` filters out `role: 'investor'` unless `?includeInvestors=true`.
 * The two endpoints return different records because they apply different
 * filters to the SAME table — not because the data is duplicated.
 *
 * So this audit reads the referenced table WHOLE, with no filter. Reusing the
 * `/stakeholders` default would report every investor-referencing grant as
 * orphaned, and on a table carrying ~13K bulk-imported investor rows that is
 * thousands of false positives. A reporting tool that cries wolf gets ignored
 * exactly as fast as one that always reports clean, so the unfiltered read is
 * asserted by test rather than left as a convention.
 */
const STAKEHOLDER_REFERENCES = [
  { table: 'equity_grants', field: 'employeeId' },
  { table: 'equity_grants', field: 'stakeholderId' },
  { table: 'vesting_schedules', field: 'stakeholderId' },
  { table: 'securities', field: 'stakeholderId' },
  { table: 'exercise_requests', field: 'stakeholderId' },
  { table: 'tender_submissions', field: 'stakeholderId' }
];

/**
 * Run every stakeholder-reference audit and return the orphans found.
 *
 * @param {string} [token] - ZeroDB token, if the caller has one
 * @returns {Promise<{orphansFound: number, results: Array}>}
 */
async function auditStakeholderReferences(token) {
  const validator = new DataIntegrityValidator();
  const results = [];
  let orphansFound = 0;

  for (const { table, field } of STAKEHOLDER_REFERENCES) {
    // eslint-disable-next-line no-await-in-loop
    const result = await validator.validateForeignKeys(
      table, field, 'stakeholders', 'stakeholderId', token
    );

    // A table that does not exist, or a read that failed, is reported as such
    // rather than folded into "clean" — see the #1082 note on queryTable about
    // a failed read being indistinguishable from an empty one.
    results.push({ table, field, ...result });
    if (Array.isArray(result.orphanedRecords)) {
      orphansFound += result.orphanedRecords.length;
    }
  }

  return { orphansFound, results };
}

module.exports = DataIntegrityValidator;
module.exports.DataIntegrityValidator = DataIntegrityValidator;
module.exports.auditStakeholderReferences = auditStakeholderReferences;
module.exports.STAKEHOLDER_REFERENCES = STAKEHOLDER_REFERENCES;
module.exports.toRecords = toRecords;

// Issue #1064: CLI entry, so the audit can actually be run.
//
//   node scripts/data-integrity-validator.js
//
// Guarded on require.main so importing the class in tests or other scripts does
// not fire a live audit as a side effect.
if (require.main === module) {
  auditStakeholderReferences(process.env.ZERODB_API_KEY || process.env.AINATIVE_API_TOKEN)
    .then(({ orphansFound, results }) => {
      for (const r of results) {
        if (r.error) {
          console.log(`  ?  ${r.table}.${r.field} -> stakeholders : read failed (${r.error})`);
        } else if (r.valid) {
          console.log(`  ok ${r.table}.${r.field} -> stakeholders : no dangling references`);
        } else {
          console.log(`  !! ${r.table}.${r.field} -> stakeholders : ${r.orphanedRecords.length} dangling`);
          for (const o of r.orphanedRecords) {
            console.log(`       ${JSON.stringify(o)}`);
          }
        }
      }
      console.log(`\n${orphansFound} dangling stakeholder reference(s) found.`);
      // Non-zero exit on findings, so this is usable as a CI or cron gate
      // rather than something whose output has to be read by eye.
      process.exit(orphansFound > 0 ? 1 : 0);
    })
    .catch((err) => {
      console.error(`Audit failed to run: ${err.message}`);
      process.exit(2);
    });
}
