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
 *     (covered since by `adapterWriteFilterIdKeyGuard.test.js`)
 *   - `_id` at an id-sink service parameter
 *     (covered since by `serviceByIdArgumentIdKeyGuard.test.js`)
 *   - a model-created row, where `_id` is legitimately present
 *   - VALUE POSITION — `_id` written into another row's field, used as a
 *     Map/Set dedup key, or emitted in a response-body literal. See the ledger
 *     below; this is deliberately not matched, and it is the dangerous half.
 *
 * The model-created case is why this is a ledger rather than a blanket ban:
 * rows made by `ZeroDBModel.create` DO carry an `_id` (it sets one inside
 * row_data), so `_id` is correct for them. The guard therefore allows a
 * documented exception list and keeps it honest in both directions.
 *
 * So it is a tripwire for the common spelling, not a proof of absence — said
 * plainly because #1590 and #1235 are both cases of a guard believed stronger
 * than it was.
 *
 * ===========================================================================
 * #1706 — THE READ-SIDE (VALUE-POSITION) LEDGER
 * ===========================================================================
 *
 * This is the home for #1706's triage. It lived only in an issue comment, which
 * is the wrong place for it: a sweeper widening this guard reads this file, not
 * the issue history, and the measurement below is specifically what stops them
 * widening it the wrong way.
 *
 * WHY VALUE POSITION IS NOT MATCHED, AND WHY THAT IS NOT LAZINESS.
 *
 * #1706 enumerated every read-side `._id` use in services/ and controllers/ and
 * classified each by the PROVENANCE of the object and the DESTINATION of the
 * value. Result: 234 sites, 2 true defects — a 99.1% false-positive rate for a
 * bare `<expr>._id` pattern. A ratchet on that shape needs a ~232-entry
 * exception list or it goes red on correct code, which is exactly the
 * #1235/#1590 failure mode this header already warns about.
 *
 * So the settled answer is: NARROW RATCHET for each mechanically decidable
 * sub-shape, DOCUMENTED LEDGER for the rest. Two sub-shapes have since been
 * ratcheted (the two "covered since" lines above). The rest is below.
 *
 * THE SEVEN SAFE CLASSES (232 sites):
 *
 *   1. `req.*` / JWT-derived (52) — safe. `req.user` is decoded from a token,
 *      not an adapter row, so its `_id` is real.
 *   2. Payload construction (18) — safe. Building a filter/update/aggregation
 *      stage, not reading a row.
 *   3. Has a fallback (38) — safe. `row_id || _id || id`, or `rowKey(...)`.
 *   4. Model-provenance (23) — safe ONLY if that table is not ALSO
 *      adapter-written. See the warning below; this class is the trap.
 *   5. Guarded map keys (e.g. `eightythreeBService:80`,
 *      `if (s._id) map[s._id] = s`) — safe; maps all four id fields.
 *   6. Log strings (e.g. `bulkMessageService:364`) — cosmetic. Prints
 *      `undefined`; the real writes beside them correctly use `rowKey`. Worth
 *      not mistaking for a fix.
 *   7. Mongo change-stream `documentKey._id` (`syncOrchestrator:823-831`) —
 *      safe. Genuinely Mongo's shape, on the dead sync path.
 *
 * THE MODEL-PROVENANCE EXEMPTION IS A PROPERTY OF THE WRITER, NOT THE READER.
 * This is the single most load-bearing finding of the triage and the easiest to
 * get backwards. `ZeroDBModel.create` does write an `_id`
 * (`models/base/ZeroDBModel.js:407`) — but `ZeroDBModel.find` calls
 * `unwrapRows` with NO `idFields`, so `_id` survives a READ only if some writer
 * put it in row_data. Measured:
 *
 *     Model.find() over a MODEL-written row   -> { _id: 'gen-abc', …, row_id }
 *     Model.find() over an ADAPTER-written row -> { …, row_id }   (_id absent)
 *
 * So reading through the model layer does not confer an `_id`. Across the repo:
 * 52 adapter-written models, 39 model-written, and EXACTLY ONE written through
 * both — `EquityGrant` (`equityGrantController.js:188`/`:621` via the adapter,
 * `dataRoomExtractController.js:386` via the model). #1721's defect lived in
 * that table, so classifying `EquityGrant` as MODEL-provenance would have been
 * wrong. Re-check this if a second dual-written model appears; both premises
 * are asserted as tests by #1739 rather than left as prose.
 *
 * WHY VALUE POSITION IS THE DANGEROUS HALF:
 *
 *     argument form (covered)        | value position (ledgered)
 *     -------------------------------|---------------------------------------
 *     #818's falsy-id guard THROWS   | `undefined` is written into a field,
 *                                    | or becomes a Map key
 *     surfaces as an error, at once  | silently; the row is stored wrong
 *     the write never landed         | often unreconstructable afterwards
 *
 * Confirmed value-position instances since #1706 was filed, none of which this
 * guard could have flagged: #1695 (4 sites — notifications written with
 * `recipient: undefined`, and a dedup keyed on `undefined` silently dropped 2
 * of 3 recipients), #1709 (3 — every embedding keyed to `undefined`), #1714
 * (4 — id-resolution order drift, latent), #1735 (2 — an `$nin` exclusion
 * dropped, so the wire filter matched EVERYTHING rather than nothing).
 *
 * TWO MATCHER BUGS WORTH NOT REPEATING, from building the filter-position
 * ratchet. Both are about exemptions:
 *
 *   1. An exemption that skipped any site with `row_id` within 6 lines excused
 *      the very bug it existed to catch — #1721's bad filter sits one line
 *      below its own correct id resolution. Resolving the id correctly and then
 *      filtering on the wrong key IS the defect.
 *   2. It then flagged a correct fix's docblock, which quotes `{_id}` in prose
 *      to explain the bug. A guard that reds on documentation teaches people to
 *      delete the documentation.
 *
 * The general rule: AN EXEMPTION MUST BE ABOUT THE CODE CONSTRUCT, NOT ABOUT
 * NEARBY TEXT. This file's own scanner strips comments before matching for the
 * same reason.
 *
 * IF YOU ARE HERE TO WIDEN THIS GUARD: the measurement above says a broad
 * value-position matcher is the wrong tool. Find a mechanically decidable
 * sub-shape, ratchet that, and add it to the "covered since" list. Do not add
 * an exception list.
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

  /**
   * Issue #1706: the read-side ledger lives in THIS FILE's header, and these
   * tests keep it there.
   *
   * #1706's open question was where the triage should live — an issue comment,
   * a docs file, or the guard. The guard, because a sweeper widening this
   * matcher reads this file and not the issue history, and the 99.1%
   * false-positive measurement is specifically what stops them widening it the
   * wrong way. A ledger nobody encounters at the moment of decision is not a
   * ledger.
   *
   * Asserting on the header rather than trusting it to survive: a long comment
   * is exactly the kind of thing a later tidy-up deletes, and the deletion
   * would be invisible — every behavioural test here would stay green.
   */
  describe('#1706 the read-side ledger is documented here', () => {
    const wholeFile = fs.readFileSync(__filename, 'utf8');

    /**
     * Scoped to the LEDGER BLOCK, not the whole file.
     *
     * My first version of these tests read the whole file, and only 2 of 7 went
     * red when I deleted the ledger — because phrases like "VALUE POSITION" and
     * "EquityGrant" also appear in the scope note above it and in these tests'
     * own assertions. A test that matches its own expectation string passes
     * whatever the subject says, which is the #1512-family trap: a check that
     * appears to measure the code while measuring something adjacent.
     *
     * Extracting the block first makes every assertion below genuinely
     * dependent on the ledger existing.
     */
    // Anchored on the DOCBLOCK line prefix (' * '), which this file's own JS
    // string constants cannot have. My first marker was the bare title, which
    // also matched the constant holding it — so the extraction succeeded even
    // with the ledger deleted, and "the ledger block exists" passed vacuously.
    // Found by deleting the ledger and watching which tests stayed green.
    const LEDGER_START = ' * #1706 \u2014 THE READ-SIDE (VALUE-POSITION) LEDGER';
    const header = (() => {
      const i = wholeFile.indexOf(LEDGER_START);
      if (i === -1) return '';
      // End at the close of the header docblock, so the tests below cannot be
      // satisfied by this describe block's own assertion strings.
      const end = wholeFile.indexOf(" */\n\nconst fs = require('fs');", i);
      return end === -1 ? wholeFile.slice(i) : wholeFile.slice(i, end);
    })();

    it('the ledger block exists at all', () => {
      // The non-vacuity control: every assertion below reads `header`, so an
      // empty extraction would make them all fail for one reason. Stated as its
      // own test so that reason is legible.
      expect(header).not.toBe('');
      expect(header.length).toBeGreaterThan(1000);
    });

    it('records the measurement that rules out a broad value-position matcher', () => {
      // The number is the whole argument. Without it the ledger reads as an
      // opinion, and the next sweeper re-derives it or ignores it.
      expect(header).toMatch(/234 sites, 2 true defects/);
      expect(header).toMatch(/99\.1%/);
    });

    it('states that value position is the DANGEROUS half, not merely uncovered', () => {
      expect(header).toMatch(/VALUE POSITION/);
      expect(header).toMatch(/dangerous half/i);
    });

    it('enumerates the safe classes so a sweeper can classify a new site', () => {
      for (const cls of [
        /JWT-derived \(52\)/,
        /Payload construction \(18\)/,
        /Has a fallback \(38\)/,
        /Model-provenance \(23\)/,
        /Guarded map keys/,
        /Log strings/,
        /change-stream/
      ]) {
        expect(header).toMatch(cls);
      }
    });

    it('warns that model-provenance depends on the WRITER, not the reader', () => {
      // The finding most easily got backwards, and the one that would have
      // mis-classified #1721's table.
      expect(header).toMatch(/PROPERTY OF THE WRITER, NOT THE READER/);
      expect(header).toMatch(/EquityGrant/);
    });

    it('records the two exemption bugs and the rule they generalise to', () => {
      expect(header).toMatch(/AN EXEMPTION MUST BE ABOUT THE CODE CONSTRUCT/);
    });

    it('tells a widener what to do instead of adding an exception list', () => {
      expect(header).toMatch(/IF YOU ARE HERE TO WIDEN THIS GUARD/);
      expect(header).toMatch(/Do not add\s+\*?\s*an exception list/);
    });

    it('names only sibling guards that actually exist', () => {
      // The "covered since" list is a claim about this repo, so it has to stay
      // true. A renamed or deleted guard would otherwise leave the header
      // asserting coverage that is gone — the same false-comfort shape #1931
      // and #1964 were about.
      // Whole file, not the ledger block: the "covered since" claims live in
      // the scope note above it. Scoping this one to the ledger would make it
      // vacuous — zero citations found, loop body never runs, test green.
      const cited = wholeFile.match(/`([A-Za-z]+Guard)\.test\.js`/g) || [];
      expect(cited.length).toBeGreaterThan(0);
      for (const ref of cited) {
        const name = ref.replace(/`/g, '');
        expect(fs.existsSync(`${__dirname}/${name}`)).toBe(true);
      }
    });
  });
});
