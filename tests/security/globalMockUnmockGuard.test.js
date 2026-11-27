'use strict';

/**
 * Issue #1355 — a suite that means to test the real module but silently gets
 * the global fake
 *
 * THE MECHANISM
 *
 * `tests/setup.js` registers a GLOBAL `jest.mock` for `services/zerodbService`,
 * applied to every suite in the repo via `setupFilesAfterEnv` in
 * `config/jest.config.js`. A suite that wants the real module must
 * `jest.unmock` it — and **the unmock must name the module by a specifier that
 * resolves to the same module as the registration**.
 *
 * An absolute specifier built with `path.join(__dirname, ...)` does NOT match,
 * so an unmock written that way is a silent no-op. So is omitting the unmock
 * entirely. Either way the suite runs against a hand-written fake.
 *
 * WHY IT FAILS TOWARD "NOTHING IS WRONG"
 *
 * `zerodbSilentZero.test.js` (merged with #1082) went red — 15 of 22 — and had
 * never passed, so #1082's fix shipped with a confident-looking suite that
 * provided ZERO evidence for it. That is the visible half.
 *
 * The dangerous half is a suite whose assertions the fake happens to satisfy:
 * it goes GREEN and is worth nothing. Nothing in the run distinguishes it from
 * a real pass. Same family as #1187 ("closed, no linked PR" hiding live bugs)
 * and #1242 (statically checkable silent mistakes).
 *
 * AND A THIRD WAY IT HIDES, WHICH COST TWO CONTRADICTORY QA REPORTS
 *
 * Bare `npx jest` does NOT load `config/jest.config.js`, so it never applies
 * `tests/setup.js` at all. `zerodbSilentZero.test.js` therefore passed 22/22
 * under bare jest and failed 15/22 under the project config — which is why
 * #1355 was reported as real, then re-reported as "NOT CURRENTLY REPRODUCIBLE".
 * Both observations were honest; they were different invocations. Verify with:
 *
 *     NODE_ENV=test npx jest --config config/jest.config.js <path>
 *
 * WHAT THIS GUARD CHECKS
 *
 * The mocked module set is read straight out of `tests/setup.js`, so there is
 * no hand-maintained allowlist to drift (#1242's argument for a guard over N
 * point-fixes, and #1235's warning about ratchets that outlive their subject).
 *
 * For every suite under `tests/**` that loads a globally-mocked module by an
 * ABSOLUTE path (`path.join`/`path.resolve` with `__dirname`), it requires a
 * matching RELATIVE `jest.unmock`. The absolute form is the one that silently
 * fails, which is why it is the trigger.
 *
 * WHAT IT DELIBERATELY DOES NOT CHECK
 *
 * A suite that requires a mocked module by the ordinary relative form and
 * omits `unmock` — because that is usually CORRECT: the great majority of
 * suites want the fake, which is the entire reason the global mock exists.
 * Flagging those would mean flagging most of the repo. The residual risk is a
 * suite that wants the real module, requires it relatively, and forgets to
 * unmock (how #1369 happened); that one cannot be told apart from a legitimate
 * fake-using suite by static inspection, so it is named here as a known blind
 * spot rather than guessed at.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SETUP_FILE = path.join(REPO_ROOT, 'tests', 'setup.js');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');

/**
 * Module names `tests/setup.js` globally mocks, reduced to a bare basename so a
 * registration (`../services/zerodbService`) can be compared against any
 * spelling a suite might use to reach the same file.
 */
