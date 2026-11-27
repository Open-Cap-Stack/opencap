'use strict';

/**
 * Issue #1512 — the globalMockUnmockGuard's relative-path blind spot.
 *
 * `tests/security/globalMockUnmockGuard.test.js` (#1355) flags a test that
 * requires a globally-mocked module by ABSOLUTE path with no matching
 * `jest.unmock`. Its own documentation is explicit that it cannot catch the
 * relative-path form, because by static inspection "forgot to unmock" is
 * indistinguishable from "deliberately wants the auto-mock".
 *
 * #1512 records four real false-failure files caused by exactly that. Two were
 * still unfixed when this was written, and one of them was mine:
 *
 *   3. tests/security/authBaseUrlNormalization.test.js — every
 *      "agrees with zerodbService.normalizeBaseURL" case failed, reporting a
 *      disagreement that did not exist.
 *   4. tests/security/localFallbackIsNotEvidence.test.js — written by me for
 *      #1409; 6 of 7 tests failed against the mock.
 *
 * Both now carry `jest.unmock`. This guard exists so a fifth instance fails
 * here instead of being rediscovered.
 *
 * HOW I MISSED IT, WHICH IS THE GENERALISABLE PART
 *
 * I verified #1409's suite with bare `npx jest`, which does NOT load
 * config/jest.config.js and therefore never applies tests/setup.js. The file
 * passed 7/7 that way and failed 6/7 under `npm test`. setup.js documents this
 * as its second trap, and I walked into it anyway — a passing run is not
 * evidence if the harness differs from CI's.
 *
 * WHY THIS GUARD IS NARROW ON PURPOSE
 *
 * A blanket "requires zerodbService without unmock" rule would be wrong. 15
 * files match that shape and most are fine — they want the auto-mock, which is
 * the whole reason the blind spot is undecidable statically. Checked three
 * directly: unscopedTenancyFilterDetector (16/16) and bulkAndRawBodyTenancy
 * (60/60) pass, so flagging them would be noise, and noise is how a guard gets
 * disabled.
 *
 * So this targets the DECIDABLE half, which is also the symptom setup.js
 * itself calls out: a test that calls a method the global mock does not
 * implement is unambiguously broken, whatever its author intended. The real
 * singleton exposes 57 members; the mock factory implements ~36. Calling one
 * of the missing ~21 yields
 *
 *     TypeError: zerodbService._X is not a function
 *
 * which setup.js notes has twice been misdiagnosed as a missing
 * implementation. That is a fact about the code, not an intention, so it can
 * be enforced without guessing.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

// This guard inspects the REAL module's surface, so it must opt out itself —
// the mistake it exists to catch.
jest.unmock('../../services/zerodbService');

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');

/** Every member of the real zerodbService singleton, own and prototype. */
function realSurface() {
  // eslint-disable-next-line global-require
  const real = require('../../services/zerodbService');
  return new Set([
    ...Object.keys(real),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(real) || {})
  ]);
}

/** Members the repo-wide mock factory in tests/setup.js actually implements. */
function mockedSurface() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'tests/setup.js'), 'utf8');
  const start = src.indexOf("jest.mock('../services/zerodbService'");
  expect(start).toBeGreaterThan(-1);
  const factory = src.slice(start);
  // Keys on the returned object literal, plus anything assigned onto it.
  const keys = [...factory.matchAll(/^\s{2,}([a-zA-Z_][\w]*)\s*:/gm)].map((m) => m[1]);
  return new Set(keys);
}

/**
 * Paths config/jest.config.js excludes via testPathIgnorePatterns. Files there
 * never run under `npm test`, so the global mock never applies to them and
 * flagging them would be pure noise — and noise is how a guard gets disabled.
 *
 * Derived from the config rather than hardcoded, so the two cannot drift.
 */
function ignoredPathFragments() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'config/jest.config.js'), 'utf8');
  const block = src.slice(src.indexOf('testPathIgnorePatterns'));
  const list = block.slice(0, block.indexOf(']'));
  return [...list.matchAll(/'([^']+)'/g)]
    .map((m) => m[1])
    .filter((p) => p !== '/node_modules/');
}

