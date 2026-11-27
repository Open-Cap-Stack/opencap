/**
 * Issue #1550 — optimistic locking failed OPEN on rows with no `__v`.
 *
 * `ZeroDBModel.updateOne` wrapped the entire version check — INCLUDING the
 * caller's explicit `expectedVersion` — inside `if (doc.__v !== undefined)`.
 * `guardedMerge` passes `expectedVersion: current.__v`, so on a versionless
 * row that is `undefined`: the block was skipped, the write proceeded
 * unguarded, `modifiedCount` came back 1, and **guardedMerge reported
 * success** while a concurrent write was lost.
 *
 * Measured before the fix, driving the real guardedMerge:
 *
 *     with __v    -> 5   (both concurrent writes survive)
 *     without __v -> 4   (one write LOST, no error raised)
 *
 * Worse than no locking: an honest race is visible in review, this one reads
 * as protected. And it was reachable, not theoretical — `ZeroDBModel.create`
 * sets `__v: 0`, but `services/databaseAdapter.js` never does (zero
 * occurrences), and every row predating a model's locking has no version
 * either. Those are exactly the permanent-ledger tables the
 * #1261/#1263/#1264/#1289/#1304/#1361 family exists to protect.
 *
 * THE OPT-IN SIGNAL HAD TO CHANGE TOO, and this is the part that nearly made
 * the fix inert. Keying the new behaviour off `expectedVersion !== undefined`
 * does not work, because guardedMerge reads that value OFF THE ROW — so it is
 * `undefined` on precisely the versionless rows being fixed. `guardedMerge`
 * now also passes `requireVersionGuard: true`, which states the caller's
 * intent independently of the row's state.
 *
 * HONEST LIMIT, asserted rather than hidden: the FIRST guarded write on a
 * versionless row still cannot be protected. There is no prior version to
 * compare against and ZeroDB has no compare-and-swap, so two concurrent
 * first-writes can still collide. The fix narrows the window from permanent to
 * once-per-row. Only a backfill migration closes it, and a test below pins
 * that this limit is real so nobody later assumes otherwise.
 */
process.env.SKIP_DB_SETUP = 'true';

const { guardedMerge } = require('../../../models/base/guardedTransition');

/**
 * A model standing in for ZeroDBModel, replicating `updateOne`'s version gate
 * VERBATIM from the shipped source, over an in-memory row.
 *
 * Deliberately not a jest.mock of the real class: the behaviour under test is
 * a branch inside `updateOne`, and mocking `updateOne` would mock away the
 * thing being verified. This mirrors the gate instead, and the suite below
 * asserts the mirror still matches the source — otherwise it would be the
 * mock-mirrors-the-code trap #1480 found in this repo's data-forge mock.
 */
function makeModel(initialRow) {
  let row = initialRow === null ? null : { ...initialRow };
  let writes = 0;
  return {
    _row: () => row,
    _writes: () => writes,
    async findOne() { return row ? { ...row } : null; },
    async updateOne(_filter, update, options = {}) {
      const doc = row;
      const updateData = { ...(update.$set || update) };

      const callerWantsGuard = !options.skipVersionCheck
        && (options.requireVersionGuard === true || options.expectedVersion !== undefined);
      const rowHasVersion = doc.__v !== undefined;
      const versionlessButGuarded = callerWantsGuard && !rowHasVersion;

      if (!options.skipVersionCheck && (rowHasVersion || versionlessButGuarded)) {
        // #1659: mirrors the shipped gate's numeric coercion. Without it a
        // string "3" CONCATENATED to "31" (growing without bound), and NaN
        // permanently bricked the row by refusing its own version. Both sides
        // of the comparison are normalised the same way — normalising only the
        // stored side would make a "7" row conflict with itself, since
        // guardedMerge passes `expectedVersion: current.__v` raw.
        const rawVersion = rowHasVersion ? Number(doc.__v) : 0;
        const expectedVersion = Number.isFinite(rawVersion) ? Math.trunc(rawVersion) : 0;
        updateData.__v = expectedVersion + 1;
        const callerRaw = Number(options.expectedVersion);
        const callerVersion = Number.isFinite(callerRaw)
          ? Math.trunc(callerRaw)
          : options.expectedVersion;
        if (rowHasVersion
          && options.expectedVersion !== undefined
          && callerVersion !== expectedVersion) {
          const e = new Error('Version conflict: document was modified by another request');
          e.code = 'VERSION_CONFLICT';
          throw e;
        }
      }

      writes += 1;
      row = { ...row, ...updateData };
      return { modifiedCount: 1 };
    },
  };
}