function globallyMockedBasenames() {
  const src = fs.readFileSync(SETUP_FILE, 'utf8');
  const re = /jest\.mock\(\s*['"]([^'"]+)['"]/g;
  const names = new Set();
  let m;
  while ((m = re.exec(src)) !== null) {
    names.add(path.basename(m[1], '.js'));
  }
  return names;
}

function walkTests(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures') continue;
      walkTests(full, acc);
    } else if (/\.test\.js$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

describe('Issue #1355: a suite needing the real module must unmock it matchably', () => {
  let mocked;
  let suites;

  beforeAll(() => {
    mocked = globallyMockedBasenames();
    suites = walkTests(TESTS_DIR);
  });

  it('reads the globally-mocked set out of tests/setup.js', () => {
    // If this ever comes back empty, the guard below is vacuous — the regex
    // stopped matching, or the global mock moved. Fail loudly rather than
    // silently checking nothing, which is the very failure mode being guarded.
    // eslint-disable-next-line no-console
    console.log(`[#1355] globally mocked: ${[...mocked].join(', ') || '(none)'}`);
    expect(mocked.size).toBeGreaterThan(0);
    expect(mocked.has('zerodbService')).toBe(true);
  });

  it('finds a meaningful number of suites to inspect', () => {
    // eslint-disable-next-line no-console
    console.log(`[#1355] inspected ${suites.length} test files`);
    expect(suites.length).toBeGreaterThan(100);
  });

  it('flags any suite loading a globally-mocked module by ABSOLUTE path without a matching relative unmock', () => {
    const offenders = [];

    for (const file of suites) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');

      for (const name of mocked) {
        // An absolute specifier: path.join/path.resolve(__dirname, '...<name>...')
        const absolutePattern = new RegExp(
          `path\\.(?:join|resolve)\\(\\s*__dirname[^)]*${name}`
        );
        if (!absolutePattern.test(src)) continue;

        // Issue #1512 (this guard's own documented blind spot, again): an
        // absolute path to a module's SOURCE FILE is not a module load. A
        // static ratchet that does
        //
        //     fs.readFileSync(path.join(__dirname, '../..', 'services/zerodbService.js'))
        //
        // reads the file as text to assert something about the code, and never
        // requires it — so no unmock is relevant and demanding one is a false
        // positive. #1643's emailTemplateUpdateWriteLands.test.js does exactly
        // that and was flagged for it, while correctly using its own
        // deliberate jest.mock for the module itself.
        //
        // Distinguished by looking for a read of that same path rather than by
        // trying to parse requires: a suite that BOTH reads the source and
        // loads it absolutely is still flagged, because the second half is a
        // real problem.
        const readsAsSource = new RegExp(
          `readFileSync\\(\\s*path\\.(?:join|resolve)\\(\\s*__dirname[^)]*${name}`
        );
        const loadsAbsolutely = new RegExp(
          `require\\(\\s*path\\.(?:join|resolve)\\(\\s*__dirname[^)]*${name}`
        );
        if (readsAsSource.test(src) && !loadsAbsolutely.test(src)) continue;

        // A matching unmock must be the RELATIVE form — that is what actually
        // resolves to the registration. Accept any relative depth.
        const relativeUnmock = new RegExp(
          `jest\\.unmock\\(\\s*['"](?:\\.{1,2}/)+services/${name}['"]`
        );
        if (relativeUnmock.test(src)) continue;

        offenders.push(`${rel}  loads '${name}' by absolute path with no matching relative jest.unmock`);
      }
    }

    if (offenders.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${offenders.length} suite(s) will silently run against the global fake:\n  `
        + offenders.join('\n  ')
        + '\n\nAdd the RELATIVE form at the top of the file, e.g.\n'
        + "    jest.unmock('../../../services/zerodbService');\n\n"
        + 'An absolute specifier built with path.join(__dirname, ...) does NOT match '
        + "the registration in tests/setup.js, so an unmock written that way is a "
        + 'silent no-op. If the suite genuinely WANTS the fake, require it by the '
        + 'ordinary relative form instead so the intent is visible.\n'
      );
    }

    expect(offenders).toEqual([]);
  });

  it('confirms the two known-good suites still use the matchable relative form', () => {
    // These are the suites #1355 cites as getting it right. Pinned so a
    // "cleanup" that rewrites them to the absolute form cannot pass — that
    // rewrite is exactly the mistake, and it would go green without this.
    for (const rel of [
      'tests/unit/services/zerodbService.test.js',
      'tests/unit/services/zerodbServiceExtended.test.js',
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      expect(src).toMatch(
        /jest\.unmock\(\s*['"](?:\.{1,2}\/)+services\/zerodbService['"]/
      );
    }
  });

  it('confirms the repaired suite now carries the relative unmock', () => {
    // zerodbSilentZero.test.js is the suite #1355 found broken: it required its
    // subject only by the absolute `SERVICE` constant, with no unmock at all,
    // and so never tested #1082's fix at all despite being cited as its proof.
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'tests/unit/services/zerodbSilentZero.test.js'),
      'utf8'
    );
    expect(src).toMatch(
      /jest\.unmock\(\s*['"](?:\.{1,2}\/)+services\/zerodbService['"]/
    );
  });
});
