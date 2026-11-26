/**
 * ZeroDB write call-signature contract (#844, follow-on to #829 and #818)
 *
 * `zerodbService.updateRows` and `deleteRows` both take exactly two
 * arguments — `(tableName, options)` — where `options` is an object carrying
 * `filter` (and `update`, for updateRows).
 *
 * Several call sites instead passed the filter *positionally*:
 *
 *   deleteRows(TABLE, { tierId })                      // filter as 2nd arg
 *   updateRows(TABLE, { tierId }, { $set: updates })   // three positional args
 *
 * In both shapes the destructure `const { filter } = options` yields
 * `undefined`. That then hits the no-constraint guard added in #818 and
 * throws, so the user-visible symptom is a 500 and a record that is never
 * written — broken CRUD rather than data loss, because the guard is what
 * stands between an undefined filter and "match every row".
 *
 * These are static-analysis tests rather than behavioural ones on purpose.
 * The defect is a *call shape*, it recurred three separate times (#469, #829,
 * #844) in different files, and each occurrence is invisible until the
 * endpoint is exercised at runtime. Asserting the shape across the whole
 * repository catches the next occurrence at test time, in any file, including
 * ones that do not exist yet.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SEARCH_DIRS = ['controllers', 'models', 'services', 'routes', 'middleware'];

/** Recursively collect .js files under the given repo-relative directories. */
const collectJsFiles = (dirs) => {
  const files = [];
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const childAbs = path.join(abs, entry.name);
      const childRel = path.join(rel, entry.name);
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.name.endsWith('.js')) files.push(childRel);
    }
  };
  for (const dir of dirs) {
    const abs = path.join(REPO_ROOT, dir);
    if (fs.existsSync(abs)) walk(abs, dir);
  }
  return files;
};

/** Split an argument list on top-level commas only. */
const splitTopLevelArgs = (source) => {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of source) {
    if ('([{'.includes(char)) depth++;
    if (')]}'.includes(char)) depth--;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
};

/**
 * Find every updateRows/deleteRows call in the repo and return the ones whose
 * argument list is not the required `(tableName, { filter, ... })` shape.
 */
const findMalformedCalls = () => {
  const offenders = [];

  for (const relPath of collectJsFiles(SEARCH_DIRS)) {
    const source = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
    const callSite = /\.(updateRows|deleteRows)\s*\(/g;
    let match;

    while ((match = callSite.exec(source))) {
      // Walk forward to the paren that closes this call.
      let index = callSite.lastIndex;
      let depth = 1;
      while (index < source.length && depth > 0) {
        const char = source[index];
        if (char === '(') depth++;
        else if (char === ')') depth--;
        index++;
      }

      const args = splitTopLevelArgs(source.slice(callSite.lastIndex, index - 1));
      const secondArg = (args[1] || '').trim();
      const hasFilterKey = /^\{[\s\S]*\bfilter\s*:/.test(secondArg);
      const line = source.slice(0, match.index).split('\n').length;

      if (args.length !== 2 || !hasFilterKey) {
        offenders.push(
          `${relPath}:${line} — ${match[1]}() got ${args.length} argument(s), ` +
            `second is ${secondArg.replace(/\s+/g, ' ').slice(0, 60) || '(none)'}`
        );
      }
    }
  }

  return offenders;
};

describe('zerodbService write call signature (#844)', () => {
  it('declares updateRows and deleteRows as (tableName, options)', () => {
    const service = fs.readFileSync(
      path.join(REPO_ROOT, 'services/zerodbService.js'),
      'utf8'
    );

    // The contract these call sites must satisfy. If the service itself ever
    // moves to positional args, this test should fail first so the expectation
    // below is re-derived rather than silently enforcing a stale shape.
    expect(service).toContain('async updateRows(tableName, options)');
    expect(service).toContain('async deleteRows(tableName, options)');
  });

  it('passes the filter inside an options object at every call site', () => {
    const offenders = findMalformedCalls();

    expect(offenders).toEqual([]);
  });

  it('detects a positional-filter call, so the check cannot silently pass', () => {
    // Guards the detector itself: a known-bad shape must be reported.
    const badShapes = [
      "await zerodbService.deleteRows(TABLE, { tierId });",
      "await zerodbService.updateRows(TABLE, { tierId }, { $set: updates });"
    ];

    for (const snippet of badShapes) {
      const args = splitTopLevelArgs(
        snippet.slice(snippet.indexOf('(') + 1, snippet.lastIndexOf(')'))
      );
      const secondArg = (args[1] || '').trim();
      const looksCorrect =
        args.length === 2 && /^\{[\s\S]*\bfilter\s*:/.test(secondArg);
      expect(looksCorrect).toBe(false);
    }
  });

  it('accepts the corrected shapes', () => {
    const goodShapes = [
      "await zerodbService.deleteRows(TABLE, { filter: { tierId } });",
      "await zerodbService.updateRows(TABLE, { filter: { tierId }, update: { $set: updates } });"
    ];

    for (const snippet of goodShapes) {
      const args = splitTopLevelArgs(
        snippet.slice(snippet.indexOf('(') + 1, snippet.lastIndexOf(')'))
      );
      const secondArg = (args[1] || '').trim();
      const looksCorrect =
        args.length === 2 && /^\{[\s\S]*\bfilter\s*:/.test(secondArg);
      expect(looksCorrect).toBe(true);
    }
  });
});
