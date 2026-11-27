/**
 * Issue #1966: safety properties of scripts/reap-merged-worktrees.sh.
 *
 * The script deletes directories, so the thing worth testing is not that it
 * reclaims space — it is that it REFUSES to touch work that is not finished.
 * Every test here constructs a real git repo with real worktrees in a temp
 * directory and runs the actual script against it. No mocks: a mocked
 * `git status` would prove nothing about a script whose entire job is reading
 * real git state.
 *
 * ============================================================================
 * THE TEST THAT MATTERS MOST, AND WHY IT EXISTS
 * ============================================================================
 *
 * The obvious rule for this script is "merged AND clean". That rule is unsafe,
 * and it was not caught by reasoning — it was caught by measurement. On the
 * first run, the script's own worktree, with an agent actively working in it,
 * was classified reapable:
 *
 *     git status --porcelain                  -> empty
 *     git merge-base --is-ancestor HEAD main  -> true
 *
 * because a worktree branched from main with no commits yet is byte-identical
 * in git state to one whose work is fully merged. So "merged + clean" means
 * "delete the agent who just started".
 *
 * `refuses a clean, merged, but RECENTLY TOUCHED worktree` is that case,
 * pinned. If someone removes the idle check as redundant, that test fails.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'reap-merged-worktrees.sh');

/** Run a command in `cwd`, returning stdout. Throws with stderr attached. */
const run = (cmd, args, cwd, env) => execFileSync(cmd, args, {
  cwd,
  encoding: 'utf8',
  env: { ...process.env, ...(env || {}) },
  stdio: ['ignore', 'pipe', 'pipe'],
});

/**
 * A real git repo with a real "remote" so `git fetch` and
 * `merge-base --is-ancestor` behave exactly as they do in the live clone.
 * The script fetches `saas-backend/main`, so the fixture names its remote
 * `saas-backend` rather than `origin`.
 */
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reap-1966-'));
  const upstream = path.join(root, 'upstream.git');
  const repo = path.join(root, 'clone');

  run('git', ['init', '--bare', '-b', 'main', upstream], root);
  run('git', ['clone', upstream, repo], root);
  run('git', ['config', 'user.email', 't@t.t'], repo);
  run('git', ['config', 'user.name', 'T'], repo);
  // The script resolves `saas-backend/main`.
  run('git', ['remote', 'rename', 'origin', 'saas-backend'], repo);

  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n');
  run('git', ['add', '-A'], repo);
  run('git', ['commit', '-m', 'base'], repo);
  run('git', ['push', 'saas-backend', 'main'], repo);
  run('git', ['fetch', 'saas-backend', 'main'], repo);

  return { root, repo, upstream };
}

/** Add a worktree on a new branch; optionally commit and merge it to main. */
function addWorktree(repo, name, { merged = false, detached = false } = {}) {
  const wt = path.join(repo, '..', 'wt-' + name);
  if (detached) {
    run('git', ['worktree', 'add', '--detach', wt, 'HEAD'], repo);
    return wt;
  }
  run('git', ['worktree', 'add', '-b', `bug/${name}`, wt, 'saas-backend/main'], repo);
  if (merged) {
    fs.writeFileSync(path.join(wt, `${name}.txt`), 'work\n');
    run('git', ['add', '-A'], wt);
    run('git', ['commit', '-m', `work on ${name}`], wt);
    // Push the branch into main so it becomes a genuine ancestor, then refresh
    // the remote ref the script reads.
    run('git', ['push', 'saas-backend', `HEAD:main`], wt);
    run('git', ['fetch', 'saas-backend', 'main'], repo);
  }
  return wt;
}

/**
 * Backdate everything the script reads for recency, so the worktree looks
 * idle. Uses `fs.utimesSync` with an explicit epoch rather than building a
 * `touch -t` string: my first version assembled the stamp by hand and the
 * backdating silently did not take, which made three tests fail for a reason
 * that had nothing to do with the script. An assertion at the end now proves
 * the helper worked, so a broken fixture can never again look like a broken
 * reaper.
 */
