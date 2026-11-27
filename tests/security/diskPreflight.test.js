'use strict';

/**
 * Issue #1966 option 2 — a disk preflight, and the tests that keep it honest.
 *
 * ================================================================
 * WHY THIS SUITE IS ADVERSARIAL RATHER THAN CONFIRMATORY
 * ================================================================
 *
 * A preflight that fails OPEN is worse than no preflight, because it is
 * believed. If the threshold comparison is inverted, or `df` parsing silently
 * yields an empty string that compares as "fine", the script prints "OK" on a
 * host that is about to halt the fleet — and the agent then spends its session
 * diagnosing phantom tooling flakiness, which is exactly the #1966 failure
 * this is meant to prevent.
 *
 * So every test below drives the real script as a subprocess and asserts on
 * its exit code, not on a reimplementation of its logic. The floor is forced
 * from outside (`--min-free`) so both sides of the comparison are exercised on
 * whatever host this runs on, rather than only the branch that happens to
 * match current free space.
 *
 * ================================================================
 * THE POSITIVE CONTROL THAT MATTERS
 * ================================================================
 *
 * Per the detector discipline on #1906/#1852: a check has told you nothing
 * until it has been seen to FAIL on a case known to be bad. A preflight run on
 * a healthy host passes trivially and proves nothing.
 *
 * `--min-free` with an absurd floor manufactures the unhealthy case on any
 * host: no disk is filled, no state is mutated, and the script must take its
 * low-disk branch. That is the control.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'disk-preflight.sh');

/** Run the script, returning { status, stdout, stderr } without throwing. */
function run(args = []) {
  try {
    const stdout = execFileSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status,
      stdout: err.stdout || '',
      stderr: err.stderr || '',
    };
  }
}

describe('#1966 the preflight script exists and is executable', () => {
  test('it is present and carries the executable bit', () => {
    // Shipped non-executable, the documented `bash scripts/disk-preflight.sh`
    // still works, but a bare `./scripts/disk-preflight.sh` would not — and the
    // difference would only surface when someone is already in trouble.
    const st = fs.statSync(SCRIPT);
    expect(st.isFile()).toBe(true);
    // eslint-disable-next-line no-bitwise
    expect(st.mode & 0o111).toBeGreaterThan(0);
  });

  test('--help explains itself and exits 0', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/--min-free/);
    expect(r.stdout).toMatch(/Exit codes/);
    // The no-delete promise is part of the contract, not just a comment.
    expect(r.stdout).toMatch(/Nothing is ever deleted/i);
  });
});

describe('#1966 the healthy path', () => {
  test('a floor of 1Gi passes on any host that can run this suite', () => {
    // If jest can write its own output, there is at least 1Gi free. This is
    // the weakest safe assumption available, chosen so the test is not itself
    // flaky on a host under pressure.
    const r = run(['--min-free', '1']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/free on .* — OK/);
  });

  test('--quiet prints nothing when healthy, so it is usable as a gate', () => {
    const r = run(['--min-free', '1', '--quiet']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });
});

describe('#1966 the positive control: it must actually trip', () => {
  /**
   * The whole value of the script is this branch. Forced via an absurd floor
   * rather than by filling the disk, so the control is free of side effects.
   */
  const tripped = () => run(['--min-free', '999999']);

  test('it exits non-zero below the floor, so a caller can gate on it', () => {
    expect(tripped().status).toBe(1);
  });

  test('it names the issue and reports both numbers', () => {
    const { stderr } = tripped();
    expect(stderr).toMatch(/#1966/);
    expect(stderr).toMatch(/LOW DISK/);
    expect(stderr).toMatch(/floor is 999999Gi/);
  });

  test('the FIRST advice is to distrust git status, not to free space', () => {
    // #1966's sharpest finding is not the disk — it is the transient false
    // `git status` showing ~40 tracked files as deleted. An agent that frees
    // space and then commits a stale reading has done the irreversible damage
    // the preflight existed to prevent, so the ordering here is load-bearing.
    const { stderr } = tripped();

    const distrust = stderr.indexOf('DO NOT TRUST');
    const recover = stderr.indexOf('npm cache clean');

    expect(distrust).toBeGreaterThan(-1);
    expect(recover).toBeGreaterThan(-1);
    expect(distrust).toBeLessThan(recover);
  });

  test('it teaches the ENOSPC and ENOENT symptoms by name', () => {
    // Both are how this presents. The ENOENT variant is the dangerous one —
    // it reads as a benign startup race.
    const { stderr } = tripped();
    expect(stderr).toMatch(/ENOSPC/);
    expect(stderr).toMatch(/ENOENT/);
  });

  test('it warns against concluding that 30G must be deleted (the APFS effect)', () => {
    // Without this, the rational response to "210Mi free" is to delete
    // something huge, i.e. another agent's work. #1966 recovered 32Gi by
    // deleting 550M.
    const { stderr } = tripped();
    expect(stderr).toMatch(/under-report/i);
    expect(stderr).toMatch(/210Mi free to 32Gi/);
  });

  test('it points at the reaper and states that it is dry-run by default', () => {
    const { stderr } = tripped();
    expect(stderr).toMatch(/reap-merged-worktrees\.sh/);
    expect(stderr).toMatch(/DRY RUN|dry run/i);
  });

  test('it repeats the two never-do rules, since this is when they are broken', () => {
    const { stderr } = tripped();
    expect(stderr).toMatch(/NEVER `rm -rf` a worktree you do not own/);
    expect(stderr).toMatch(/git stash/);
  });
});

describe('#1966 it fails CLOSED, not open', () => {
  test('an unreadable path reports a problem rather than passing', () => {
    // The dangerous bug in a preflight is a parse that yields '' and compares
    // as healthy. An absent path exercises exactly that code path.
    const r = run(['--path', '/nonexistent-path-for-1966-test']);

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/could not read free space/);
    // And it must tell the reader how to check manually, because the automated
    // check is the thing that just failed.
    expect(r.stderr).toMatch(/df -h/);
  });

  test.each([
    ['not-a-number'],
    ['5.5'],
    ['-1'],
  ])('a non-integer floor (%s) is rejected as usage, not treated as 0', (bad) => {
    // Were this coerced to 0, every host would pass forever and the preflight
    // would be silently vacuous — the same "guard that checks nothing" shape
    // #1355's own guard fails loudly about.
    const r = run(['--min-free', bad]);
    expect(r.status).toBe(2);
  });

  test('an unknown argument is rejected rather than ignored', () => {
    const r = run(['--apply']);

    // `--apply` specifically: an agent in trouble may reach for it by analogy
    // with the reaper. It must not silently no-op, because the reader would
    // then believe space had been reclaimed.
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/unknown argument/);
  });
});

