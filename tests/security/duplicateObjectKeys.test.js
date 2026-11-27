'use strict';

/**
 * Issue #1707 — a duplicate key in an object literal or class body is silently
 * legal JavaScript. The last declaration wins; every earlier one is dead code
 * with no error, no warning, and no test failure.
 *
 * ## WHY THIS NEEDS A RATCHET AND NOT JUST A CLEANUP
 *
 * #1707 was filed as low-priority cleanup, and on its own facts that was
 * right: `models/ValuationPartner.js` declared `countDocuments` twice, the two
 * bodies were functionally equivalent, and nothing was broken. The reason it
 * was filed at all is the forward-looking one — "before a THIRD author edits
 * one copy believing it's the live one".
 *
 * A delete does not deliver that. Only a guard does. The two definitions were
 * added by #1658 and #1636, independently, minutes apart, by authors each
 * reading a file that did not yet contain the other's change — which is
 * exactly the situation that recurs and exactly what a one-time cleanup cannot
 * prevent.
 *
 * ## WHY THE SWEEP THAT FOUND THESE IS AST-BASED
 *
 * Recorded because the cheap version is actively misleading. A regex sweep for
 * repeated `name(` at line starts reported 53 "duplicates" across this repo,
 * almost all of them ordinary repeated CALLS — `hasRole(...)` on ten routes,
 * `addSectionHeader(...)` in a PDF builder. The signal was entirely noise, and
 * it looked plausible.
 *
 * Parsing gives an exact answer: at the time of writing, THREE genuine
 * duplicate declarations existed across 595 files, and the rest of the repo
 * was clean. That precision is what makes a zero-tolerance ratchet viable
 * rather than something that has to ship with an allow-list.
 *
 * ## WHAT COUNTS AS A DUPLICATE HERE
 *
 * Keyed on `{static, name, accessor-kind}`, so the things that are legally and
 * deliberately paired do NOT trip it:
 *
 *   - a getter and a setter for one property (`get x` / `set x`);
 *   - a static and an instance member sharing a name;
 *   - computed keys (`[expr]: v`), whose collisions cannot be decided
 *     statically and which are therefore not this guard's business;
 *   - spread elements, which legitimately overwrite and are the documented
 *     way to express a default-then-override.
 *
 * Each of those is asserted below, so a later tightening cannot start
 * rejecting valid code without a test going red.
 */

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const REPO_ROOT = path.join(__dirname, '../..');

/**
 * The production tree. Deliberately excludes tests: a test file may redefine a
 * key in a fixture to express exactly this kind of shadowing (and the
 * anti-vacuity cases in this very file do), so scanning them would make the
 * guard fight its own evidence.
 */
const SCAN_ROOTS = [
  'models',
  'services',
  'controllers',
  'middleware',
  'utils',
  'routes',
  'config'
];

function listJsFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!/node_modules|\.git|dist|coverage/.test(full)) listJsFiles(full, acc);
    } else if (entry.name.endsWith('.js')) {
      acc.push(full);
    }
  }
  return acc;
}

function staticKeyName(node) {
  if (node.computed) return null;            // not statically decidable
  const key = node.key || node.id;
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  if (key.type === 'NumericLiteral') return String(key.value);
  return null;
}

/**
 * @returns {Array<{key:string, lines:number[], kind:string}>}
 */
function findDuplicateKeys(source) {
  const ast = parse(source, {
    sourceType: 'unambiguous',
    plugins: ['classProperties', 'optionalChaining', 'nullishCoalescingOperator', 'objectRestSpread']
  });

  const findings = [];

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node.type) return;

    if (node.type === 'ObjectExpression' || node.type === 'ClassBody') {
      const members = node.type === 'ObjectExpression' ? node.properties : node.body;
      const seen = new Map();

      for (const member of members) {
        if (!member) continue;
        // A spread legitimately overwrites — that is its purpose.
        if (member.type === 'SpreadElement' || member.type === 'StaticBlock') continue;

        const name = staticKeyName(member);
        if (name === null) continue;

        // get/set pair on one name is legal and intended; static and instance
        // members of the same name are distinct slots.
        const accessor = (member.kind === 'get' || member.kind === 'set') ? `:${member.kind}` : '';
        const tag = `${member.static ? 'static ' : ''}${name}${accessor}`;

        if (!seen.has(tag)) seen.set(tag, []);
        seen.get(tag).push(member.loc.start.line);
      }

      for (const [tag, lines] of seen) {
        if (lines.length > 1) findings.push({ key: tag, lines, kind: node.type });
      }
    }

    for (const prop of Object.keys(node)) {
      if (prop === 'loc' || prop === 'type') continue;
      visit(node[prop]);
    }
  };

  visit(ast);
  return findings;
}

