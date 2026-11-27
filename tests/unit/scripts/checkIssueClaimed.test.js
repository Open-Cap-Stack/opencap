/**
 * Issue #1853 — tests for scripts/check-issue-claimed.js.
 *
 * NON-VACUITY. The value of this parse over CLAUDE.md rule 6's shell recipe is
 * that it sees references the recipe cannot. So `recipeWouldFind` below
 * implements the shipped one-liner's semantics EXACTLY, and every case marked
 * "RECIPE BLIND SPOT" asserts both halves: the parse finds the reference AND
 * the recipe does not. Narrowing the parse back toward the recipe fails those
 * cases; they cannot pass vacuously.
 *
 * Fixtures are real subjects from this repository's history, and the suite ends
 * with end-to-end assertions against the real `saas-backend/main` log, so the
 * premise of the fix fails loudly if history ever stops having this shape.
 */

'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const {
  refsInSubject,
  subjectOf,
  findFixes,
  namesMentioningIssue,
  resolveTargetRemote,
  collectInProgressNames,
  parseIssueArg,
  // #2052
  liveInProgress,
  decideVerdict,
  STALE_AFTER_SECONDS,
  TARGET_SLUG,
  MAX_RANGE_SPAN,
  EXIT_CLEAR,
  EXIT_BLOCKED,
  EXIT_CANNOT_RUN,
} = require('../../../scripts/check-issue-claimed');

const repoRoot = path.resolve(__dirname, '../../..');

/**
 * CLAUDE.md rule 6's shipped recipe, verbatim in its semantics:
 *   git log --oneline <ref> | grep -E "\(#NNN[ )]"
 * Used only to prove the parse is strictly better — never as the implementation.
 */
function recipeWouldFind(onelines, issueNumber) {
  const re = new RegExp(`\\(#${issueNumber}[ )]`);
  return onelines.filter((line) => re.test(line));
}

/**
 * Real subjects from `saas-backend/main`, one per convention form found by
 * enumerating every parenthetical group containing a `#` over 800 commits.
 */
const REAL = {
  commaGroup:
    'c538df7d harden: announce a missing MERCURY_WEBHOOK_SECRET at startup (#947, #1062, #1336) (#1433)',
  commaPair:
    '495bb629 fix: cover routes/*.js in the mount ratchet, and gate syncRoutes (#1494, #1830) (#1836)',
  partSuffix:
    '1801abcd fix: company-scope the SAFE conversion round selectors (#1771 part 2) (#1801)',
  itemSuffix:
    "6ec0fa19 fix: scope notifyUsers to the caller's company on POST /events (#1764 item 3) (#1814)",
  freeTextSuffix:
    '2a1cf8d0 fix: stop Company rows appearing as migrations and integrations (#1636 item 3 mirror) (#1665)',
  wordAfterComma:
    'abcdef12 fix: a retention sweep (#1650, emailTrackingService) (#1700)',
  spaceList:
    'abcdef34 fix: a batch of eight (#849 #850 #852 #854 #856 #857 #858) (#860)',
  range: 'abcdef56 feat: a sprint of issues (issues #638-#646) (#650)',
  verbPrefix: 'abcdef78 fix: three at once (closes #565, #564, #563) (#570)',
  crossRepo: 'd6623ba9 feat: add public NLWeb /ask endpoint (opencap-frontend#267)',
  single: '04deaaaf fix: verify range filters on updateRows too (#1855)',
};

