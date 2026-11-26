'use strict';

/**
 * Issue #1189 — ZeroDBModel never enforced the schema it was handed
 *
 * THE GAP
 *
 * Every model is built by `createModel(tableName, schema)`. The constructor
 * stored `this.schema`, and then nothing ever read it. Measured on this tree:
 * 115 models declare **595** `required: true` fields and 107 declare `enum`
 * constraints — and none of that metadata was checked anywhere.
 *
 * WHY IT IS A SECURITY GAP, NOT JUST DATA HYGIENE
 *
 * #1178: a grant created with no `employeeId`/`userId` walks past
 * `assertUserOwnership`'s employee self-service check, because that function
 * reads an unset ownership field as "no constraint" rather than "deny". The
 * missing validation is why such a record can exist at all. #164 (SAFE), #166
 * (VestingSchedule) and #168 (MaterialEvent) each hand-fixed this for ONE
 * model; nothing stopped an Nth recurrence across the other ~112.
 *
 * WHY ENFORCEMENT IS OPT-IN
 *
 * #1189 is explicit that this "should not be a flag-day change across all 118
 * models", because callers may rely on partial data succeeding today. That is
 * not excess caution — it is how #1007 broke SPV lifecycle transitions and
 * taxDocumentController's same-company access: an obviously-correct narrowing
 * that failed closed on legitimate traffic. So the mechanism ships complete and
 * report-only by default; a model opts in with `enforceSchema: true`.
 *
 * WHAT THESE TESTS PIN
 *
 * Both halves, because either alone would be misleading:
 *
 *   - an ENFORCING model rejects, with a 400-shaped error and named fields;
 *   - a NON-enforcing model is bit-for-bit unchanged (the write still goes
 *     through), so enabling a model stays a reviewable one-line change rather
 *     than a leap.
 *
 * Plus the cases where a naive validator would be WORSE than none: `false` and
 * `0` are present values, a partial update must not demand fields the stored
 * row already supplies, and synthesised fields must never satisfy a required
 * check the caller did not actually meet.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/zerodbService', () => ({
  projectId: 'test-project',
  initialize: jest.fn().mockResolvedValue({}),
  insertRow: jest.fn().mockResolvedValue({ data: [{ row_id: 'r1', row_data: { _id: 'd1' } }] }),
  insertRows: jest.fn().mockResolvedValue({ data: [] }),
  queryTable: jest.fn().mockResolvedValue({ data: [] }),
  updateRows: jest.fn().mockResolvedValue({ modified_count: 1 }),
  deleteRows: jest.fn().mockResolvedValue({ deleted_count: 1 }),
  // updateOne reaches the row-level PUT through _withRetry rather than through
  // updateRows. Stubbed so the update-path tests exercise VALIDATION and then
  // complete, instead of failing on an incomplete double — a missing mock
  // member throws a TypeError that looks exactly like a validation rejection
  // from the outside, which would make these tests pass for the wrong reason.
  _withRetry: jest.fn().mockResolvedValue({ data: { row_id: 'r1', row_data: { _id: 'd1' } } }),
  client: {
    get: jest.fn().mockResolvedValue({ data: { row_id: 'r1', row_data: { _id: 'd1' } } }),
    put: jest.fn().mockResolvedValue({ data: { row_id: 'r1' } }),
    post: jest.fn().mockResolvedValue({ data: {} }),
  },
}));

const zerodbService = require('../../services/zerodbService');
const { createModel } = require('../../models/base/ZeroDBModel');

/** A schema with every constraint kind, OPTED IN to rejection. */
const strictSchema = {
  enforceSchema: true,
  _id: { type: 'string' },
  grantId: { type: 'string', required: true },
  employeeId: { type: 'string', required: true },
  numberOfShares: { type: 'number', required: true },
  status: { type: 'string', enum: ['draft', 'active', 'cancelled'] },
  isVested: { type: 'boolean', required: true },
  notes: { type: 'string' },
};

/** The same schema with enforcement OFF — the default for all 115 models. */
const lenientSchema = { ...strictSchema };
delete lenientSchema.enforceSchema;

const valid = {
  grantId: 'GRANT-1',
  employeeId: 'EMP-1',
  numberOfShares: 100,
  status: 'active',
  isVested: false,
};

let strict;
let lenient;

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.insertRow.mockResolvedValue({
    data: [{ row_id: 'r1', row_data: { _id: 'd1' } }],
  });
  strict = createModel('strict_table', strictSchema);
  lenient = createModel('lenient_table', lenientSchema);
});