describe('#1707 — no duplicate keys in object literals or class bodies', () => {
  const files = SCAN_ROOTS.flatMap((r) => listJsFiles(path.join(REPO_ROOT, r)));

  /**
   * Anti-vacuity: if the file list were empty or tiny, the sweep below would
   * be green while proving nothing — the #1494 "272 green tests guarding
   * unloadable code" shape. 400 is comfortably below the 595 measured at the
   * time of writing and comfortably above any plausible accident.
   */
  it('scans a real production tree, not an empty list', () => {
    expect(files.length).toBeGreaterThan(400);
    expect(files.some((f) => f.endsWith('services/databaseAdapter.js'))).toBe(true);
    expect(files.some((f) => f.endsWith('models/ValuationPartner.js'))).toBe(true);
  });

  it('finds no duplicate declaration anywhere in the production tree', () => {
    const offenders = [];

    for (const file of files) {
      let source;
      try {
        source = fs.readFileSync(file, 'utf8');
      } catch (e) {
        continue;
      }

      let findings;
      try {
        findings = findDuplicateKeys(source);
      } catch (e) {
        // A file this parser cannot read is reported rather than skipped: a
        // silent skip is how a guard quietly stops covering what it claims to.
        offenders.push(`${path.relative(REPO_ROOT, file)}: UNPARSEABLE (${e.message})`);
        continue;
      }

      for (const f of findings) {
        offenders.push(
          `${path.relative(REPO_ROOT, file)}:${f.lines.join(',')} [${f.kind}] duplicate key "${f.key}"`
        );
      }
    }

    expect(offenders).toEqual([]);
  });

  describe('the detector itself', () => {
    it('detects a duplicate method in an object literal', () => {
      const found = findDuplicateKeys(`
        const o = {
          async countDocuments(q) { return 1; },
          async countDocuments(q) { return 2; },
        };
      `);
      expect(found).toHaveLength(1);
      expect(found[0].key).toBe('countDocuments');
      expect(found[0].lines).toHaveLength(2);
    });

    it('detects a duplicate plain property, as in a model->table map', () => {
      const found = findDuplicateKeys(`
        const m = {
          'DocumentFolder': 'document_folders',
          'Other': 'others',
          'DocumentFolder': 'document_folders',
        };
      `);
      expect(found.map((f) => f.key)).toEqual(['DocumentFolder']);
    });

    it('detects a duplicate method in a class body', () => {
      const found = findDuplicateKeys(`
        class A { foo() { return 1; } foo() { return 2; } }
      `);
      expect(found.map((f) => f.key)).toEqual(['foo']);
    });

    // --- the things that must NOT be reported -------------------------------

    it('does not report a getter/setter pair on one name', () => {
      expect(findDuplicateKeys(`
        const o = { get value() { return this._v; }, set value(v) { this._v = v; } };
      `)).toEqual([]);
    });

    it('does not report a static and an instance member sharing a name', () => {
      expect(findDuplicateKeys(`
        class A { static find() {} find() {} }
      `)).toEqual([]);
    });

    it('does not report computed keys, whose collisions are not statically decidable', () => {
      expect(findDuplicateKeys(`
        const k = 'x';
        const o = { [k]: 1, [k]: 2 };
      `)).toEqual([]);
    });

    it('does not report a spread followed by an explicit override', () => {
      expect(findDuplicateKeys(`
        const base = { a: 1 };
        const o = { ...base, a: 2 };
      `)).toEqual([]);
    });

    it('does not report the same name in two SEPARATE literals', () => {
      expect(findDuplicateKeys(`
        const a = { find() {} };
        const b = { find() {} };
      `)).toEqual([]);
    });

    it('does not report repeated function CALLS, which is what a regex sweep gets wrong', () => {
      // This exact shape produced 53 false findings from a regex sweep of this
      // repo. Pinned so nobody "simplifies" the detector back into a grep.
      expect(findDuplicateKeys(`
        router.get('/a', hasRole(['admin']), handlerA);
        router.get('/b', hasRole(['admin']), handlerB);
        router.get('/c', hasRole(['admin']), handlerC);
      `)).toEqual([]);
    });
  });

  describe('the two sites #1707 fixed stay fixed', () => {
    it('ValuationPartner declares countDocuments exactly once', () => {
      const src = fs.readFileSync(path.join(REPO_ROOT, 'models/ValuationPartner.js'), 'utf8');
      const found = findDuplicateKeys(src);
      expect(found).toEqual([]);

      // And it still HAS one — a delete that removed both would also satisfy
      // the assertion above, so the presence is pinned separately.
      expect(/async countDocuments\s*\(/.test(src)).toBe(true);

      // It must count through the GUARDED read. `this.find` would be
      // equivalent when called as a method and wrong when detached, so the
      // explicit reference is the property, not a style preference.
      expect(src).toMatch(/async countDocuments\s*\(query\)\s*\{\s*return \(await ValuationPartner\.find\(query\)\)\.length;/);
    });

    it('the model->table map declares each model exactly once', () => {
      const src = fs.readFileSync(path.join(REPO_ROOT, 'services/databaseAdapter.js'), 'utf8');
      expect(findDuplicateKeys(src)).toEqual([]);

      // Both entries must survive somewhere — removing the duplicate must not
      // have removed the mapping, which would silently change which table
      // these two models resolve to (#1023's family).
      expect(src).toMatch(/'DocumentFolder':\s*'document_folders'/);
      expect(src).toMatch(/'DocumentAccessLog':\s*'document_access_logs'/);
    });
  });
});