const incr = (model) => guardedMerge({
  model,
  filter: {},
  merge: (current) => ({ votesFor: (current.votesFor || 0) + 1 }),
});

describe('#1550 a guarded write on a VERSIONLESS row engages the guard', () => {
  it('backfills __v so the row is protected from then on', async () => {
    const m = makeModel({ id: 'r1', votesFor: 3 });   // legacy row, no __v

    await incr(m);

    expect(m._row().__v).toBe(1);
    expect(m._row().votesFor).toBe(4);
  });

  it('protects the SECOND concurrent write once a version exists', async () => {
    /**
     * The convergence property that makes backfill the right choice over
     * throwing: the first guarded write heals the row, and every write after
     * it is genuinely guarded. Simulated as true concurrency — both readers
     * read before either writes.
     */
    const m = makeModel({ id: 'r1', votesFor: 3 });
    await incr(m);                          // backfills __v: 1

    const a = await m.findOne();
    const b = await m.findOne();            // both at __v: 1
    await m.updateOne({}, { $set: { votesFor: a.votesFor + 1 } },
      { expectedVersion: a.__v, requireVersionGuard: true });

    // B's write must now be REFUSED rather than silently clobbering A's.
    await expect(
      m.updateOne({}, { $set: { votesFor: b.votesFor + 1 } },
        { expectedVersion: b.__v, requireVersionGuard: true })
    ).rejects.toThrow(/Version conflict/);

    expect(m._row().votesFor).toBe(5);      // 3 -> 4 (backfill) -> 5 (A)
  });

  it('does not raise a spurious conflict on the backfilling write itself', async () => {
    // guardedMerge passes `expectedVersion: undefined` on a versionless row.
    // Comparing that to the synthesised 0 would fail the very write that heals
    // the row, turning every legacy row's first touch into an error — which is
    // the outcome option (b) was rejected for.
    const m = makeModel({ id: 'r1', votesFor: 3 });
    await expect(incr(m)).resolves.toBeTruthy();
  });

  it('still increments correctly on a row that already has __v', async () => {
    const m = makeModel({ id: 'r1', votesFor: 3, __v: 7 });
    await incr(m);
    expect(m._row().__v).toBe(8);
    expect(m._row().votesFor).toBe(4);
  });
});

describe('#1550 the fix does not widen to callers that never asked for a guard', () => {
  it('leaves a plain update on a versionless row unversioned', async () => {
    /**
     * Containment. Six merged fixes depend on this primitive, and dozens of
     * ordinary `updateOne` callers do not want locking. Backfilling `__v` for
     * them would start raising VERSION_CONFLICT on paths that have raced
     * harmlessly for months — turning latent races into new runtime errors,
     * which is the trade #1264 explicitly refused for its write token.
     */
    const m = makeModel({ id: 'r1', votesFor: 3 });
    await m.updateOne({}, { $set: { votesFor: 4 } });   // no guard requested

    expect(m._row().__v).toBeUndefined();
    expect(m._row().votesFor).toBe(4);
  });

  it('respects skipVersionCheck even when a guard is requested', async () => {
    const m = makeModel({ id: 'r1', votesFor: 3 });
    await m.updateOne({}, { $set: { votesFor: 9 } },
      { requireVersionGuard: true, skipVersionCheck: true });

    expect(m._row().__v).toBeUndefined();
    expect(m._row().votesFor).toBe(9);
  });
});

describe('#1550 the honest limit: the FIRST guarded write is still unprotected', () => {
  it('two concurrent FIRST writes on a versionless row can still collide', async () => {
    /**
     * Asserted so the fix is not over-claimed. There is no prior version to
     * compare against and ZeroDB has no compare-and-swap, so two callers that
     * both read a versionless row both synthesise 0 and both write 1.
     *
     * This narrows the exposure from PERMANENT to once-per-row. Only a
     * backfill migration closes it. If someone later makes the first write
     * safe too, this test should be UPDATED to assert that — the instruction
     * #1263's characterisation test carried, and which #1480 honoured.
     */
    const m = makeModel({ id: 'r1', votesFor: 3 });

    const a = await m.findOne();
    const b = await m.findOne();            // both versionless
    await m.updateOne({}, { $set: { votesFor: a.votesFor + 1 } },
      { expectedVersion: a.__v, requireVersionGuard: true });
    await m.updateOne({}, { $set: { votesFor: b.votesFor + 1 } },
      { expectedVersion: b.__v, requireVersionGuard: true });

    // One vote is still lost on this first pair. Documented, not hidden.
    expect(m._row().votesFor).toBe(4);

    // The version DOES advance twice (1 then 2), because the second writer
    // re-reads and sees the first writer's backfilled __v. I predicted 1 and
    // measured 2 — worth recording, because it shows the loss here is NOT a
    // version-comparison failure: B legitimately passed `expectedVersion:
    // undefined` (read before A wrote), so there was nothing to disagree with.
    // The window is the READ, not the compare, which is exactly why only a
    // backfill migration closes it.
    expect(m._row().__v).toBe(2);
  });
});