describe('#1853 check-issue-claimed: subject parsing', () => {
  it('strips the --oneline sha prefix', () => {
    expect(subjectOf('04deaaaf fix: a thing (#1855)')).toBe('fix: a thing (#1855)');
  });

  it('finds a single trailing reference', () => {
    expect([...refsInSubject('fix: a thing (#1855)')]).toEqual(['1855']);
  });

  it('finds every reference in a comma-separated group', () => {
    expect([...refsInSubject(subjectOf(REAL.commaGroup))].sort()).toEqual(
      ['1062', '1336', '1433', '947'].sort()
    );
  });

  // ─── RECIPE BLIND SPOTS ──────────────────────────────────────────────────
  // The recipe needs `(` immediately before the number, so in a multi-issue
  // group NO number past the first can match — the middle ones and the last
  // one alike.

  it('RECIPE BLIND SPOT: #1062, mid-group, is invisible to the recipe', () => {
    const history = [REAL.commaGroup];
    expect(findFixes(history, 1062)).toHaveLength(1);
    expect(recipeWouldFind(history, 1062)).toHaveLength(0);
  });

  it('RECIPE BLIND SPOT: #1336, LAST in the group, is also invisible', () => {
    const history = [REAL.commaGroup];
    expect(findFixes(history, 1336)).toHaveLength(1);
    expect(recipeWouldFind(history, 1336)).toHaveLength(0);
  });

  it('RECIPE BLIND SPOT: #1830, second of a comma pair', () => {
    const history = [REAL.commaPair];
    expect(findFixes(history, 1830)).toHaveLength(1);
    expect(recipeWouldFind(history, 1830)).toHaveLength(0);
  });

  it('RECIPE BLIND SPOT: a space-separated list hides all but the first', () => {
    const history = [REAL.spaceList];
    for (const n of [850, 852, 854, 856, 857, 858]) {
      expect(findFixes(history, n)).toHaveLength(1);
      expect(recipeWouldFind(history, n)).toHaveLength(0);
    }
  });

  it('RECIPE BLIND SPOT: a range expands, and the recipe sees none of it', () => {
    const history = [REAL.range];
    for (const n of [638, 641, 646]) {
      expect(findFixes(history, n)).toHaveLength(1);
      expect(recipeWouldFind(history, n)).toHaveLength(0);
    }
  });

  it('RECIPE BLIND SPOT: a `closes` verb prefix hides every number', () => {
    const history = [REAL.verbPrefix];
    for (const n of [565, 564, 563]) {
      expect(findFixes(history, n)).toHaveLength(1);
      expect(recipeWouldFind(history, n)).toHaveLength(0);
    }
  });

  it('RECIPE BLIND SPOT: #947, FIRST in the group, is invisible too', () => {
    // Both halves of `\(#NNN[ )]` bite here, which is why a comma group hides
    // every one of its members rather than just the middle ones: the leading
    // `\(` rules out #1062 and #1336, and the trailing `[ )]` rules out #947,
    // which is followed by a comma. The ONLY number the recipe sees in this
    // subject is the PR's own `(#1433)`.
    const history = [REAL.commaGroup];
    for (const n of [947, 1062, 1336]) {
      expect(findFixes(history, n)).toHaveLength(1);
      expect(recipeWouldFind(history, n)).toHaveLength(0);
    }
    expect(recipeWouldFind(history, 1433)).toHaveLength(1);
  });

  it('agrees with the recipe on a plain single-reference group', () => {
    const history = [REAL.single];
    expect(findFixes(history, 1855)).toHaveLength(1);
    expect(recipeWouldFind(history, 1855)).toHaveLength(1);
  });

  // ─── CONVENTION FORMS THE MERGED RULE ALREADY HANDLED, KEPT WORKING ──────

  it('keeps the `part N` form (#1771 part 2)', () => {
    expect(findFixes([REAL.partSuffix], 1771)).toHaveLength(1);
  });

  it('keeps the `item N` form (#1764 item 3)', () => {
    expect(findFixes([REAL.itemSuffix], 1764)).toHaveLength(1);
  });

  it('handles a free-text annotation after the number (#1636 item 3 mirror)', () => {
    expect(findFixes([REAL.freeTextSuffix], 1636)).toHaveLength(1);
  });

  it('handles a bare word after a comma (#1650, emailTrackingService)', () => {
    expect(findFixes([REAL.wordAfterComma], 1650)).toHaveLength(1);
  });

  // ─── WHAT MUST NOT MATCH ─────────────────────────────────────────────────

  it('ignores a number outside any parenthetical, so prose is not a reference', () => {
    expect([...refsInSubject('fix: raise the floor to 1853 rows (#1900)')]).toEqual(['1900']);
  });

  it('ignores a cross-repo reference — opencap-frontend#267 is not our #267', () => {
    expect(findFixes([REAL.crossRepo], 267)).toHaveLength(0);
    expect(refsInSubject(subjectOf(REAL.crossRepo)).size).toBe(0);
  });

  it('does not match a longer number containing the query as a prefix', () => {
    expect(findFixes(['abc1234 fix: a thing (#1853)'], 185)).toHaveLength(0);
  });

  it('does not match a longer number containing the query as a suffix', () => {
    expect(findFixes(['abc1234 fix: a thing (#11853)'], 1853)).toHaveLength(0);
  });

  it('refuses to expand an implausibly wide range rather than blanket-block', () => {
    const wide = `abc1234 fix: a thing (#1-#${MAX_RANGE_SPAN + 500})`;
    const refs = refsInSubject(subjectOf(`${wide})`));
    expect(refs.has('1')).toBe(true);
    expect(refs.has('500')).toBe(false);
  });

  it('returns no fix for an issue absent from history', () => {
    expect(findFixes(Object.values(REAL), 999999)).toHaveLength(0);
  });
});

