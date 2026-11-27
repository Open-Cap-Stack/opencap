'use strict';

/**
 * Issue #1661 — ratchet: no caller may address an ADAPTER-CREATED row by `._id`.
 *
 * WHY A RATCHET AND NOT JUST THE FIXES
 *
 * This bug class has now been fixed FOUR times, one subsystem at a time:
 *
 *   #818   ShareClass   — a real data-loss incident; a null id reached a ZeroDB
 *                         filter and matched every row in the table. It is why
 *                         databaseAdapter's `!id` guard exists at all.
 *   #1618  Investor     — "was `investor._id`, which is ALWAYS undefined on a
 *                         ZeroDB row"
 *   #1629  billing      — introduced a local `billingRowKey` and reasoned that
 *                         "one resolver used once out of twelve is precisely the
 *                         #984/#1148 drift this codebase keeps paying for"
 *   #1661  documentVersion / integrationMarketplace — this one
 *
 * Four independent discoveries of one root cause is a detection problem, not a
 * coding problem. Without a ratchet there is a fifth.
 *
 * WHY IT IS INVISIBLE WITHOUT ONE
 *
 * `zerodbService` has two insert branches that disagree about `_id`:
 *
 *   LOCAL FALLBACK (zerodbService.js:520-523) — tests and dev
 *     row_data: { ...row, _id: row._id || rowId }        // INVENTS an _id
 *   REMOTE (:531-535, insertRow :1915-1918) — production
 *     client.post(`.../rows`, { row_data: row });        // verbatim, no _id
 *
 * and `initialize()` gates the fallback behind `NODE_ENV !== 'production'`
 * (`:382-384`). So **every `doc._id` caller passes in CI and throws on the real
 * API.** A behavioural test cannot catch the next instance unless its author
 * already knows to force the remote branch — so the guard is static.
 *
 * SCOPE, STATED HONESTLY
 *
 * This flags `findByIdAndUpdate`/`findByIdAndDelete`/`findById` called with a
 * `<something>._id` expression. It does NOT catch:
 *   - an id passed through a variable (`const id = doc._id; …(id)`)
 *   - a destructured `const { _id } = doc`
 *   - `_id` reaching the adapter inside a filter object
 *   - a model-created row, where `_id` is legitimately present
 *
 * The last is why this is a ledger rather than a blanket ban: rows made by
 * `ZeroDBModel.create` DO carry an `_id` (it sets one inside row_data), so
 * `_id` is correct for them. The guard therefore allows a documented exception
 * list and keeps it honest in both directions.
 *
 * So it is a tripwire for the common spelling, not a proof of absence — said
 * plainly because #1590 and #1235 are both cases of a guard believed stronger
 * than it was.
 */

const fs = require('fs');
const { execSync } = require('child_process');

/**
 * Call sites deliberately addressing a MODEL-created row (which does carry an
 * `_id`) rather than an adapter-created one. Each entry must name the file and
 * why. An empty list is the goal; a growing list is a regression.
 */
const KNOWN_MODEL_CREATED = {
  // none at present — every offender found for #1661 was adapter-created.
};

const BY_ID_WRITERS = ['findByIdAndUpdate', 'findByIdAndDelete', 'findById'];