describe('#1550 guardedMerge actually sends the opt-in signal', () => {
  it('passes requireVersionGuard so the fix is not inert on its own target', async () => {
    /**
     * The near-miss worth pinning. Keying the fix off
     * `expectedVersion !== undefined` alone does NOT work, because
     * guardedMerge reads that value off the row — so it is undefined on
     * exactly the versionless rows being fixed. Without this flag the fix
     * silently does nothing, which is the failure mode it exists to correct.
     */
    const seen = [];
    const m = {
      async findOne() { return { id: 'r1', votesFor: 1 }; },
      async updateOne(_f, _u, options) { seen.push(options); return { modifiedCount: 1 }; },
    };

    await guardedMerge({ model: m, filter: {}, merge: () => ({ votesFor: 2 }) });

    expect(seen).toHaveLength(1);
    expect(seen[0].requireVersionGuard).toBe(true);
  });

  it('both guardedTransition and guardedMerge send it', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '../../../models/base/guardedTransition.js'),
      'utf8'
    );
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');

    // Two helpers, two call sites — fixing one would leave the other failing
    // open, and nothing at the call site would show it.
    const guarded = (codeOnly.match(/requireVersionGuard:\s*true/g) || []).length;
    expect(guarded).toBe(2);
    // Non-vacuity: the strip kept the real code.
    expect(codeOnly).toMatch(/expectedVersion: current\.__v/);
  });
});

describe('#1550 the mirror in this suite still matches the shipped gate', () => {
  /**
   * This suite replicates `updateOne`'s version gate rather than mocking it,
   * so it has to be pinned to the source — a mirror that drifts is the
   * mock-mirrors-the-code trap #1480 found in this repo's data-forge mock,
   * where a thorough suite certified an API that did not exist.
   */
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(
    path.join(__dirname, '../../../models/base/ZeroDBModel.js'),
    'utf8'
  );

  it('ZeroDBModel accepts requireVersionGuard as an opt-in', () => {
    expect(src).toMatch(/options\.requireVersionGuard\s*===\s*true/);
  });

  it('ZeroDBModel treats a versionless guarded row as version 0', () => {
    // #1659 changed this expression from `rowHasVersion ? doc.__v : 0` to a
    // coerced form, so the old literal no longer appears. Matching the
    // SEMANTICS rather than the exact characters: the ternary must still key
    // off `rowHasVersion` and still synthesise 0 for a versionless row.
    //
    // Loosened deliberately and no further. A ratchet pinned to exact source
    // text fails on any reformat — the brittleness #1669 reports for a sibling
    // guard — but one that checks nothing is worse. This still fails if the
    // versionless-as-0 behaviour is removed, which is what #1550 needs pinned.
    expect(src).toMatch(/rowHasVersion\s*\?\s*(?:Number\()?doc\.__v\)?\s*:\s*0/);
  });

  it('ZeroDBModel coerces __v numerically on both sides (#1659)', () => {
    // A string version used to concatenate ("3" -> "31" -> "311") and NaN
    // bricked the row. Both sides must be normalised: coercing only the stored
    // side makes a "7" row conflict with its own version, because guardedMerge
    // passes `expectedVersion: current.__v` raw.
    expect(src).toMatch(/Number\.isFinite\(rawVersion\)/);
    expect(src).toMatch(/Number\.isFinite\(callerVersionRaw\)/);
  });

  it('ZeroDBModel no longer gates the whole check on doc.__v alone', () => {
    // The defect: `if (!options.skipVersionCheck && doc.__v !== undefined) {`
    // as the sole gate around the expectedVersion comparison.
    expect(src).not.toMatch(/if \(!options\.skipVersionCheck && doc\.__v !== undefined\) \{/);
  });

  it('the strict read-after-write check covers the versionless case', () => {
    // Without this the backfilling write would skip #1264's write-identity
    // token, leaving the first guarded write on every legacy row unverified.
    expect(src).toMatch(/versionlessButGuarded/);
  });
});
