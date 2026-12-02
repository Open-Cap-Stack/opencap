'use strict';

/**
 * Issue #1387 — a `{ virtual: true }` mock of an INSTALLED package is
 * order-dependent, so it must not be written.
 *
 * Jest 29 shares one Resolver per worker across every test file it runs, and
 * the Resolver's module-ID cache is keyed on (requiring file, request) without
 * regard to virtual mocks. If an earlier suite in the same worker loaded the
 * real code that requires the package, the cached id is the package's real
 * path; a virtual mock registers under the bare name instead, the two never
 * meet, and the code under test silently gets the real package.
 *
 * That was the whole of browserAutomationService.test.js's long-running flake:
 * `jest.mock('playwright', ..., { virtual: true })` while playwright is a real
 * dependency. Alone it passed 6/6; after any suite that loaded the real service
 * (everything that requires app.js does) in the same worker, 3 of 6 ran the
 * real browser. Whether that happened depended on how jest packed suites into
 * workers, which is why it moved between runs.
 *
 * `virtual` exists for modules that do NOT resolve (e.g. neo4j-driver, mongoose
 * here). For a package that does, a plain jest.mock resolves to the same
 * absolute id from both sides and is order-independent.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.join(__dirname, '..', '..');
const SCAN_DIRS = ['tests', '__tests__'];

function testFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') out.push(...testFiles(full));
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

/** Bare package names mocked with `{ virtual: true }` in a source file. */
function virtualBareMocks(source) {
  const found = [];
  const re = /virtual\s*:\s*true/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const before = source.slice(0, m.index);
    const calls = [...before.matchAll(/jest\.(?:do)?[mM]ock\(\s*(['"])([^'"]+)\1/g)];
    if (!calls.length) continue;
    const name = calls[calls.length - 1][2];
    if (!name.startsWith('.') && !path.isAbsolute(name)) found.push(name);
  }
  return found;
}

function resolvesFromRepo(name) {
  try {
    require.resolve(name, { paths: [REPO_ROOT] });
    return true;
  } catch {
    return false;
  }
}

describe('#1387 — no virtual mock of a package that is actually installed', () => {
  it('the detector finds the shape it is looking for (so a green is not vacuous)', () => {
    const sample = "jest.mock('playwright', () => ({\n  chromium: {}\n}), { virtual: true });";
    expect(virtualBareMocks(sample)).toEqual(['playwright']);
    expect(resolvesFromRepo('playwright')).toBe(true);
    expect(virtualBareMocks("jest.mock('../x', () => ({}), { virtual: true });")).toEqual([]);
  });

  it('every bare-package virtual mock names a package that does not resolve', () => {
    const offenders = [];
    for (const dir of SCAN_DIRS) {
      for (const file of testFiles(path.join(REPO_ROOT, dir))) {
        if (file === __filename) continue;
        const source = fs.readFileSync(file, 'utf8');
        for (const name of virtualBareMocks(source)) {
          if (resolvesFromRepo(name)) offenders.push(`${path.relative(REPO_ROOT, file)}: '${name}'`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