const scanFiles = () => execSync(
  "grep -rl 'databaseAdapter' controllers/ services/ routes/ models/ 2>/dev/null || true",
  { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
).toString().trim().split('\n').filter(Boolean);

/** Pure matcher, so the anti-vacuity cases below can exercise it on a sample. */
const findIdKeyCallsInSource = (src, rel = '<sample>') => {
  const hits = [];
  for (const writer of BY_ID_WRITERS) {
    // databaseAdapter.<writer>('Model', <expr>._id
    const re = new RegExp(
      `databaseAdapter\\.${writer}\\s*\\(\\s*['"\`]([A-Za-z0-9_]+)['"\`]\\s*,\\s*([A-Za-z0-9_$.\\[\\]]*?)\\._id\\b`,
      'g'
    );
    let m;
    while ((m = re.exec(src)) !== null) {
      const line = src.slice(0, m.index).split('\n').length;
      hits.push(`${rel}:${line} — ${writer}('${m[1]}', ${m[2]}._id …) — use rowKey(${m[2]})`);
    }
  }
  return hits;
};

const findIdKeyCalls = () => scanFiles().flatMap((rel) => {
  const hits = findIdKeyCallsInSource(fs.readFileSync(rel, 'utf8'), rel);
  return hits.filter((h) => !KNOWN_MODEL_CREATED[rel]);
});

describe('#1661 no adapter call addresses a row by ._id', () => {
  it('finds files to inspect, so the grep still works', () => {
    // Anti-vacuity on the sweep itself. If the pattern or paths stop matching,
    // the assertion below passes while measuring nothing — the #1355 shape, and
    // exactly how #1590's scanner came to report a drift that did not exist.
    expect(scanFiles().length).toBeGreaterThan(10);
  });

  it('no by-id writer is called with a <doc>._id argument', () => {
    expect(findIdKeyCalls().join('\n')).toBe('');
    // If this failed for you: the row you are addressing was almost certainly
    // created through databaseAdapter.create, which does NOT write an `_id` in
    // production — only the local fallback invents one, which is why your test
    // passes. Use `rowKey(doc)` from utils/rowKey.js. If the row genuinely came
    // from a MODEL (ZeroDBModel.create sets an _id), add the file to
    // KNOWN_MODEL_CREATED above with a reason — do NOT widen the matcher.
  });

  it('the exception ledger has no stale entries', () => {
    // Keeps it honest in the other direction, the way tableNameDriftGuard does:
    // an excuse for a file that no longer offends is fiction.
    const stale = Object.keys(KNOWN_MODEL_CREATED).filter((rel) => {
      if (!fs.existsSync(rel)) return true;
      return findIdKeyCallsInSource(fs.readFileSync(rel, 'utf8'), rel).length === 0;
    });

    expect(stale).toEqual([]);
  });

  // Anti-vacuity on the MATCHER, calling it rather than asserting indexOf on a
  // string literal. That distinction is #1635 — two tests in
  // resolveThenSpreadGuard named themselves anti-vacuity checks and never
  // called the detector they certified.
  describe('the matcher actually matches', () => {
    it('flags the unsafe spelling', () => {
      const found = findIdKeyCallsInSource(
        "await databaseAdapter.findByIdAndUpdate('DocumentVersion', latestVersion._id, { x: 1 });"
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain("findByIdAndUpdate('DocumentVersion', latestVersion._id");
      expect(found[0]).toContain('use rowKey(latestVersion)');
    });

    it('flags delete and findById too, not only update', () => {
      expect(findIdKeyCallsInSource(
        "await databaseAdapter.findByIdAndDelete('InstalledIntegration', installation._id);"
      )).toHaveLength(1);
      expect(findIdKeyCallsInSource(
        "await databaseAdapter.findById('Invoice', inv._id);"
      )).toHaveLength(1);
    });

    it('does NOT flag the fixed spelling', () => {
      // The opposite vacuity: a matcher flagging everything would satisfy the
      // cases above while being useless.
      expect(findIdKeyCallsInSource(
        "await databaseAdapter.findByIdAndUpdate('DocumentVersion', rowKey(latestVersion), { x: 1 });"
      )).toEqual([]);
    });

    it('does NOT flag an unrelated _id mention', () => {
      expect(findIdKeyCallsInSource("console.log(`invoice ${invoice._id}`);")).toEqual([]);
      expect(findIdKeyCallsInSource("const filter = { _id: someId };")).toEqual([]);
    });

    it('reports the file and line it was given', () => {
      const src = ['// 1', '// 2', "databaseAdapter.findByIdAndDelete('X', doc._id);"].join('\n');

      expect(findIdKeyCallsInSource(src, 'services/sample.js')[0]).toContain('services/sample.js:3');
    });
  });
});