function makeIdle(repo, wt, minutes = 600) {
  const when = new Date(Date.now() - minutes * 60 * 1000);
  const gitDir = run('git', ['rev-parse', '--git-dir'], wt).trim();
  const abs = path.isAbsolute(gitDir) ? gitDir : path.join(wt, gitDir);

  // Must match newest_mtime's inputs exactly. `index` is NOT among them — the
  // script excludes it deliberately because `git status` rewrites it (see the
  // 'immune to our own inspection' describe block). Backdating a file the
  // script does not read, while missing one it does, is how this fixture first
  // made three passing behaviours look broken.
  const targets = [
    path.join(abs, 'HEAD'),
    path.join(abs, 'logs', 'HEAD'),
    path.join(abs, 'COMMIT_EDITMSG'),
    wt,
  ].filter((p) => fs.existsSync(p));

  for (const p of targets) fs.utimesSync(p, when, when);

  // Prove it: the script reads the NEWEST of these, so every one must be old.
  const newest = Math.max(...targets.map((p) => fs.statSync(p).mtimeMs));
  const ageMin = (Date.now() - newest) / 60000;
  if (ageMin < minutes * 0.9) {
    throw new Error(
      `makeIdle fixture failed: newest mtime is ${ageMin.toFixed(1)}min old, `
      + `expected ~${minutes}min. The test would measure the fixture, not the script.`
    );
  }
}

const reap = (repo, args = []) => run('bash', [SCRIPT, ...args], repo, { REPO: repo });

const parseCounts = (out) => {
  const num = (label) => {
    const m = new RegExp(`${label}\\s*:\\s*(\\d+)`).exec(out);
    return m ? Number(m[1]) : null;
  };
  return {
    examined: num('worktrees examined'),
    detached: num('skipped, detached HEAD'),
    dirty: num('skipped, dirty tree'),
    unmerged: num('skipped, branch unmerged'),
    recent: num('skipped, touched recently'),
    reapable: num('REAPABLE'),
  };
};