describe('#1853 check-issue-claimed: in-progress namespace', () => {
  const names = [
    'main',
    'bug/issue-1853-claim-check-parse',
    'bug/issue-1855-range-verify',
    'claimcheck-1853',
    'docs-theme-a',
  ];

  it('reports a branch named for the issue', () => {
    expect(namesMentioningIssue(names, 1855)).toEqual(['bug/issue-1855-range-verify']);
  });

  it('reports both a branch and a worktree for the same issue', () => {
    expect(namesMentioningIssue(names, 1853).sort()).toEqual(
      ['bug/issue-1853-claim-check-parse', 'claimcheck-1853'].sort()
    );
  });

  it('does not report an issue nothing is named for', () => {
    expect(namesMentioningIssue(names, 1700)).toEqual([]);
  });

  it('matches on a number boundary, so 185 does not match issue-1853', () => {
    expect(namesMentioningIssue(['bug/issue-1853-x'], 185)).toEqual([]);
  });
});

describe('#1853 check-issue-claimed: remote resolution by URL', () => {
  const twoRemotes = [
    'origin\thttps://github.com/Open-Cap-Stack/opencap.git (fetch)',
    'origin\thttps://github.com/Open-Cap-Stack/opencap.git (push)',
    `saas-backend\thttps://github.com/Open-Cap-Stack/${TARGET_SLUG}.git (fetch)`,
    `saas-backend\thttps://github.com/Open-Cap-Stack/${TARGET_SLUG}.git (push)`,
  ].join('\n');

  it('picks the remote whose URL is the saas-backend repo, not the first remote', () => {
    // The whole point: `origin` is listed first and is a DIFFERENT repository.
    expect(resolveTargetRemote(() => twoRemotes)).toBe('saas-backend');
  });

  it('resolves by URL, not by name — a remote named origin still resolves', () => {
    const renamed = `origin\thttps://github.com/Open-Cap-Stack/${TARGET_SLUG}.git (fetch)`;
    expect(resolveTargetRemote(() => renamed)).toBe('origin');
  });

  it('does not accept the shorter slug as a match for the longer one', () => {
    const onlyOther = 'origin\thttps://github.com/Open-Cap-Stack/opencap.git (fetch)';
    expect(resolveTargetRemote(() => onlyOther)).toBeNull();
  });

  it('accepts a URL without the .git suffix', () => {
    const noSuffix = `sb\thttps://github.com/Open-Cap-Stack/${TARGET_SLUG} (fetch)`;
    expect(resolveTargetRemote(() => noSuffix)).toBe('sb');
  });

  it('returns null with no remotes at all, so the caller can exit 2', () => {
    expect(resolveTargetRemote(() => '')).toBeNull();
  });

  it('reserves a distinct exit code for "could not tell", never 0', () => {
    expect(EXIT_CLEAR).toBe(0);
    expect(EXIT_BLOCKED).toBe(1);
    expect(EXIT_CANNOT_RUN).toBe(2);
    expect(EXIT_CANNOT_RUN).not.toBe(EXIT_CLEAR);
  });
});

