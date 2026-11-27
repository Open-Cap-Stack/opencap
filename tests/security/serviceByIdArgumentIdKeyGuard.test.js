'use strict';

/**
 * Issue #1706 — ratchet: no caller may hand `<row>._id` to a SERVICE METHOD
 * whose own body addresses a row by that parameter.
 *
 * WHAT GAP THIS FILLS, AND WHY IT NEEDS A THIRD GUARD
 *
 * ZeroDB rows carry only `row_id`; `databaseAdapter.create` unwraps as
 * `{ ...row_data, row_id }` and never writes an `_id` (databaseAdapter.js:204).
 * So `<adapter row>._id` is `undefined` in production. #1706's triage split the
 * resulting bug family by the SHAPE of the `_id` use, and two guards exist:
 *
 *   adapterIdKeyGuard (#1661)            databaseAdapter.findById*('M', x._id
 *   adapterWriteFilterIdKeyGuard (#1706) a literal { _id: … } filter handed to
 *                                        an adapter method that does not
 *                                        resolve ids
 *
 * Neither sees the shape #1696 was:
 *
 *   equityPlanReportService.updateReportStatus(reportRecord._id, 'completed')
 *
 * The `findByIdAndUpdate` is one frame deeper, INSIDE the service. #1661's
 * matcher is anchored on the literal text `databaseAdapter.findById…`, so it
 * cannot match this; syntactically the call is indistinguishable from any other
 * function taking a row field. It still failed loudly — the adapter's `!id`
 * guard (#818) threw one frame down — but it failed *after* the insert landed,
 * so all four equity-plan report generators answered 500, no report could ever
 * reach `completed`, and `GET /:id/export` was unreachable for every row in the
 * table. The loudness bought nothing: the ratchet built for this exact family
 * was green on the file the whole time.
 *
 * WHY THIS ONE IS WRITER-SIDE, AND WHY THAT IS THE WHOLE TRICK
 *
 * #1706 measured the caller-side approach and it does not work: 234 read-side
 * `<expr>._id` sites, 2 genuine defects — a 99.1% false-positive rate, which
 * would need a ~232-entry exception list and become the #1235/#1590 failure
 * mode (a guard with so many excuses that a revert of any excused site passes).
 * The reason is stated in that triage: you cannot tell whether an arbitrary
 * service method eventually reaches a by-id writer without inter-procedural
 * analysis.
 *
 * So this guard does the one hop of inter-procedural analysis that makes the
 * question decidable, and does it from the writer side:
 *
 *   1. find every file calling `databaseAdapter.findById{,AndUpdate,AndDelete}`
 *   2. within those, find each method whose OWN PARAMETER is passed as that
 *      call's id argument — call these "id sinks", recording the parameter index
 *   3. flag any call anywhere to an id-sink method name that passes a
 *      `<expr>._id` expression at that index
 *
 * Step 2 is what keeps the false-positive rate at zero: `updateReportStatus`
 * is flagged because its first parameter demonstrably reaches a by-id writer,
 * while the hundreds of other service calls taking a row field are not
 * considered at all.
 *
 * MEASURED SCOPE AT THE TIME OF WRITING
 *
 *   files with a by-id adapter writer   25
 *   id-sink methods                     89
 *   offending call sites                 0
 *
 * Zero live offenders is why this ships with an EMPTY ledger. That is the
 * material difference from the broad matcher #1706 declined: there is no
 * exception list here to go stale or to excuse a regression.
 *
 * SCOPE, STATED HONESTLY — this is a tripwire, not a proof of absence
 *
 * It does NOT catch:
 *   - an id passed through a local variable (`const id = doc._id; svc.f(id)`)
 *   - a destructured `const { _id } = doc`
 *   - a sink reached through TWO service hops (A calls B calls the writer)
 *   - a method whose id parameter is renamed before the writer call
 *   - a sink method defined with a destructured or rest parameter list
 *   - a genuinely MODEL-created row, where `_id` is legitimately present
 *     (ZeroDBModel.create does write one) — hence the ledger below
 *
 * Said plainly because #1590 and #1235 are both cases of a guard believed
 * stronger than it was, and because #1702's lesson is that a guard which
 * misdescribes its own coverage is worse than no guard.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/**
 * Call sites deliberately handing a MODEL-created row's `_id` (which really
 * exists) to an id-sink method. Each entry must name the file and say why.
 * An empty object is the goal; a growing one is a regression.
 */
