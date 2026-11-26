/**
 * Issue #1064 — the dangling-reference audit the issue asks for (part 3)
 * already existed and could not work.
 *
 * `scripts/data-integrity-validator.js` ships a `validateForeignKeys`, which is
 * exactly the check that would have caught equity grant
 * `GRANT-MQ0ERXAR-4ABE6A70` pointing at a stakeholder id that matches no
 * stakeholder. It never did, for two independent reasons — both of which this
 * suite pins, because the script had NO tests at all, which is how a tool whose
 * entire job is detecting broken data stayed broken itself.
 *
 * ## Defect 1: the script cannot load
 *
 *     const mongoose = require('mongoose');   // line 11, top level
 *
 * `mongoose` was removed as a dependency in Phase 6 (Issue #32) and is not in
 * package.json. So `require('./scripts/data-integrity-validator.js')` throws
 * `Cannot find module 'mongoose'` before any method is reachable. Nothing in
 * the file uses mongoose — it is a leftover import that turns the whole module
 * into a load-time crash. Same shape as the `getMongoose()` leftover that made
 * SAFE conversion 500 for everyone (#931).
 *
 * ## Defect 2: it reads the wrong shape, so it finds nothing
 *
 *     const data = await zerodbService.queryTable(tableName, {});
 *     const referencedIds = new Set(referencedData.map((r) => r[referencedField]));
 *     ...
 *     const foreignKeyValue = record[foreignKeyField];
 *
 * `queryTable` resolves to `{ data: [ { row_id, row_data } ] }`, not a flat
 * array of records. So:
 *
 *   - `referencedData.map(...)` maps over a non-array (or over wrappers), and
 *     every `r[referencedField]` is `undefined` — `referencedIds` ends up
 *     `{ undefined }` or empty.
 *   - `record[foreignKeyField]` is `undefined` for every row, so the
 *     `if (foreignKeyValue && ...)` guard short-circuits on EVERY record.
 *
 * The result is the worst possible failure for an integrity tool: it reports
 * `valid: true, orphanedRecords: []` on data that is full of dangling
 * references. A false clean bill of health is worse than no check, because it
 * is the one thing that makes someone stop looking.
 *
 * Both are fixed, and these tests assert the check actually finds a dangling
 * reference — including the real #1064 shape, where a grant's `employeeId`
 * matches no stakeholder under any of the three id spellings.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  queryTable: jest.fn()
}));

const zerodbService = require('../../../services/zerodbService');

/** ZeroDB's real read shape: a wrapper around row_id/row_data pairs. */
const asZeroDbRows = (records) => ({
  data: records.map((r, i) => ({ row_id: `row_${i + 1}`, row_data: { ...r } }))
});

