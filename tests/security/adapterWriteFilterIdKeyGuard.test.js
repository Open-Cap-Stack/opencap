'use strict';

/**
 * Issue #1706 — ratchet: no adapter WRITE may filter on a literal `_id` key
 * unless the same function also writes by `row_id`.
 *
 * This is the complement to #1661's `adapterIdKeyGuard`, which covers `_id`
 * passed as an ARGUMENT to a by-id writer. Its own scope note lists what it
 * misses, and names this gap explicitly:
 *
 *     - `_id` reaching the adapter inside a filter object
 *
 * That line is not a hypothetical. It is #1721.
 *
 * ## WHY THE FILTER FORM IS A SEPARATE DEFECT, NOT THE SAME ONE
 *
 * `findByIdAndUpdate(model, id, …)` resolves `id` through `_resolveById`'s
 * `_id` -> `row_id` -> business-id chain (databaseAdapter.js:324-350), and
 * refuses a falsy one outright (#818). A wrong id there is LOUD.
 *
 * `databaseAdapter.update(model, filter, …)` does neither. It hands the filter
 * to `zerodbService.updateRows` verbatim (:380-394 -> `_updateInZeroDB`), so
 * the key is whatever the caller wrote. And the id-clause rewriter that WOULD
 * have rescued it — `_extractIdClause`, #978 — has exactly one call site:
 *
 *     $ grep -n '_extractIdClause(' services/databaseAdapter.js
 *     914:  _extractIdClause(query) {
 *     1024:    const rawIdClause = this._extractIdClause(query);   <- _findInZeroDB
 *
 * `_findInZeroDB` is the READ path. So reads resolve `{_id: …}` and writes do
 * not. A `{_id: <row_id>}` write filter matches zero rows, `modified_count: 0`,
 * and nothing throws.
 *
 * ## WHAT THAT COSTS, MEASURED
 *
 * #1721: `send83bReminders` sends the 83(b) deadline email, then records the
 * send with `update('EquityGrant', { _id: grantId }, { remindersSent })` where
 * `grantId` came from `grant._id || grant.row_id`. For an adapter-written grant
 * that value is a `row_id`, sent under the key `_id`. The write matches
 * nothing, so `remindersSent` stays `[]`, so the dedup guard that reads it back
 * never fires — and the same reminder re-sends on every run, forever, to real
 * stakeholders, about a hard IRS deadline. `sentCount` reports success each
 * time.
 *
 * ## WHY THIS IS A RATCHET AND THE BROADER SWEEP IS NOT
 *
 * #1706 asks whether the read-side `._id` category should get a guard or a
 * documented ledger. Measured, on the triage this ratchet came out of:
 *
 *     234  read-side `<expr>._id` sites in services/ + controllers/
 *     108  auto-exempt (req/JWT-derived, payload construction, has a fallback)
 *     126  needed manual provenance triage
 *       2  genuine defects (#1721, and #1709 which is latent/unwired)
 *
 * A naive `<expr>._id` matcher is therefore **99.1% false positive**. Shipping
 * that as a guard is the #1235/#1590 failure mode the existing ratchet's own
 * header warns about — a wall of exceptions, or red on correct code.
 *
 * So the answer to #1706 step 4 is BOTH, split by shape: a documented ledger
 * for the broad read-side category (see the issue), and this narrow ratchet for
 * the one sub-shape that is mechanically decidable. Repo-wide it has **2
 * matches, 1 exempt, 1 flagged** — no exception list at all.
 *
 * ## THE EXEMPTION IS ABOUT THE FILTER, NOT THE NEIGHBOURHOOD
 *
 * Recorded because my first version got this wrong and it is the instructive
 * part. I exempted any site with `row_id` mentioned within 6 lines. That is a
 * reasonable-sounding heuristic which **silently excused #1721** — because
 * `grant.row_id` appears one line below the bad filter, in the id RESOLUTION:
 *
 *     const grantId = grant._id || grant.row_id || grant.id;   // row_id here
 *     await databaseAdapter.update('EquityGrant', { _id: grantId }, …);
 *
 * Resolving the id correctly and then filtering on the wrong key is precisely
 * the bug. A guard whose exemption fires on the bug it exists to catch is worse
 * than no guard, so the exemption now requires the enclosing function to issue
 * an actual `{ row_id: … }` WRITE — i.e. to demonstrably handle both row
 * shapes, the way `mark83bFiled` does.
 *
 * ## SCOPE, STATED HONESTLY
 *
 * Flags a literal `{ _id: … }` filter passed to `update`/`updateMany`/
 * `delete`/`deleteMany` on `databaseAdapter`. It does NOT catch:
 *   - a filter built in a variable (`const f = { _id: x }; …update(m, f, …)`)
 *   - a computed key (`{ [k]: v }`)
 *   - the READ methods, which `_extractIdClause` does resolve — deliberately
 *     out of scope rather than overlooked
 *   - a model-created row, where `_id` is legitimately present and the filter
 *     is correct
 *
 * A tripwire for the decidable spelling, not a proof of absence.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

/**
 * Adapter methods whose filter reaches the wire with NO id resolution.
 *
 * Deliberately excludes the read methods. `_findInZeroDB` runs every read
 * filter through `_extractIdClause`, which rewrites an `_id` clause (bare or
 * `$in`) into a client-side match — so `{_id: <row_id>}` on a READ is handled
 * and flagging it would be a false positive. Verified by call-site count, not
 * assumed: `_extractIdClause` is called once, from `_findInZeroDB`.
 */