describe('#1853 check-issue-claimed: worktree enumeration', () => {
  it('reads branch names and worktree basenames from porcelain output', () => {
    const fake = (args) => {
      if (args[0] === 'branch') return 'main\nbug/issue-1853-claim-check-parse\n';
      if (args[0] === 'worktree') {
        return [
          'worktree /Users/x/opencapstack',
          'HEAD abc',
          'branch refs/heads/main',
          '',
          'worktree /Users/x/opencapstack-worktrees/claimcheck-1853',
          'HEAD def',
          'branch refs/heads/bug/issue-1853-claim-check-parse',
          '',
        ].join('\n');
      }
      throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const names = collectInProgressNames(fake);
    expect(names).toContain('bug/issue-1853-claim-check-parse');
    expect(names).toContain('claimcheck-1853');
    expect(names).toContain('opencapstack');
  });

  it('tolerates a trailing slash on a worktree path', () => {
    const fake = (args) =>
      args[0] === 'branch' ? '' : 'worktree /Users/x/wt/claimcheck-1853/\n';
    expect(collectInProgressNames(fake)).toContain('claimcheck-1853');
  });
});

describe('#1853 check-issue-claimed: argument parsing', () => {
  it('accepts a bare number', () => {
    expect(parseIssueArg(['1853'])).toBe(1853);
  });

  it('accepts a leading #', () => {
    expect(parseIssueArg(['#1853'])).toBe(1853);
  });

  it('returns null with no number, so the CLI exits 2 rather than guessing', () => {
    expect(parseIssueArg([])).toBeNull();
    expect(parseIssueArg(['--verbose'])).toBeNull();
  });
});

describe('#1853 check-issue-claimed: end-to-end against real history', () => {
  /**
   * The premise of the whole fix, asserted against the actual repository rather
   * than a fixture. Skipped rather than failed when the remote is unavailable,
   * because a missing fetch is an environment fact, not a regression.
   */
  const realHistory = (() => {
    try {
      return execFileSync('git', ['log', '--oneline', '-800', 'saas-backend/main'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
        .split('\n')
        .filter(Boolean);
    } catch (_) {
      return null;
    }
  })();

  const maybe = realHistory ? it : it.skip;

  maybe('the recipe really does miss #1062, and the parse really does find it', () => {
    expect(recipeWouldFind(realHistory, 1062)).toHaveLength(0);
    const found = findFixes(realHistory, 1062);
    expect(found.length).toBeGreaterThan(0);
    expect(found.join('\n')).toContain('MERCURY_WEBHOOK_SECRET');
  });

  maybe('the parse finds every commit the recipe finds (strict superset)', () => {
    const refs = new Set();
    realHistory.forEach((line) => refsInSubject(subjectOf(line)).forEach((r) => refs.add(r)));
    expect(refs.size).toBeGreaterThan(500);

    for (const ref of refs) {
      const byParse = findFixes(realHistory, ref);
      for (const line of recipeWouldFind(realHistory, ref)) {
        expect(byParse).toContain(line);
      }
    }
  });

  maybe('the gap over real history is material, not a single edge case', () => {
    const refs = new Set();
    realHistory.forEach((line) => refsInSubject(subjectOf(line)).forEach((r) => refs.add(r)));
    const invisible = [...refs].filter((ref) => recipeWouldFind(realHistory, ref).length === 0);

    // Measured at 149 of 1074 (13.9%) when #1853 was fixed. The window moves as
    // commits land, so assert the SHAPE of the claim rather than the number —
    // but assert it high enough that a parse narrowed back to the recipe's
    // semantics (which would make this 0) cannot pass.
    expect(invisible.length).toBeGreaterThan(80);
    expect(invisible.length / refs.size).toBeGreaterThan(0.07);
  });

  maybe('this very issue resolves as in-progress from the real namespace', () => {
    // The in-progress signal, proved against the real branch/worktree list
    // rather than a fixture: #1853's own branch exists while this test runs.
    const runGit = (args) =>
      execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 24 });
    const names = collectInProgressNames(runGit);
    expect(namesMentioningIssue(names, 1853).length).toBeGreaterThan(0);
  });
});

describe('#2006 the documented command stays wired to the script', () => {
  /**
   * #1853 made `npm run check:issue` CLAUDE.md Critical Rule 6 — every agent is
   * told to run it at claim time and again before opening a PR. The 40 tests
   * above all assume that wiring and none of them assert it.
   *
   * MEASURED on current main: renaming the `package.json` entry to
   * `check-issue` breaks `npm run check:issue` outright, and
   * `tests/unit/scripts` still reports 97 of 97 passing. Repo-wide the only file
   * mentioning `check:issue` outside package.json was this script's own source.
   *
   * WHY IT MATTERS MORE THAN A MISSING COMMAND. Rule 6 still documents the old
   * shell recipe as the fallback when the script cannot run, and that recipe is
   * the thing #1853 was filed about — its blind spot is 149 of 1074 references
   * (13.9%) over 800 commits, because a comma group hides every member. So a
   * broken wiring does not degrade to "no check"; it degrades to a check that
   * confidently reports CLEAR on an already-fixed issue, which is precisely the
   * duplicate-work failure #1853 exists to prevent. A guard whose own
   * precondition is unguarded — the #1512 shape.
   *
   * Recovered from a crashed agent's uncommitted worktree and re-verified
   * against current main rather than taken on trust.
   */
  const fs = require('fs');

  const pkg = () =>
    JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

  it('package.json still exposes a check:issue script', () => {
    expect(pkg().scripts).toHaveProperty('check:issue');
  });

  it('that script points at a file which actually exists', () => {
    // NOT just a string match. A `scripts` entry naming a deleted or moved file
    // satisfies any "is the name present" assertion and still fails for the
    // agent who runs it, which is the only thing Rule 6 cares about.
    const command = pkg().scripts['check:issue'];
    const scriptPath = (command.match(/\S+\.js\b/) || [])[0];

    expect(scriptPath).toBeTruthy();
    expect(fs.existsSync(path.join(repoRoot, scriptPath))).toBe(true);
  });

  it('the wired script is the one this suite tests', () => {
    // Guards the subtler break: the entry stays valid but is repointed at some
    // other file, so these 40 tests describe a script nobody runs.
    expect(pkg().scripts['check:issue']).toContain('scripts/check-issue-claimed.js');
  });

  it('runs end to end through the package script, not just as a module', () => {
    // The whole claim is "an agent can run this command". Assert that THROUGH
    // `npm run`, with the argument-forwarding `--` Rule 6 documents — nothing
    // else in this file exercises the npm layer, and the npm layer is exactly
    // where the measured break lived.
    //
    // WHICH EXIT CODES COUNT, and why not fewer: 0 and 1 are both successful
    // runs (clear vs blocked) and which one comes back depends on repository
    // state, so neither can be pinned. 2 is the script's own "could not tell",
    // which is the honest answer in a clone with no saas-backend remote — a CI
    // environment fact, not a regression, handled the same way the end-to-end
    // block above skips on an unavailable remote. What this pins is that the
    // command exists, resolves, and reaches its own output; its verdict is
    // already covered by the 40 tests above.
    let status = 0;
    let output = '';
    try {
      output = execFileSync('npm', ['run', '--silent', 'check:issue', '--', '1853'], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 1 << 24,
      });
    } catch (err) {
      status = err.status;
      output = `${err.stdout || ''}${err.stderr || ''}`;
    }

    // The BANNER is the load-bearing assertion, not the exit code: npm's own
    // "Missing script" failure also exits 1, so a code check alone would pass
    // on the precise break this test exists to catch.
    expect(output).toMatch(/\[check:issue\]/);
    expect([0, 1, 2]).toContain(status);
  });

  it('CLAUDE.md tells agents to run it', () => {
    // The other half of the wiring: the rule and the script must agree on the
    // command's spelling. If the rule stops naming it, agents fall back to the
    // 13.9%-blind grep with no indication anything changed.
    const claudeMd = fs.readFileSync(path.join(repoRoot, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toMatch(/npm run check:issue/);
  });
});

describe('#2052 the in-progress signal reports liveness, not mere existence', () => {
  /**
   * MEASURED on main before this change: of the 40 most recently CLOSED issues,
   * 38 (95%) were still reported as "in progress locally". The branch and
   * worktree namespace grows monotonically — 226 worktrees, 173 of them clean
   * with no commits in over two hours — and nothing prunes it, so a merged,
   * closed, upstream-deleted branch keeps naming its issue forever.
   *
   * WHY THAT IS NOT MERELY NOISY. Splitting those 38 by whether the history
   * signal also fired: for 34 it did, so the in-progress line was redundant
   * beside a correct answer. For FOUR — #2023, #1952, #1939, #1909, all closed
   * the same day — history found nothing, so the stale name was the SOLE reason
   * the tool answered BLOCKED. Those four are closed because their fixes
   * merged under subjects that do not name them (#1952's landed as `0a0ceb99`
   * under PR #1976), which is exactly the case the history parse cannot see. So
   * both signals failed together and the output was pure residue.
   *
   * Note the shape: this is the INVERSE of #1853's defect. There the recipe
   * said CLEAR on fixed work; here the tool says BLOCKED on finished work.
   * Both end in a wrong claim decision.
   *
   * THE FIX IS LIVENESS, not a closed-issue filter. Filtering on issue state
   * would reintroduce the staleness Rule 6 is built around ("the median time an
   * issue stays observably open is 17 seconds") and would make a deliberately
   * offline, non-racing signal depend on the GitHub API. Recency of work is
   * local, cheap, and is the thing actually being claimed.
   */
  const DAY = 24 * 60 * 60;
  const now = Math.floor(Date.now() / 1000);
  const ago = (minutes) => now - minutes * 60;

  it('exports a liveness filter, so this guard cannot pass vacuously', () => {
    expect(typeof liveInProgress).toBe('function');
  });

  it('keeps a branch with a recent commit', () => {
    const live = liveInProgress(
      [{ name: 'bug/issue-2052-x', lastCommit: ago(5), dirty: false }],
      now
    );
    expect(live.map((e) => e.name)).toEqual(['bug/issue-2052-x']);
  });

  it('drops a clean branch whose last commit is old — the measured case', () => {
    const live = liveInProgress(
      [{ name: 'bug/issue-1952-withholding-coercion', lastCommit: ago(600), dirty: false }],
      now
    );
    expect(live).toEqual([]);
  });

  it('KEEPS an old branch that has uncommitted work', () => {
    // A crashed agent's unpushed work is the single most important thing this
    // signal protects — recovering it is why the fleet reads this output at all.
    // Age alone must never discard it.
    const live = liveInProgress(
      [{ name: 'bug/issue-1952-x', lastCommit: ago(600), dirty: true }],
      now
    );
    expect(live.map((e) => e.name)).toEqual(['bug/issue-1952-x']);
  });

  it('keeps an entry whose liveness could not be determined', () => {
    // An unknown last-commit time (a bare worktree directory, an unreadable
    // ref) must not be silently treated as stale. Failing OPEN here is correct:
    // a false BLOCKED costs reading one line, a false CLEAR costs a duplicated
    // fix cycle — the same asymmetry #1853 records for its parse.
    const live = liveInProgress([{ name: 'odd-2052', lastCommit: null, dirty: false }], now);
    expect(live.map((e) => e.name)).toEqual(['odd-2052']);
  });

  it('treats the staleness threshold as hours, not days', () => {
    // Deliberately short. At ~36 merges/hour a branch idle for two hours is
    // residue, not work in flight; a day-long window would keep reporting the
    // whole day's finished work.
    const justInside = liveInProgress(
      [{ name: 'a-2052', lastCommit: ago(100), dirty: false }],
      now
    );
    const wellOutside = liveInProgress(
      [{ name: 'b-2052', lastCommit: ago(60 * 24), dirty: false }],
      now
    );
    expect(justInside).toHaveLength(1);
    expect(wellOutside).toHaveLength(0);
    expect(STALE_AFTER_SECONDS).toBeLessThan(DAY);
    expect(STALE_AFTER_SECONDS).toBeGreaterThan(30 * 60);
  });

  it('does not treat a future commit date as stale', () => {
    // Clock skew between the host and a worktree's committer date is real and
    // would otherwise compute a negative age.
    const live = liveInProgress([{ name: 'c-2052', lastCommit: now + 600, dirty: false }], now);
    expect(live).toHaveLength(1);
  });
});

describe('#2052 a stale namespace alone does not answer BLOCKED', () => {
  /**
   * The verdict change, separate from the filter. Before this, history and
   * namespace were collapsed into one BLOCKED, so residue could outvote an
   * empty history — which is precisely what happened for the four measured
   * issues. A name with no live work and no history is not a reason to refuse
   * to start; it is a reason to mention the name.
   */
  it('exports the verdict helper', () => {
    expect(typeof decideVerdict).toBe('function');
  });

  it('BLOCKS when history has a fix, regardless of namespace', () => {
    expect(decideVerdict({ fixes: ['abc123 fix: thing (#1)'], live: [], stale: [] }).exit)
      .toBe(1);
  });

  it('BLOCKS when work is genuinely live', () => {
    expect(decideVerdict({ fixes: [], live: [{ name: 'bug/issue-1-x' }], stale: [] }).exit)
      .toBe(1);
  });

  it('is CLEAR when the only evidence is a stale name — the four measured cases', () => {
    const verdict = decideVerdict({
      fixes: [],
      live: [],
      stale: [{ name: 'bug/issue-1952-withholding-coercion' }],
    });
    expect(verdict.exit).toBe(0);
  });

  it('still MENTIONS the stale names it declined to block on', () => {
    // Downgrading the verdict must not hide the evidence. A stale branch is
    // often where a crashed agent's context lives, and #1853's whole purpose is
    // to put that in front of the next agent — so it is reported, as a note
    // rather than as a refusal.
    const verdict = decideVerdict({
      fixes: [],
      live: [],
      stale: [{ name: 'bug/issue-1952-withholding-coercion' }],
    });
    expect(verdict.notes.join('\n')).toMatch(/1952-withholding-coercion/);
  });

  it('is CLEAR with no evidence at all', () => {
    expect(decideVerdict({ fixes: [], live: [], stale: [] }).exit).toBe(0);
  });

  it('emits no notes when there is nothing stale to mention', () => {
    expect(decideVerdict({ fixes: [], live: [], stale: [] }).notes).toEqual([]);
  });

  it('names the threshold in the note, so the reader can judge it', () => {
    // "stale" is a claim with a number behind it. Printing the number lets an
    // agent decide whether 2h is the right call for their situation instead of
    // trusting the verdict blindly.
    const verdict = decideVerdict({ fixes: [], live: [], stale: [{ name: 'x-1' }] });
    expect(verdict.notes.join('\n')).toMatch(/2h/);
  });
});

describe('#2052 the CLEAR line does not contradict its own notes', () => {
  /**
   * A CLEAR result can now coexist with stale names printed below it. The
   * original wording said "no local branch or worktree is named for it", which
   * would be false in exactly that case — self-contradicting output is how a
   * tool teaches agents to stop reading it, and this one exists to be read.
   */
  const fs = require('fs');
  const src = fs.readFileSync(
    path.resolve(__dirname, '../../../scripts/check-issue-claimed.js'),
    'utf8'
  );

  it('picks the namespace clause conditionally on stale names', () => {
    expect(src).toMatch(/stale\.length\s*\n?\s*\?/);
  });

  it('keeps the unconditional wording only for the genuinely-empty case', () => {
    // Both phrasings must still exist: the strong claim when nothing is named,
    // the weaker one when something is named but idle.
    expect(src).toContain('no local branch or worktree is named for it');
    expect(src).toContain('nothing is actively being worked on it');
  });
});