describe('Issue #1064 — the integrity validator must load at all', () => {
  it('requires without throwing', () => {
    // Defect 1. Pre-fix this threw `Cannot find module 'mongoose'`, so every
    // other case in this file was unreachable and the script was dead.
    expect(() => require('../../../scripts/data-integrity-validator.js')).not.toThrow();
  });

  it('does not import mongoose, which is not a dependency', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', '..', 'scripts', 'data-integrity-validator.js'),
      'utf8'
    );

    // Asserted structurally as well as behaviourally: a re-added import would
    // break the script at load time again, and the behavioural test above
    // would be the only thing catching it — in a file someone might skip.
    //
    // Comments are stripped first. The explanation of why the import was
    // removed necessarily names it, and this assertion is about CODE — the
    // same distinction the #1291 route guard had to make.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/.*$/gm, '');

    expect(code).not.toMatch(/require\(['"]mongoose['"]\)/);
    // And the removal must stay explained, so the next reader does not
    // "helpfully" restore the import to fix an apparently-missing dependency.
    expect(src).toMatch(/Phase 6|Issue #32/);
  });
});

describe('Issue #1064 — validateForeignKeys actually detects dangling references', () => {
  let DataIntegrityValidator;
  let validator;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    DataIntegrityValidator = require('../../../scripts/data-integrity-validator.js');
    validator = new DataIntegrityValidator();
  });

  it('finds the #1064 shape: a grant whose employeeId matches no stakeholder', async () => {
    // The real production record from the issue.
    zerodbService.queryTable.mockImplementation(async (table) => {
      if (table === 'equity_grants') {
        return asZeroDbRows([
          {
            _id: 'g1',
            grantId: 'GRANT-MQ0ERXAR-4ABE6A70',
            employeeId: '87c8e6e8-2a06-4435-82a2-6c0f3e1ee980',
            numberOfShares: 25000
          },
          { _id: 'g2', grantId: 'GRANT-OK', employeeId: 'stake_real', numberOfShares: 100 }
        ]);
      }
      return asZeroDbRows([{ _id: 's1', stakeholderId: 'stake_real', name: 'Real Person' }]);
    });

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    // Pre-fix: valid true, orphanedRecords [] — a false clean bill of health
    // on exactly the record #1064 reports.
    expect(result.valid).toBe(false);
    expect(result.orphanedRecords).toHaveLength(1);
    expect(JSON.stringify(result.orphanedRecords)).toContain('GRANT-MQ0ERXAR-4ABE6A70');
  });

  it('reports valid when every reference resolves', async () => {
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? asZeroDbRows([{ _id: 'g1', employeeId: 'stake_a' }, { _id: 'g2', employeeId: 'stake_b' }])
        : asZeroDbRows([{ stakeholderId: 'stake_a' }, { stakeholderId: 'stake_b' }])
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    // The check must not cry wolf either — a tool that always reports broken
    // gets ignored as fast as one that always reports clean.
    expect(result.valid).toBe(true);
    expect(result.orphanedRecords).toHaveLength(0);
  });

  it('does not treat a missing or empty reference as dangling', async () => {
    // A grant with no employeeId at all is a different problem (unattributed,
    // not misattributed) and is not what this check is for. Conflating them
    // would bury the real dangling references in noise.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? asZeroDbRows([
          { _id: 'g1' },
          { _id: 'g2', employeeId: null },
          { _id: 'g3', employeeId: '' },
          { _id: 'g4', employeeId: 'stake_a' }
        ])
        : asZeroDbRows([{ stakeholderId: 'stake_a' }])
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    expect(result.valid).toBe(true);
    expect(result.orphanedRecords).toHaveLength(0);
  });

  it('resolves a reference under any of the three id spellings', async () => {
    // #1064 establishes that a stakeholder is reachable as `_id`, `row_id` or
    // `stakeholderId`, and that the frontend already checks all three before
    // saying "Unknown Grantee". An audit that checked only one spelling would
    // report healthy grants as orphaned and be useless.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? asZeroDbRows([
          { _id: 'g1', employeeId: 'by-underscore-id' },
          { _id: 'g2', employeeId: 'by-business-id' },
          { _id: 'g3', employeeId: 'row_3' }
        ])
        : {
          data: [
            { row_id: 'row_1', row_data: { _id: 'by-underscore-id', stakeholderId: 'sh-1' } },
            { row_id: 'row_2', row_data: { _id: 'other', stakeholderId: 'by-business-id' } },
            { row_id: 'row_3', row_data: { _id: 'third', stakeholderId: 'sh-3' } }
          ]
        }
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    expect(result.orphanedRecords).toHaveLength(0);
    expect(result.valid).toBe(true);
  });

  it('handles a bare-array read shape as well as the wrapper', async () => {
    // zerodbService returns a bare array on the local-fallback path and a
    // wrapper from the remote, so the audit must not depend on which one it
    // got. Reading only one shape is the whole of defect 2.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? [{ _id: 'g1', employeeId: 'missing-person' }]
        : [{ stakeholderId: 'someone-else' }]
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    expect(result.valid).toBe(false);
    expect(result.orphanedRecords).toHaveLength(1);
  });

  it('reports an empty referenced table as every reference dangling, not as clean', async () => {
    // The dangerous degenerate case. If the stakeholders read comes back empty
    // — including because it FAILED (#1082) — then every grant reference is
    // unresolvable, and saying so is correct. Pre-fix this returned
    // `valid: true` because referencedIds and the per-record lookups were both
    // undefined, which is the false-clean failure mode in its purest form.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? asZeroDbRows([{ _id: 'g1', employeeId: 'a' }, { _id: 'g2', employeeId: 'b' }])
        : asZeroDbRows([])
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    expect(result.valid).toBe(false);
    expect(result.orphanedRecords).toHaveLength(2);
  });

  it('does NOT report a grant that references an investor-role stakeholder', async () => {
    // Issue #1064's own correction comment is the important case here, and the
    // one that would make this audit actively harmful if gotten wrong.
    //
    // That comment reports the grant's employeeId (87c8e6e8-...) is NOT
    // dangling after all: it resolves against `GET /api/v1/investor-database`,
    // which returns an 'Ayori Selassie' record, while
    // `GET /api/v1/stakeholders` returns a DIFFERENT record for the same person
    // with no shared key — concluding there are "two separate backend records
    // for the same real person" in two collections, and asking whoever picks
    // this up to decide whether they are one table or two.
    //
    // THEY ARE ONE TABLE. Both endpoints read `stakeholders`:
    //
    //   controllers/investorDatabaseController.js:107
    //     zerodbService.queryTable('stakeholders', queryOptions)
    //   controllers/stakeholderController.js:148-150
    //     "By default, exclude bulk-imported VC investor records from the cap
    //      table. These are served via /investor-database instead."
    //
    // `/stakeholders` filters out `role: 'investor'` unless
    // `?includeInvestors=true`. The two endpoints differ because they apply
    // different filters to one table, not because the data is duplicated.
    //
    // The consequence for this audit is direct: it must read the table WHOLE.
    // An audit that reused the `/stakeholders` default filter would report
    // every investor-referencing grant as orphaned — turning a reporting tool
    // into a generator of ~13,000 false positives (the row count that comment
    // thread cites), which is the one outcome worse than no audit at all.
    zerodbService.queryTable.mockImplementation(async (table) => {
      if (table === 'equity_grants') {
        return asZeroDbRows([{
          _id: 'g1',
          grantId: 'GRANT-MQ0ERXAR-4ABE6A70',
          employeeId: '87c8e6e8-2a06-4435-82a2-6c0f3e1ee980',
          numberOfShares: 25000
        }]);
      }
      // The investor-role row, present in `stakeholders` and reachable only by
      // its row_id — exactly the shape the correction comment describes.
      return {
        data: [{
          row_id: '87c8e6e8-2a06-4435-82a2-6c0f3e1ee980',
          row_data: {
            _id: 'a759ca41-24dc-4bf4-ac4b-1079aa7c8f4d',
            stakeholderId: 'stakeholder_9e40c05c-e29f-480d-95ff-819dc20f86b7',
            name: 'Ayori Selassie',
            role: 'investor'
          }
        }]
      };
    });

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    // Resolves via row_id. Not an orphan — and an investor role is not a
    // reason to call it one.
    expect(result.valid).toBe(true);
    expect(result.orphanedRecords).toHaveLength(0);
  });

  it('reads the referenced table unfiltered, never through a role filter', async () => {
    // The structural half of the case above. A filter added here later would
    // reintroduce those false positives silently, so it is asserted on the
    // actual call rather than left to review.
    zerodbService.queryTable.mockResolvedValue(asZeroDbRows([]));

    await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    for (const [, options] of zerodbService.queryTable.mock.calls) {
      const filter = (options && options.filter) || {};
      expect(filter.role).toBeUndefined();
      expect(Object.keys(filter)).toHaveLength(0);
    }
  });

  it('surfaces a read failure as an error rather than as a clean result', async () => {
    zerodbService.queryTable.mockRejectedValue(new Error('ZeroDB unavailable'));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/unavailable/i);
  });

  it('identifies an orphan usefully, not just by an internal id', async () => {
    // `orphanedRecords.push(record._id)` gave an internal id and nothing else,
    // so a report could not say WHICH grant or what it pointed at. #1064 had
    // to be diagnosed by hand against the live API for exactly that reason.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'equity_grants'
        ? asZeroDbRows([{ _id: 'g1', grantId: 'GRANT-X', employeeId: 'ghost', numberOfShares: 25000 }])
        : asZeroDbRows([{ stakeholderId: 'real' }])
    ));

    const result = await validator.validateForeignKeys(
      'equity_grants', 'employeeId', 'stakeholders', 'stakeholderId'
    );

    const [orphan] = result.orphanedRecords;
    const described = JSON.stringify(orphan);
    // The dangling VALUE has to be in the report: without it there is nothing
    // to search the audit trail for.
    expect(described).toContain('ghost');
    expect(described).toContain('GRANT-X');
  });
});