const NON_RESOLVING_WRITES = ['update', 'updateMany', 'delete', 'deleteMany'];

/**
 * Sites deliberately filtering a MODEL-created row by `_id` (which such rows do
 * carry — `ZeroDBModel.create` writes one into row_data, verified at
 * models/base/ZeroDBModel.js:407). Each entry must name the file and why.
 * An empty ledger is the goal; a growing one is a regression.
 */
const KNOWN_MODEL_CREATED = {
  // none at present.
};

const scanFiles = () => execSync(
  "grep -rl 'databaseAdapter' controllers/ services/ routes/ models/ 2>/dev/null || true",
  { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
).toString().trim().split('\n').filter(Boolean);

/**
 * Pure matcher, so the anti-vacuity cases below can actually CALL it on a
 * sample rather than assert against a string literal. That distinction is
 * #1635, where two tests named themselves anti-vacuity checks and never
 * invoked the detector they certified.
 */
const findWriteFilterIdKeysInSource = (src, rel = '<sample>') => {
  const lines = src.split('\n');
  const hits = [];

  // Comment lines are not code. Skipping them is a STRENGTHENING, not an
  // exemption: without it this guard flagged #1698's own `rowFilter` docblock,
  // which explains the defect by quoting `databaseAdapter.update(model, query)`
  // and `{_id}` in prose. A guard that goes red on a correct fix's
  // documentation teaches people to delete the documentation.
  const isComment = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);

  for (let i = 0; i < lines.length; i += 1) {
    if (isComment(lines[i])) continue;
    const call = lines[i].match(/databaseAdapter\.(\w+)\s*\(/);
    if (!call || !NON_RESOLVING_WRITES.includes(call[1])) continue;

    // The filter is often on the next line or two — read the whole call, but
    // only its CODE lines, for the same reason as above.
    const callText = lines.slice(i, i + 5).filter((l) => !isComment(l)).join(' ');
    if (!/\{\s*_id\s*:/.test(callText)) continue;

    // Exemption: the enclosing function also issues a real `{ row_id: … }`
    // WRITE, i.e. it demonstrably handles both row shapes. See the header for
    // why this must be about the filter and not about nearby text.
    let start = i;
    for (let j = i; j >= 0 && j > i - 120; j -= 1) {
      if (/^\s*(async\s+)?function\s|^\s*(async\s+)?[\w.]+\s*\([^)]*\)\s*\{/.test(lines[j])) {
        start = j;
        break;
      }
    }
    let end = lines.length;
    for (let j = i; j < lines.length && j < i + 120; j += 1) {
      if (/^\}/.test(lines[j])) { end = j; break; }
    }
    const enclosing = lines.slice(start, end).join(' ');
    const handlesBothShapes = new RegExp(
      `databaseAdapter\\.(${NON_RESOLVING_WRITES.join('|')})\\s*\\([^;]*\\{\\s*row_id\\s*:`
    ).test(enclosing);
    if (handlesBothShapes) continue;

    hits.push(
      `${rel}:${i + 1} — databaseAdapter.${call[1]}(…, { _id: … }) — `
      + 'this filter reaches the wire unresolved; an adapter-created row has no '
      + '_id. Filter by row_id, or route through findByIdAndUpdate.'
    );
  }

  return hits;
};

const findWriteFilterIdKeys = () => scanFiles().flatMap((rel) => (
  KNOWN_MODEL_CREATED[rel]
    ? []
    : findWriteFilterIdKeysInSource(fs.readFileSync(rel, 'utf8'), rel)
));

describe('#1706 no adapter WRITE filters on a bare _id key', () => {
  it('finds files to inspect, so the sweep still works', () => {
    // Anti-vacuity on the sweep itself. If the paths or the grep stop matching,
    // the assertion below passes while measuring nothing — the #1355 shape, and
    // how #1590's scanner reported a drift that did not exist.
    expect(scanFiles().length).toBeGreaterThan(10);
  });

  it('no write filter uses a bare _id key', () => {
    expect(findWriteFilterIdKeys().join('\n')).toBe('');
    // If this failed for you: `databaseAdapter.update`/`delete` pass the filter
    // STRAIGHT to ZeroDB. Unlike the read path, there is no `_extractIdClause`
    // rewrite and unlike `findByIdAndUpdate` there is no `_resolveById` chain.
    // A row created through `databaseAdapter.create` has no `_id` column, so
    // this filter matches nothing and the write silently no-ops.
    //
    // Fix it by filtering on the key the id actually came from:
    //     const filter = row.row_id ? { row_id: row.row_id } : { _id: row._id };
    // or route through `findByIdAndUpdate(model, rowKey(row), …)`, which has
    // both the resolution ladder and #818's falsy-id guard.
    //
    // If the row genuinely came from a MODEL (ZeroDBModel.create does write an
    // _id), add the file to KNOWN_MODEL_CREATED with a reason — do NOT widen
    // the matcher, and do NOT add a `row_id` mention nearby just to silence it.
  });

  it('the exception ledger has no stale entries', () => {
    // Honest in the other direction, the way adapterIdKeyGuard and
    // tableNameDriftGuard are: an excuse for a file that no longer offends is
    // fiction, and it hides the next real offender in that file.
    const stale = Object.keys(KNOWN_MODEL_CREATED).filter((rel) => {
      if (!fs.existsSync(rel)) return true;
      return findWriteFilterIdKeysInSource(fs.readFileSync(rel, 'utf8'), rel).length === 0;
    });

    expect(stale).toEqual([]);
  });

  describe('the matcher actually matches', () => {
    it('flags the unsafe spelling', () => {
      const found = findWriteFilterIdKeysInSource(
        "async function f() {\n"
        + "  await databaseAdapter.update('EquityGrant', { _id: grantId }, { x: 1 });\n"
        + '}'
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain('databaseAdapter.update(…, { _id: … })');
    });

    it('flags delete and the Many variants too, not only update', () => {
      const one = (src) => findWriteFilterIdKeysInSource(`async function f() {\n${src}\n}`);

      expect(one("  await databaseAdapter.delete('X', { _id: id });")).toHaveLength(1);
      expect(one("  await databaseAdapter.updateMany('X', { _id: id }, { a: 1 });")).toHaveLength(1);
      expect(one("  await databaseAdapter.deleteMany('X', { _id: id });")).toHaveLength(1);
    });

    it('flags a filter split across lines, which is the common formatting', () => {
      const found = findWriteFilterIdKeysInSource(
        "async function f() {\n"
        + "  await databaseAdapter.update(\n"
        + "    'EquityGrant',\n"
        + '    { _id: grantId },\n'
        + '    { remindersSent: updated }\n'
        + '  );\n'
        + '}'
      );

      expect(found).toHaveLength(1);
    });

    it('does NOT flag the row_id spelling', () => {
      // The opposite vacuity: a matcher that flagged everything would satisfy
      // the cases above while being useless.
      expect(findWriteFilterIdKeysInSource(
        "async function f() {\n"
        + "  await databaseAdapter.update('EquityGrant', { row_id: grantId }, { x: 1 });\n"
        + '}'
      )).toEqual([]);
    });

    it('does NOT flag the READ methods, which _extractIdClause resolves', () => {
      const reads = "async function f() {\n"
        + "  await databaseAdapter.findOne('X', { _id: id });\n"
        + "  await databaseAdapter.find('X', { _id: { $in: ids } });\n"
        + '}';

      expect(findWriteFilterIdKeysInSource(reads)).toEqual([]);
    });

    it('does NOT flag an unrelated _id mention', () => {
      expect(findWriteFilterIdKeysInSource('console.log(`grant ${g._id}`);')).toEqual([]);
      expect(findWriteFilterIdKeysInSource('const filter = { _id: someId };')).toEqual([]);
    });

    it('does NOT flag a docblock that merely DESCRIBES the defect', () => {
      // A real false positive this guard had: #1698's `rowFilter` docblock
      // explains the bug by quoting the call and the filter in prose, and the
      // first version of this matcher went red on it. A guard that fails on a
      // correct fix's own documentation teaches people to delete the
      // documentation, so this is pinned rather than left to chance.
      const docblock = '/**\n'
        + ' * `databaseAdapter.update(model, query, …)` is not `findByIdAndUpdate`.\n'
        + ' * A filter built as { _id: <value that came from row_id> } selects NOTHING.\n'
        + ' */\n'
        + 'function rowFilter(row) { return null; }';

      expect(findWriteFilterIdKeysInSource(docblock)).toEqual([]);
    });

    it('still flags real code sitting directly below such a docblock', () => {
      // The other half: skipping comments must not become a way to hide a real
      // call by putting a comment above it.
      const src = '/**\n'
        + ' * explains databaseAdapter.update(model, { _id: x }) in prose\n'
        + ' */\n'
        + 'async function f() {\n'
        + "  await databaseAdapter.update('X', { _id: id }, { a: 1 });\n"
        + '}';

      expect(findWriteFilterIdKeysInSource(src)).toHaveLength(1);
    });

    it('exempts a function that also writes by row_id', () => {
      // mark83bFiled's real shape: tries _id, falls back to a row_id write.
      const bothShapes = "async function markFiled(grantId) {\n"
        + "  const g = await databaseAdapter.findOne('EquityGrant', { _id: grantId });\n"
        + '  if (!g) {\n'
        + "    return databaseAdapter.update('EquityGrant', { row_id: grantId }, { filed: true });\n"
        + '  }\n'
        + "  return databaseAdapter.update('EquityGrant', { _id: grantId }, { filed: true });\n"
        + '}';

      expect(findWriteFilterIdKeysInSource(bothShapes)).toEqual([]);
    });

    it('does NOT let a nearby row_id READ excuse an unhandled write', () => {
      // The bug my first exemption had, pinned so it cannot come back: a
      // `row_id` mention in the id RESOLUTION is not evidence that the write
      // handles both shapes. This is #1721's exact shape.
      const resolveThenWrongKey = "async function send() {\n"
        + '  const grantId = grant._id || grant.row_id || grant.id;\n'
        + "  await databaseAdapter.update('EquityGrant', { _id: grantId }, { sent: true });\n"
        + '}';

      expect(findWriteFilterIdKeysInSource(resolveThenWrongKey)).toHaveLength(1);
    });

    it('reports the file and line it was given', () => {
      const src = ['// 1', 'async function f() {', "  databaseAdapter.delete('X', { _id: id });", '}'].join('\n');

      expect(findWriteFilterIdKeysInSource(src, 'services/sample.js')[0])
        .toContain('services/sample.js:3');
    });
  });

  describe('the premise this guard rests on', () => {
    it('_extractIdClause is called only from the READ path', () => {
      // The whole read/write split above depends on this. Asserted rather than
      // described, so that wiring it into the write path (which would be a fine
      // fix for #1721, and would make this guard's read exemption wrong in the
      // other direction) fails here loudly instead of leaving a stale comment.
      const adapter = fs.readFileSync(
        path.join(process.cwd(), 'services/databaseAdapter.js'),
        'utf8'
      );
      const callSites = adapter.split('\n').filter((l) => /this\._extractIdClause\s*\(/.test(l));

      expect(callSites).toHaveLength(1);
    });

    it('ZeroDBModel.create writes an _id, which is why the ledger exists', () => {
      // The KNOWN_MODEL_CREATED exemption is only legitimate if model-created
      // rows really do carry an `_id`. Checked rather than assumed — if this
      // stopped being true, the ledger would become a way to excuse real bugs.
      const model = fs.readFileSync(
        path.join(process.cwd(), 'models/base/ZeroDBModel.js'),
        'utf8'
      );

      expect(model).toMatch(/_id:\s*this\._generateId\(\)/);
    });
  });
});