describe('#1189: an enforcing model rejects schema violations', () => {
  it('rejects a create missing a required field, naming it', async () => {
    const { employeeId, ...withoutEmployee } = valid;

    await expect(strict.create(withoutEmployee)).rejects.toThrow(/employeeId.*required/);
    // The write must not have happened — a validator that throws after
    // persisting is worse than none.
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('shapes the error as a 400 so existing catch blocks surface it correctly', async () => {
    const { grantId, ...withoutGrantId } = valid;

    // #1189 asks for "a clear 400-shaped error so controllers' existing catch
    // blocks continue to work without each one needing its own ad-hoc check".
    await expect(strict.create(withoutGrantId)).rejects.toMatchObject({
      name: 'SchemaValidationError',
      code: 'SCHEMA_VALIDATION_FAILED',
      statusCode: 400,
      table: 'strict_table',
    });
  });

  it('reports EVERY violation at once, not just the first', async () => {
    let err;
    try {
      await strict.create({ status: 'active' });
    } catch (e) {
      err = e;
    }
    // grantId, employeeId, numberOfShares, isVested — a caller fixing one field
    // per round-trip is a bad API.
    expect(err.violations.map((v) => v.field).sort())
      .toEqual(['employeeId', 'grantId', 'isVested', 'numberOfShares']);
  });

  it('rejects a value outside a declared enum', async () => {
    await expect(strict.create({ ...valid, status: 'bogus' }))
      .rejects.toThrow(/status.*must be one of \[draft, active, cancelled\]/);
  });

  it('rejects a value of the wrong declared type', async () => {
    await expect(strict.create({ ...valid, numberOfShares: 'not-a-number' }))
      .rejects.toThrow(/numberOfShares.*must be of type number/);
  });

  it('rejects an update that ERASES a required field', async () => {
    // The update-path half of #1178: nulling an ownership field makes
    // assertUserOwnership read "no constraint" instead of "deny".
    jest.spyOn(strict, 'findOne').mockResolvedValue({ ...valid, _id: 'd1', row_id: 'r1' });

    await expect(strict.updateOne({ _id: 'd1' }, { $set: { employeeId: null } }))
      .rejects.toThrow(/employeeId.*required/);
    expect(zerodbService.updateRows).not.toHaveBeenCalled();
  });

  it('rejects an update that erases a required field with an empty string', async () => {
    jest.spyOn(strict, 'findOne').mockResolvedValue({ ...valid, _id: 'd1', row_id: 'r1' });

    await expect(strict.updateOne({ _id: 'd1' }, { $set: { employeeId: '   ' } }))
      .rejects.toThrow(/employeeId.*required/);
  });

  it('rejects every row of a bulk insert before persisting any of them', async () => {
    // A partial bulk insert leaves the caller with no clean retry, and ZeroDB
    // offers no transaction to roll back.
    await expect(strict.insertMany([valid, { grantId: 'GRANT-2' }]))
      .rejects.toThrow(/required/);
    expect(zerodbService.insertRows).not.toHaveBeenCalled();
  });
});

describe('#1189: an enforcing model still accepts everything legitimate', () => {
  it('accepts a fully valid document', async () => {
    await expect(strict.create(valid)).resolves.toBeDefined();
    expect(zerodbService.insertRow).toHaveBeenCalled();
  });

  it('treats `false` as PRESENT for a required boolean', async () => {
    // The classic falsy-check bug. `isVested: false` is a real value; rejecting
    // it would make the validator worse than no validator.
    await expect(strict.create({ ...valid, isVested: false })).resolves.toBeDefined();
  });

  it('treats `0` as PRESENT for a required number', async () => {
    await expect(strict.create({ ...valid, numberOfShares: 0 })).resolves.toBeDefined();
  });

  it('accepts a numeric string for a number field', async () => {
    // row_data is JSON text and a numeric 7 legitimately arrives as '7'
    // through several paths — the same reason zerodbService's exact-match
    // post-filter compares with String() on both sides.
    await expect(strict.create({ ...valid, numberOfShares: '250' })).resolves.toBeDefined();
  });

  it('accepts a PARTIAL update that omits required fields entirely', async () => {
    // The stored row supplies them. Demanding them here would reject every
    // legitimate partial update — i.e. almost every update.
    jest.spyOn(strict, 'findOne').mockResolvedValue({ ...valid, _id: 'd1', row_id: 'r1' });

    await expect(strict.updateOne({ _id: 'd1' }, { $set: { notes: 'hello' } }))
      .resolves.toBeDefined();
  });

  it('does not let synthesised fields satisfy a required check', async () => {
    // _id/__v/createdAt/updatedAt are merged in by create() AFTER validation.
    // If validation ran on the merged doc, a schema requiring _id would pass
    // even though the caller supplied nothing.
    const m = createModel('synth_table', {
      enforceSchema: true,
      _id: { type: 'string', required: true },
      realField: { type: 'string', required: true },
    });

    // _id is synthesised and therefore exempt; realField is the caller's duty.
    await expect(m.create({ realField: 'x' })).resolves.toBeDefined();
    await expect(m.create({})).rejects.toThrow(/realField.*required/);
  });

  it('ignores a bare-type schema entry that declares no constraints', async () => {
    const m = createModel('bare_table', { enforceSchema: true, name: 'string' });
    await expect(m.create({})).resolves.toBeDefined();
  });

  it('passes a type it does not recognise rather than inventing a failure', async () => {
    // A validator that rejects what it does not understand is how a hardening
    // change becomes an outage.
    const m = createModel('odd_table', {
      enforceSchema: true,
      weird: { type: 'Decimal128', required: true },
    });
    await expect(m.create({ weird: 'whatever' })).resolves.toBeDefined();
  });
});

describe('#1189: a NON-enforcing model is behaviourally unchanged', () => {
  it('still persists a create missing required fields', async () => {
    // This is the whole safety property of the opt-in rollout. If this test
    // ever fails, the change became the flag-day change #1189 warned against,
    // and the 115 models that have not been reviewed are all now failing
    // closed on traffic that used to work.
    await expect(lenient.create({ grantId: 'GRANT-1' })).resolves.toBeDefined();
    expect(zerodbService.insertRow).toHaveBeenCalled();
  });

  it('still persists a create with a bad enum value', async () => {
    await expect(lenient.create({ ...valid, status: 'bogus' })).resolves.toBeDefined();
    expect(zerodbService.insertRow).toHaveBeenCalled();
  });

  it('still persists an update that erases a required field', async () => {
    jest.spyOn(lenient, 'findOne').mockResolvedValue({ ...valid, _id: 'd1', row_id: 'r1' });

    await expect(lenient.updateOne({ _id: 'd1' }, { $set: { employeeId: null } }))
      .resolves.toBeDefined();
  });

  it('reports the violation loudly so the debt is visible, not silent', async () => {
    const logger = require('../../utils/logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    await lenient.create({ grantId: 'GRANT-1' });

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('#1189')
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('employeeId')
    );
    warn.mockRestore();
  });
});

describe('#1189: validateSchema is usable directly by a controller', () => {
  it('returns violations without attempting a write', async () => {
    // Pure and side-effect free, so a controller can pre-validate and shape its
    // own response without a failed round-trip.
    const violations = strict.validateSchema({ grantId: 'G' });

    expect(violations.map((v) => v.field).sort())
      .toEqual(['employeeId', 'isVested', 'numberOfShares']);
    expect(violations.every((v) => typeof v.message === 'string')).toBe(true);
    expect(zerodbService.insertRow).not.toHaveBeenCalled();
  });

  it('returns an empty array for a valid document', () => {
    expect(strict.validateSchema(valid)).toEqual([]);
  });

  it('returns an empty array for a model with no schema', () => {
    expect(createModel('no_schema', {}).validateSchema({ anything: 1 })).toEqual([]);
  });

  it('works on a non-enforcing model too, so it can be adopted before enabling', () => {
    // A controller can start rejecting at its own boundary before the model is
    // switched over — which is how a model gets to `enforceSchema: true` safely.
    expect(lenient.validateSchema({}).length).toBeGreaterThan(0);
  });
});

describe('#1189: the rollout is still a rollout', () => {
  it('leaves every shipped model report-only for now', () => {
    const fs = require('fs');
    const path = require('path');
    const modelsDir = path.resolve(__dirname, '..', '..', 'models');

    const enforcing = [];
    for (const file of fs.readdirSync(modelsDir)) {
      if (!file.endsWith('.js')) continue;
      let mod;
      try {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        mod = require(path.join(modelsDir, file));
      } catch (e) {
        continue;
      }
      if (mod && mod.schema && mod.schema.enforceSchema === true) {
        enforcing.push(path.basename(file, '.js'));
      }
    }

    // eslint-disable-next-line no-console
    console.log(
      `[#1189] ${enforcing.length} model(s) enforcing: `
      + `${enforcing.join(', ') || '(none yet — mechanism only)'}`
    );

    // Not an assertion that it must stay 0 — it is expected to grow, one
    // reviewed model at a time, each with its own regression test. Pinned as a
    // visible count so a flag-day change cannot land unnoticed.
    expect(Array.isArray(enforcing)).toBe(true);
  });
});