const KNOWN_MODEL_CREATED = {
  // none at present — the only instance ever found (#1696) was adapter-created.
};

const BY_ID_WRITERS = ['findByIdAndUpdate', 'findByIdAndDelete', 'findById'];

/** Keywords that look like a method definition to the regex but are not. */
const NOT_A_METHOD = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return',
  'constructor', 'do', 'else', 'try',
]);

const sh = (cmd) => execSync(cmd, { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 })
  .toString()
  .trim();

/** Files that contain a by-id adapter writer — the writer-side starting set. */
const writerFiles = () => sh(
  'grep -rlE "databaseAdapter\\.(findByIdAndUpdate|findByIdAndDelete|findById)[[:space:]]*\\(" '
  + 'services/ models/ utils/ 2>/dev/null || true'
).split('\n').filter(Boolean);

/** Every .js file a call site could live in. */
const callerFiles = () => sh(
  'find controllers services routes models middleware utils -name "*.js" -type f 2>/dev/null || true'
).split('\n').filter(Boolean);

/**
 * Step 2, as a pure function so the anti-vacuity cases can drive it directly.
 *
 * @returns {Object<string, number>} sink method name -> id parameter index
 */
const findIdSinksInSource = (src) => {
  const lines = src.split('\n');
  const defRe = new RegExp(
    // `async name(a, b) {` / `name(a, b) {` / `static async name(a) {`
    '^\\s*(?:static\\s+)?(?:async\\s+)?([A-Za-z0-9_]+)\\s*\\(([^)]*)\\)\\s*\\{'
    // `name: async (a, b) => {` / `name: (a) => {`
    + '|^\\s*([A-Za-z0-9_]+)\\s*:\\s*(?:async\\s*)?\\(([^)]*)\\)\\s*=>'
  );

  const defs = [];
  lines.forEach((line, i) => {
    const m = line.match(defRe);
    if (!m) return;
    const name = m[1] || m[3];
    if (!name || NOT_A_METHOD.has(name)) return;
    const rawArgs = m[2] !== undefined && m[2] !== null ? m[2] : m[4];
    const args = (rawArgs || '')
      .split(',')
      .map((a) => a.trim().split('=')[0].trim());
    defs.push({ name, args, line: i });
  });

  const sinks = {};
  defs.forEach((def, d) => {
    // Body = up to the next definition. Crude, and deliberately so: over-wide
    // bodies can only ever ADD a sink, never hide one, and a missed sink is the
    // failure that matters here.
    const end = defs[d + 1] ? defs[d + 1].line : lines.length;
    const body = lines.slice(def.line, end).join('\n');

    for (const writer of BY_ID_WRITERS) {
      const re = new RegExp(
        `databaseAdapter\\.${writer}\\s*\\(\\s*[^,()]+,\\s*([A-Za-z0-9_$]+)\\b`,
        'g'
      );
      let m;
      while ((m = re.exec(body)) !== null) {
        const idx = def.args.indexOf(m[1]);
        if (idx >= 0) sinks[def.name] = idx;
      }
    }
  });

  return sinks;
};