describe('#1966 both scripts are DISCOVERABLE, which was its own defect', () => {
  /**
   * `scripts/reap-merged-worktrees.sh` already existed when I picked this up —
   * carefully written, correctly conservative, and referenced by NOTHING. No
   * doc, no package script, no CLAUDE.md entry. A tool nobody can find does not
   * prevent the outage it was built for, so discoverability is part of the fix
   * rather than a nicety, and it is pinned here so a future doc tidy-up cannot
   * quietly undo it.
   */
  const claudeMd = fs.readFileSync(
    path.join(__dirname, '..', '..', 'CLAUDE.md'),
    'utf8'
  );

  test.each([
    ['scripts/disk-preflight.sh'],
    ['scripts/reap-merged-worktrees.sh'],
  ])('CLAUDE.md names %s', (script) => {
    expect(claudeMd).toContain(script);
  });

  test('CLAUDE.md teaches the symptom, not just the remedy', () => {
    // The symptom is the hard part: an agent seeing ENOSPC on a `grep` has no
    // reason to suspect disk, and the ENOENT variant actively misdirects.
    expect(claudeMd).toMatch(/ENOSPC/);
    expect(claudeMd).toMatch(/ENOENT/);
  });

  test('CLAUDE.md carries both counter-intuitive warnings', () => {
    // Without these two, the rational response to a full disk is to trust
    // `git status` and delete something large — i.e. both available
    // irreversible mistakes.
    expect(claudeMd).toMatch(/Do not trust `git status`/i);
    expect(claudeMd).toMatch(/210Mi to \*\*32Gi\*\*|210Mi to 32Gi/);
  });

  test('CLAUDE.md explains why "merged and clean" is not a safe reaping rule', () => {
    // The single most likely way someone destroys another agent's work here is
    // by reimplementing the reaper without the recency condition.
    expect(claudeMd).toMatch(/byte-identical/i);
  });
});

describe('#1966 the script cannot delete anything', () => {
  test('it contains no destructive command', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');

    // Split the source from its heredoc ADVICE, which legitimately mentions
    // `rm -rf` and `npm cache clean` as commands for a human to run. What must
    // not exist is an executable one.
    const executable = src
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .filter((line) => !/^\s{5}/.test(line)) // indented advice inside heredocs
      .join('\n');

    expect(executable).not.toMatch(/^\s*rm\s/m);
    expect(executable).not.toMatch(/^\s*git\s+worktree\s+remove/m);
    expect(executable).not.toMatch(/^\s*npm\s+cache\s+clean/m);
  });

  test('it offers no --apply or --fix flag', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');

    // Asserted on the argument parser rather than the whole file, since the
    // advice text names the reaper's own --apply.
    const parser = src.slice(src.indexOf('while [ $# -gt 0 ]'), src.indexOf('case "$MIN_FREE_GB"'));
    expect(parser).not.toMatch(/--apply\)/);
    expect(parser).not.toMatch(/--fix\)/);
  });
});