describe('#1966 worktree reaper safety', () => {
  const fixtures = [];
  const fixture = () => { const f = makeFixture(); fixtures.push(f); return f; };

  afterAll(() => {
    for (const f of fixtures) {
      try { fs.rmSync(f.root, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  it('is dry-run by default and removes nothing', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'done', { merged: true });
    makeIdle(repo, wt);

    const out = reap(repo);
    expect(parseCounts(out).reapable).toBe(1);
    expect(out).toContain('DRY RUN');
    // The whole point: it was eligible, and it is still there.
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('removes a merged, clean, idle worktree only with --apply', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'done', { merged: true });
    makeIdle(repo, wt);

    const out = reap(repo, ['--apply']);
    expect(out).toMatch(/removed 1 of 1/);
    expect(fs.existsSync(wt)).toBe(false);
    // The branch and its commit survive — only the directory went.
    const branches = run('git', ['branch', '--list', 'bug/done'], repo);
    expect(branches).toContain('bug/done');
  });

  /**
   * THE CASE THAT CAUGHT THIS SCRIPT'S OWN AUTHOR. See the file docblock.
   */
  it('refuses a clean, merged, but RECENTLY TOUCHED worktree', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'active', { merged: true });
    // Deliberately NOT backdated: this is an agent who just branched, or who
    // is between commits. Git state is indistinguishable from "finished".
    expect(run('git', ['status', '--porcelain'], wt).trim()).toBe('');

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.recent).toBe(1);
    expect(counts.reapable).toBe(0);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('refuses a worktree with UNTRACKED files', () => {
    // Untracked is the dangerous one: a new test file an agent has written but
    // not yet `git add`ed is exactly the work that must not be lost, and it is
    // invisible to a `git diff` based check.
    const { repo } = fixture();
    const wt = addWorktree(repo, 'untracked', { merged: true });
    fs.writeFileSync(path.join(wt, 'new-test.js'), 'describe("wip", () => {});\n');
    makeIdle(repo, wt);

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.dirty).toBe(1);
    expect(counts.reapable).toBe(0);
    expect(fs.existsSync(path.join(wt, 'new-test.js'))).toBe(true);
  });

  it('refuses a worktree with uncommitted MODIFICATIONS', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'modified', { merged: true });
    fs.appendFileSync(path.join(wt, 'README.md'), 'edited\n');
    makeIdle(repo, wt);

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.dirty).toBe(1);
    expect(counts.reapable).toBe(0);
    expect(fs.readFileSync(path.join(wt, 'README.md'), 'utf8')).toContain('edited');
  });

  it('refuses an UNMERGED branch, even when the tree is clean and idle', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'unmerged');
    fs.writeFileSync(path.join(wt, 'wip.txt'), 'committed but not merged\n');
    run('git', ['add', '-A'], wt);
    run('git', ['commit', '-m', 'wip'], wt);
    makeIdle(repo, wt);
    // Clean tree, idle — and the commit exists nowhere else.
    expect(run('git', ['status', '--porcelain'], wt).trim()).toBe('');

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.unmerged).toBe(1);
    expect(counts.reapable).toBe(0);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('refuses a DETACHED worktree, which has no branch to judge', () => {
    // 50 of the live clone's 221 are detached baselines. There is no branch
    // whose merged-ness can be tested, so the script must not infer that a
    // baseline checkout is disposable just because it has nothing to compare.
    const { repo } = fixture();
    const wt = addWorktree(repo, 'baseline', { detached: true });
    makeIdle(repo, wt);

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.detached).toBe(1);
    expect(counts.reapable).toBe(0);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('refuses a worktree with a rebase in progress', () => {
    // #1959 was hit mid-rebase, and a rebase leaves a clean-looking tree at
    // several points. Removing one there destroys the conflict resolution.
    const { repo } = fixture();
    const wt = addWorktree(repo, 'rebasing', { merged: true });
    const gitDir = run('git', ['rev-parse', '--git-dir'], wt).trim();
    const abs = path.isAbsolute(gitDir) ? gitDir : path.join(wt, gitDir);
    fs.mkdirSync(path.join(abs, 'rebase-merge'), { recursive: true });
    makeIdle(repo, wt);

    const counts = parseCounts(reap(repo, ['--apply']));
    expect(counts.reapable).toBe(0);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('never considers the primary clone itself', () => {
    const { repo } = fixture();
    addWorktree(repo, 'other', { merged: true });
    const out = reap(repo, ['--apply']);
    expect(out).not.toContain(repo + '\n');
    expect(fs.existsSync(path.join(repo, 'README.md'))).toBe(true);
  });

  it('refuses to run at all when the remote main cannot be fetched', () => {
    // Merged-ness judged against a stale local ref is the one way this script
    // could delete work that is not yet on main. If the fetch fails it must
    // refuse everything rather than fall back.
    const { repo, upstream } = fixture();
    const wt = addWorktree(repo, 'done', { merged: true });
    makeIdle(repo, wt);
    fs.rmSync(upstream, { recursive: true, force: true });

    let failed = false;
    let stderr = '';
    try {
      reap(repo, ['--apply']);
    } catch (e) {
      failed = true;
      stderr = String(e.stderr || '') + String(e.stdout || '');
    }
    expect(failed).toBe(true);
    expect(stderr).toMatch(/REFUSING/);
    expect(fs.existsSync(wt)).toBe(true);
  });

  it('--min-idle is honoured, so the window is tunable not hardcoded', () => {
    const { repo } = fixture();
    const wt = addWorktree(repo, 'tunable', { merged: true });
    makeIdle(repo, wt, 30); // 30 minutes idle

    // Default 120min window: too recent.
    expect(parseCounts(reap(repo)).reapable).toBe(0);
    // A 10min window: now eligible.
    expect(parseCounts(reap(repo, ['--min-idle', '10'])).reapable).toBe(1);
    expect(fs.existsSync(wt)).toBe(true); // still a dry run
  });

  it('reports every skip category so a zero result is explainable', () => {
    // A reaper that prints "REAPABLE: 0" and nothing else is indistinguishable
    // from a reaper that is broken — the #1082 lesson about a false clean
    // result. Each category must be separately visible.
    const { repo } = fixture();
    const a = addWorktree(repo, 'dirty-one', { merged: true });
    fs.writeFileSync(path.join(a, 'x.txt'), 'x\n');

    // `unmerged-one` must actually DIVERGE. A freshly-created branch with no
    // commits has main as its tip, so it is merged BY DEFINITION — my first
    // version of this fixture omitted the commit and then blamed the script
    // for correctly reporting it merged. Same trap as the recency case: "no
    // commits yet" and "fully merged" are the same git state.
    const b = addWorktree(repo, 'unmerged-one');
    fs.writeFileSync(path.join(b, 'wip.txt'), 'diverged\n');
    run('git', ['add', '-A'], b);
    run('git', ['commit', '-m', 'diverge'], b);

    const c = addWorktree(repo, 'detached-one', { detached: true });
    for (const w of [a, b, c]) makeIdle(repo, w);

    const counts = parseCounts(reap(repo));
    expect(counts.examined).toBe(3);
    expect(counts.dirty).toBe(1);
    expect(counts.unmerged).toBe(1);
    expect(counts.detached).toBe(1);
    expect(counts.reapable).toBe(0);
  });

  /**
   * THE SUBTLEST BUG THIS SUITE CAUGHT, pinned from both ends.
   *
   * `git status` REWRITES `.git/index` — it refreshes cached stat information
   * even when nothing has changed. The first version of the script included
   * the index in its recency sample, so its own condition-3 probe bumped the
   * index of every worktree it inspected. Effect: every candidate read as
   * "active 0min ago", the script reported REAPABLE: 0 forever, and that zero
   * looked like a correct and safe answer rather than a blind detector — the
   * #1082 false-clean-result shape, where a reassuring number is actually a
   * swallowed failure.
   */
  describe('the recency sample is immune to our own inspection', () => {
    it('git status really does rewrite .git/index (the premise)', () => {
      // Asserted rather than asserted-about, so this stays true of whatever
      // git version CI runs. If a future git stops doing this, this test goes
      // red and the exclusion in newest_mtime can be revisited deliberately.
      const { repo } = fixture();
      const wt = addWorktree(repo, 'premise', { merged: true });
      const gitDir = run('git', ['rev-parse', '--git-dir'], wt).trim();
      const abs = path.isAbsolute(gitDir) ? gitDir : path.join(wt, gitDir);
      const index = path.join(abs, 'index');

      const old = new Date(Date.now() - 600 * 60 * 1000);
      fs.utimesSync(index, old, old);
      const before = fs.statSync(index).mtimeMs;

      run('git', ['status', '--porcelain'], wt);

      expect(fs.statSync(index).mtimeMs).toBeGreaterThan(before);
    });

    it('an idle worktree stays idle even though the script runs git status on it', () => {
      // The consequence test: with the index excluded, a genuinely idle
      // worktree is still eligible after inspection. This is what makes the
      // reaper able to reap anything at all.
      const { repo } = fixture();
      const wt = addWorktree(repo, 'idle-survives', { merged: true });
      makeIdle(repo, wt);

      // Run it twice — the first run's git status would, under the old bug,
      // make the second run report it active.
      expect(parseCounts(reap(repo)).reapable).toBe(1);
      expect(parseCounts(reap(repo)).reapable).toBe(1);
      expect(fs.existsSync(wt)).toBe(true);
    });
  });

  it('the script exists, is executable, and is syntactically valid', () => {
    expect(fs.existsSync(SCRIPT)).toBe(true);
    // eslint-disable-next-line no-bitwise
    expect(fs.statSync(SCRIPT).mode & 0o111).toBeTruthy();
    run('bash', ['-n', SCRIPT], path.dirname(SCRIPT));
  });
});