/** Test files that require zerodbService and do NOT opt out of the mock. */
function filesRelyingOnTheMock() {
  const ignored = ignoredPathFragments();
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.test\.js$/.test(entry.name)) {
        const posix = full.split(path.sep).join('/');
        // Excluded from `npm test`, so the global mock never applies.
        if (ignored.some((frag) => posix.includes(frag))) continue;
        const src = fs.readFileSync(full, 'utf8');
        if (!/services\/zerodbService/.test(src)) continue;
        // Opted out, or supplying its own local mock — either way its author
        // made a deliberate choice and this guard has nothing to say.
        if (/jest\.unmock\(\s*['"][^'"]*services\/zerodbService/.test(src)) continue;
        if (/jest\.mock\(\s*['"][^'"]*services\/zerodbService/.test(src)) continue;
        if (!/require\(\s*['"][^'"]*services\/zerodbService['"]\s*\)/.test(src)) continue;
        out.push({ rel: path.relative(REPO_ROOT, full), src });
      }
    }
  };
  walk(path.join(REPO_ROOT, 'tests'));
  return out;
}

describe('#1512 the global zerodbService mock is incomplete, measurably', () => {
  it('the real surface is materially larger than the mock implements', () => {
    const real = realSurface();
    const mocked = mockedSurface();

    // Anti-vacuity: if either extraction breaks, this guard would quietly
    // check nothing and report success — the reassurance-shaped failure that
    // #1023's own ledger test warns about.
    expect(real.size).toBeGreaterThan(40);
    expect(mocked.size).toBeGreaterThan(20);
    expect(real.size).toBeGreaterThan(mocked.size);
  });

  it('names the gap, so a test author can see what is unsafe to call', () => {
    const real = realSurface();
    const mocked = mockedSurface();
    const missing = [...real].filter((m) => !mocked.has(m) && !m.startsWith('constructor'));

    // The methods setup.js documents as absent are among them. Pinned by
    // name: these are the ones that have each cost a debugging session.
    for (const known of ['_reportVanishedFilter', 'resolveFilterPath']) {
      if (real.has(known)) expect(missing).toContain(known);
    }
    expect(missing.length).toBeGreaterThan(0);
  });
});

describe('#1512 no test calls a method the global mock lacks', () => {
  it('finds files to check, so this guard cannot pass vacuously', () => {
    // 15 at the time of writing. A sharp drop means the detection broke.
    expect(filesRelyingOnTheMock().length).toBeGreaterThanOrEqual(5);
  });

  it('no mock-reliant test calls an unimplemented zerodbService method', () => {
    const real = realSurface();
    const mocked = mockedSurface();
    const missing = new Set([...real].filter((m) => !mocked.has(m)));

    const offenders = [];
    for (const { rel, src } of filesRelyingOnTheMock()) {
      // Strip comments, or a file's own explanatory note naming a method
      // reads as a call site — a mistake I made in #1405's guard.
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');

      // Matches property ACCESS, not just calls. The missing surface is not
      // all functions: `LOCAL_FALLBACK` (#1409) and `useLocalFallback` are
      // plain members, and reading them off the mock yields `undefined`
      // silently — strictly worse than a TypeError, because nothing throws.
      // A call-only regex `\.(\w+)\s*\(` missed exactly those, which I found
      // by sabotaging a known-bad file and watching the general detector stay
      // green while only the named-file check fired.
      for (const m of [...code.matchAll(/zerodbService\.([a-zA-Z_][\w]*)/g)]) {
        const member = m[1];
        if (missing.has(member)) {
          offenders.push(`${rel}: uses zerodbService.${member} — not on the global mock`);
        }
      }
    }

    if (offenders.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${offenders.length} call(s) to a method tests/setup.js's mock does not `
        + `implement:\n  ${[...new Set(offenders)].join('\n  ')}\n\n`
        + 'This yields "TypeError: zerodbService.X is not a function", which reads '
        + 'as a missing implementation rather than a mocking problem (#1512). Add\n'
        + "    jest.unmock('../../services/zerodbService');\n"
        + 'to the test, and verify with the project config — bare `npx jest` does '
        + 'not load tests/setup.js at all:\n'
        + '    NODE_ENV=test npx jest --config config/jest.config.js <path>\n'
      );
    }

    expect([...new Set(offenders)]).toEqual([]);
  });
});

describe('#1512 every named instance of the blind spot stays fixed', () => {
  it.each([
    'tests/security/localFallbackIsNotEvidence.test.js',
    'tests/security/authBaseUrlNormalization.test.js',
    // Instance 5, NOT listed on #1512 — found by the derived detector above
    // once it was broadened from method calls to property access. It was
    // failing 4 of 8; now 8 of 8.
    'tests/security/exerciseLedgerLostUpdate.test.js',
    // Instance 9 (#1895), and the detector above CANNOT find it — pinned here
    // precisely because that mechanism does not generalise to this shape.
    //
    // That file assigns `useLocalFallback` and `projectId`, both of which
    // exist perfectly well on a plain mock object, so nothing is "missing"
    // from the surface diff. The defect is behavioural statelessness:
    // setup.js's `insertRow` (:83) echoes the row back with no backing store
    // and `queryTable` (:95) is `mockResolvedValue([])`, so the
    // duplicate-email read came back empty no matter what had just been
    // written.
    //
    // Its symptom was the worst of the nine: not a TypeError, but a SECURITY
    // TEST FAILING on a real category — "should prevent email enumeration
    // during registration" saw 201 on a duplicate email, implying duplicate
    // accounts and enumeration were possible. They are not; authController
    // rejects duplicates correctly, and someone nearly filed a CRITICAL off
    // the false failure. One `jest.unmock` took the suite from
    // 1 failed / 50 passed to 51 passed, with the other 50 tests' names and
    // statuses unchanged.
    'tests/security/owasp-top-10.test.js'
  ])('%s opts out of the global mock', (rel) => {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    expect(src).toMatch(/jest\.unmock\(\s*['"]\.\.\/\.\.\/services\/zerodbService['"]\s*\)/);
  });

  it('records the verification command, since bare jest hides the problem', () => {
    // The reason instance 4 shipped: I verified with bare `npx jest`, which
    // skips config/jest.config.js and therefore tests/setup.js entirely. Both
    // files now carry the correct command, so the next person does not repeat
    // the same false-green run.
    for (const rel of [
      'tests/security/localFallbackIsNotEvidence.test.js',
      'tests/security/authBaseUrlNormalization.test.js',
      // #1895: same reason, and the one where it mattered most — a bare-jest
      // run of owasp-top-10 cannot observe the bug at all, so a green from
      // that command would have "confirmed" the suite was fine.
      'tests/security/owasp-top-10.test.js'
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src).toMatch(/--config config\/jest\.config\.js/);
    }
  });
});