/** Split an argument list on top-level commas only. */
const splitArgs = (argStr) => {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of argStr) {
    if ('([{'.includes(ch)) depth += 1;
    if (')]}'.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
};

/**
 * Step 3, pure. Flags calls to a sink method passing `<expr>._id` at the id
 * index.
 *
 * @param {string} src
 * @param {Object<string, Set<number>>} sinksByName
 * @param {string} rel
 */
const findSinkCallsInSource = (src, sinksByName, rel = '<sample>') => {
  const hits = [];

  for (const [name, indices] of Object.entries(sinksByName)) {
    // Require a call through something (`svc.name(`, `this.name(`) or a bare
    // call, but not a definition line — a definition has `{` or `=>` after the
    // parens, which the argument pattern below cannot match anyway.
    const re = new RegExp(`\\b${name}\\s*\\(([^;]{0,400}?)\\)`, 'g');
    let m;
    while ((m = re.exec(src)) !== null) {
      const args = splitArgs(m[1]);
      for (const idx of indices) {
        const arg = (args[idx] || '').trim();
        if (/^[A-Za-z0-9_$.[\]]+\._id$/.test(arg)) {
          const line = src.slice(0, m.index).split('\n').length;
          const receiver = arg.slice(0, -'._id'.length);
          hits.push(
            `${rel}:${line} — ${name}(…, param ${idx} = ${arg}) `
            + `— use rowKey(${receiver})`
          );
        }
      }
    }
  }

  return hits;
};

/** The repo-wide sweep: writer-side sink discovery, then caller-side matching. */
const sweep = () => {
  const sinksByName = {};
  for (const rel of writerFiles()) {
    const sinks = findIdSinksInSource(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    for (const [name, idx] of Object.entries(sinks)) {
      if (!sinksByName[name]) sinksByName[name] = new Set();
      sinksByName[name].add(idx);
    }
  }

  const hits = [];
  for (const rel of callerFiles()) {
    if (KNOWN_MODEL_CREATED[rel]) continue;
    hits.push(
      ...findSinkCallsInSource(
        fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'),
        sinksByName,
        rel
      )
    );
  }

  return { sinksByName, hits };
};

describe('#1706 no service id-sink is called with a <row>._id argument', () => {
  it('discovers writer files and id sinks, so the sweep still measures something', () => {
    // Anti-vacuity on the SWEEP, not the matcher. If the greps or the method
    // regex stop matching, the assertion below passes while checking nothing —
    // the #1355 shape, and how #1590's scanner reported a drift that did not
    // exist.
    const files = writerFiles();
    const { sinksByName } = sweep();

    expect(files.length).toBeGreaterThan(10);
    expect(Object.keys(sinksByName).length).toBeGreaterThan(40);
    // The specific sink #1696 was about must still be found, or this guard has
    // silently stopped covering the defect it was built for.
    expect(Object.keys(sinksByName)).toContain('updateReportStatus');
  });

  it('finds caller files to scan', () => {
    expect(callerFiles().length).toBeGreaterThan(50);
  });

  it('no id-sink service method is called with a <row>._id argument', () => {
    expect(sweep().hits.join('\n')).toBe('');
    // If this failed for you: the row you are addressing almost certainly came
    // from databaseAdapter, which does NOT write an `_id` in production — only
    // zerodbService's local fallback invents one, which is why your unit test
    // passes and the real API throws. Use `rowKey(row)` from utils/rowKey.js.
    // If the row genuinely came from a MODEL (ZeroDBModel.create does set an
    // _id), add the file to KNOWN_MODEL_CREATED above with a reason — do NOT
    // widen the matcher and do NOT add the method to a skip list.
  });

  it('the exception ledger has no stale entries', () => {
    // Honest in the other direction, the way adapterIdKeyGuard and
    // tableNameDriftGuard are: an excuse for a file that no longer offends is
    // fiction, and fiction in a guard is what #1235 is about.
    const { sinksByName } = sweep();

    const stale = Object.keys(KNOWN_MODEL_CREATED).filter((rel) => {
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs)) return true;
      return findSinkCallsInSource(fs.readFileSync(abs, 'utf8'), sinksByName, rel).length === 0;
    });

    expect(stale).toEqual([]);
  });

  // Anti-vacuity on the MATCHERS, by calling them — not by asserting indexOf on
  // a string literal. That distinction is #1635: two tests in
  // resolveThenSpreadGuard named themselves anti-vacuity checks and never
  // called the detector they certified.
  describe('sink discovery actually discovers', () => {
    it('finds a method whose own parameter reaches a by-id writer', () => {
      const src = [
        'const svc = {',
        '  async updateReportStatus(reportId, status) {',
        "    return databaseAdapter.findByIdAndUpdate('EquityPlanReport', reportId, { status });",
        '  },',
        '};',
      ].join('\n');

      expect(findIdSinksInSource(src)).toEqual({ updateReportStatus: 0 });
    });

    it('records the correct parameter index when the id is not first', () => {
      const src = [
        '  async compareVersions(documentId, versionId) {',
        "    return databaseAdapter.findById('DocumentVersion', versionId);",
        '  }',
      ].join('\n');

      expect(findIdSinksInSource(src)).toEqual({ compareVersions: 1 });
    });

    it('does NOT record a method that passes a locally-built id', () => {
      // The opposite vacuity: a discoverer that claims every method is a sink
      // would satisfy the cases above and make the guard flag the world.
      const src = [
        '  async createThing(payload) {',
        '    const created = await databaseAdapter.create("Thing", payload);',
        "    return databaseAdapter.findById('Thing', created.row_id);",
        '  }',
      ].join('\n');

      expect(findIdSinksInSource(src)).toEqual({});
    });

    it('does NOT record a method with no by-id writer at all', () => {
      const src = [
        '  async listThings(companyId) {',
        "    return databaseAdapter.find('Thing', { companyId });",
        '  }',
      ].join('\n');

      expect(findIdSinksInSource(src)).toEqual({});
    });
  });

  describe('call matching actually matches', () => {
    const sinks = { updateReportStatus: new Set([0]), compareVersions: new Set([1]) };

    it('flags #1696 exactly as it was written', () => {
      // The real historical defect, verbatim from controllers/
      // equityPlanReportController.js before #1696 fixed it. A guard that only
      // agrees with today's clean tree is not evidence it would have caught
      // anything.
      const found = findSinkCallsInSource(
        "await equityPlanReportService.updateReportStatus(reportRecord._id, 'completed');",
        sinks,
        'controllers/equityPlanReportController.js'
      );

      expect(found).toHaveLength(1);
      expect(found[0]).toContain('updateReportStatus');
      expect(found[0]).toContain('reportRecord._id');
      expect(found[0]).toContain('use rowKey(reportRecord)');
    });

    it('flags a non-first id parameter at its own index', () => {
      expect(findSinkCallsInSource(
        'await documentVersionService.compareVersions(docId, version._id);',
        sinks
      )).toHaveLength(1);
    });

    it('does NOT flag a <row>._id passed at a NON-id parameter index', () => {
      // `compareVersions`' id is param 1, so an `._id` at param 0 is a
      // different (possibly fine) expression and not this guard's business.
      // Without this, the guard degenerates into the 99.1%-false-positive
      // caller-side matcher #1706 measured and declined.
      expect(findSinkCallsInSource(
        'await documentVersionService.compareVersions(doc._id, resolvedVersionId);',
        sinks
      )).toEqual([]);
    });

    it('does NOT flag the fixed spelling', () => {
      expect(findSinkCallsInSource(
        "await equityPlanReportService.updateReportStatus(rowKey(reportRecord), 'completed');",
        sinks
      )).toEqual([]);
      expect(findSinkCallsInSource(
        "await equityPlanReportService.updateReportStatus(reportRecord.row_id, 'completed');",
        sinks
      )).toEqual([]);
    });

    it('does NOT flag a call to a method that is not an id sink', () => {
      expect(findSinkCallsInSource(
        'logActivity(user._id, "viewed");',
        sinks
      )).toEqual([]);
    });

    it('does NOT flag an unrelated _id mention', () => {
      expect(findSinkCallsInSource(
        'console.log(`report ${reportRecord._id}`);',
        sinks
      )).toEqual([]);
    });

    it('reports the file and line it was given', () => {
      const src = [
        '// 1',
        '// 2',
        "await svc.updateReportStatus(rec._id, 'completed');",
      ].join('\n');

      expect(findSinkCallsInSource(src, sinks, 'controllers/sample.js')[0])
        .toContain('controllers/sample.js:3');
    });
  });

  describe('the premise this guard rests on', () => {
    it('rowKey prefers row_id and still honours a model-created _id', () => {
      // If `rowKey` stopped resolving `row_id`, the advice in every failure
      // message above would be wrong. Pinned rather than assumed, because
      // #1706's triage found that the two creation paths genuinely disagree
      // about `_id` and the exemption has to be per-creation-path.
      const { rowKey } = require('../../utils/rowKey');

      expect(rowKey({ row_id: 'row-1' })).toBe('row-1');
      expect(rowKey({ row_id: 'row-1', _id: 'mongo-1' })).toBe('row-1');
      expect(rowKey({ _id: 'model-1' })).toBe('model-1');
      expect(rowKey({})).toBeUndefined();
    });
  });
});