describe('Issue #1064 — the audit is runnable, and reports without repairing', () => {
  let auditStakeholderReferences;
  let STAKEHOLDER_REFERENCES;

  beforeEach(() => {
    jest.clearAllMocks();
    // eslint-disable-next-line global-require
    const mod = require('../../../scripts/data-integrity-validator.js');
    auditStakeholderReferences = mod.auditStakeholderReferences;
    STAKEHOLDER_REFERENCES = mod.STAKEHOLDER_REFERENCES;
  });

  it('exposes an audit entry point at all', () => {
    // Part 3 of the issue asks for a runnable check. Before this the checks
    // existed as a library with no entry point, so nothing could invoke them
    // even once the two defects above were fixed.
    expect(typeof auditStakeholderReferences).toBe('function');
    expect(Array.isArray(STAKEHOLDER_REFERENCES)).toBe(true);
    expect(STAKEHOLDER_REFERENCES.length).toBeGreaterThanOrEqual(4);
  });

  it('covers the three record types the issue names', () => {
    // "other equity grants, vesting schedules, or securities with dangling
    // stakeholder references"
    const tables = new Set(STAKEHOLDER_REFERENCES.map((r) => r.table));
    expect(tables.has('equity_grants')).toBe(true);
    expect(tables.has('vesting_schedules')).toBe(true);
    expect(tables.has('securities')).toBe(true);
  });

  it('audits equity_grants.employeeId, the exact #1064 edge', () => {
    const edges = STAKEHOLDER_REFERENCES.map((r) => `${r.table}.${r.field}`);
    expect(edges).toContain('equity_grants.employeeId');
  });

  it('aggregates orphans across every audited relationship', async () => {
    zerodbService.queryTable.mockImplementation(async (table) => {
      if (table === 'stakeholders') return asZeroDbRows([{ stakeholderId: 'real' }]);
      if (table === 'equity_grants') {
        return asZeroDbRows([{ _id: 'g1', grantId: 'GRANT-X', employeeId: 'ghost' }]);
      }
      if (table === 'vesting_schedules') {
        return asZeroDbRows([{ _id: 'v1', stakeholderId: 'phantom' }]);
      }
      return asZeroDbRows([]);
    });

    const { orphansFound, results } = await auditStakeholderReferences();

    expect(orphansFound).toBe(2);
    expect(results.length).toBe(STAKEHOLDER_REFERENCES.length);
    expect(JSON.stringify(results)).toContain('ghost');
    expect(JSON.stringify(results)).toContain('phantom');
  });

  it('reports zero on clean data', async () => {
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'stakeholders'
        ? asZeroDbRows([{ stakeholderId: 'real' }])
        : asZeroDbRows([{ _id: 'x', employeeId: 'real', stakeholderId: 'real' }])
    ));

    const { orphansFound } = await auditStakeholderReferences();
    expect(orphansFound).toBe(0);
  });

  it('never writes — it is a report, not a repair', async () => {
    // Deciding who an orphaned 25,000-share grant belongs to is a human
    // judgement against the audit trail. A script that guessed and wrote would
    // be far worse than one that lists and stops.
    zerodbService.queryTable.mockImplementation(async (table) => (
      table === 'stakeholders'
        ? asZeroDbRows([])
        : asZeroDbRows([{ _id: 'g1', employeeId: 'ghost' }])
    ));

    await auditStakeholderReferences();

    // The mocked service exposes only initialize/queryTable; assert no write
    // method was ever reached for by name.
    for (const writeName of ['insertRow', 'updateRows', 'deleteRows', 'deleteRowById']) {
      expect(zerodbService[writeName]).toBeUndefined();
    }
  });

  it('does not fire the audit merely because the module was required', () => {
    // The CLI block is guarded on require.main, so importing the class in a
    // test or another script must not start a live audit as a side effect.
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });
});
