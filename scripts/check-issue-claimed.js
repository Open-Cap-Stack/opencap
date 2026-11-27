#!/usr/bin/env node
/**
 * Issue #1853 — is issue #NNN already fixed, or already being fixed?
 *
 * CLAUDE.md Critical Rule 6 (#1838, merged as 6c71df61) established the right
 * signal: the merged history, because it cannot be stale relative to the work —
 * it IS the merge. That reasoning is correct and is not re-litigated here. This
 * script implements the same check as a parse rather than a shell pattern, and
 * adds the one signal history structurally cannot carry.
 *
 * ── WHY NOT THE SHELL RECIPE ───────────────────────────────────────────────
 * The shipped recipe is:
 *
 *     git log --oneline saas-backend/main | grep -E "\(#NNN[ )]"
 *
 * BOTH halves of that pattern bite, and together they hide a comma group
 * ENTIRELY — not merely its middle entries:
 *
 *     c538df7d harden: announce a missing MERCURY_WEBHOOK_SECRET at startup (#947, #1062, #1336) (#1433)
 *
 *     #947  — leading `\(` matches, but `[ )]` does not: a COMMA follows.
 *     #1062 — `[ )]` would match, but no `(` precedes it.
 *     #1336 — same; no `(` precedes it.
 *     #1433 — matches. It is the PR number, not one of the issues fixed.
 *
 * So all three issues that commit closes return ZERO hits, and the single hit
 * it does produce is for an unrelated number. An agent following Rule 6 exactly
 * reads empty as "genuinely unfixed" and duplicates the work. (#1853 attributed
 * the gap to the trailing `[ )]` class and to the comma specifically; measured,
 * it is wider than that on both counts.)
 *
 * ── THE CONVENTION IS WIDER THAN ONE SPECIAL CASE ──────────────────────────
 * Enumerating every parenthetical group containing a `#` over the trailing 800
 * commits on main gives 1006 distinct groups, of which 28 are not a plain
 * `(#N)` / `(#N, #M)`. The real forms in use:
 *
 *     (#1764 item 3)            (#1771 part 2)        (#1623 follow-up)
 *     (#1512 instance 3)        (#1602, piece 3)      (#1512, 6th instance)
 *     (#1636 item 3 mirror)     (#806 delete half)    (#1650, emailTrackingService)
 *     (#849 #850 #852 #854 #856 #857 #858)            (#618 #619 #620)
 *     (issues #638-#646)        (issue #629)          (issues #624-#636)
 *     (closes #565, #564, #563) (closes #553, partial #566)
 *     (opencap-frontend#267)
 *
 * Space-separated lists, inclusive ranges, verb prefixes, and free-text
 * annotations are all real. Any rule enumerating these shapes is a list of
 * special cases that will be one short the next time someone types a subject —
 * which is #1853's own argument against patching `[ )]` to `[ ,)]`.
 *
 * ── SO THE RULE IS RECALL-FIRST, NOT SHAPE-MATCHING ────────────────────────
 * Extract EVERY bare `#NNN` appearing inside any parenthetical group of the
 * subject, expand `#A-#B` ranges, and exclude only refs qualified by a repo
 * slug (`opencap-frontend#267` is a different repository's issue 267).
 *
 * This is deliberately permissive, because the two error directions are not
 * remotely symmetric:
 *
 *   - FALSE NEGATIVE (missed fix) → the tool says CLEAR → a full duplicate fix
 *     cycle is burned. This is the failure #1838 measured twice and the only
 *     one this tool exists to prevent.
 *   - FALSE POSITIVE (prose citation read as a fix) → the tool says BLOCKED and
 *     PRINTS THE COMMIT SUBJECTS → the agent reads four lines and proceeds.
 *     Cost: seconds.
 *
 * A check whose failure mode is a green light is worse than no check. So when in
 * doubt this reports BLOCKED and shows its work. Restricting to parentheticals
 * is the one filter kept, because it is the convention's actual structure
 * rather than a guess about wording — it keeps `fix: raise the floor to 1853
 * rows (#1900)` from reporting #1853.
 *
 * Measured against the recipe over the trailing 800 commits: 1074 distinct
 * references found, of which 149 (13.9%) are invisible to the recipe.
 *
 * ── WHY NOT `git log --grep` ───────────────────────────────────────────────
 * Rule 6 is right and the measurement reproduces: `--grep "#1602"` matches the
 * commit BODY, where related issues are cited constantly, so it returns dozens
 * of commits against one real fix. An unreadable answer gets skipped, which is
 * worse than no answer. Subjects only.
 *
 * ── THE SECOND SIGNAL: BRANCHES AND WORKTREES ──────────────────────────────
 * History answers "already fixed". It cannot answer "already IN PROGRESS", and
 * at this merge rate that is a real category — #1842 collided with no history,
 * no claim comment, and an issue minutes old; the only thing that caught it was
 * `git checkout -b` refusing a name that already existed. The branch and
 * worktree namespace does not race, for the same reason history does not: it is
 * created by the act of starting work, not by an announcement about it.
 *
 *   | signal                      | catches             | races?               |
 *   |-----------------------------|---------------------|----------------------|
 *   | merged history              | already fixed       | no — it IS the merge |
 *   | branch/worktree namespace   | already in progress | no — exists from 2nd |
 *   | claim comment               | nothing concurrent  | yes (write-only)     |
 *   | `gh pr list --state open`   | nothing (17s window)| yes                  |
 *   | `state: OPEN`               | nothing             | yes                  |
 *
 * ── REMOTE RESOLUTION IS BY URL, NOT BY NAME ───────────────────────────────
 * This clone has two remotes pointing at DIFFERENT repositories: `origin` is
 * Open-Cap-Stack/opencap and `saas-backend` is the deployed one. Reading
 * `origin/main` would report every issue as unfixed — a false "go" on every
 * single query, which is the one failure mode this tool must not have. So the
 * remote is found by matching the repository slug in its URL.
 *
 * ── EXIT CODES: 0 clear / 1 blocked / 2 could-not-run ──────────────────────
 * `2` is deliberately not `0`: "I could not tell" must never be readable as
 * "clear".
 */

'use strict';

const { execFileSync } = require('child_process');

/** The repository whose merge history is authoritative. See header. */
const TARGET_SLUG = 'opencapstack-saas-backend';
const TARGET_BRANCH = 'main';

/** How far back to read. Covers well over a day at ~36 merges/hour (#1838). */
const HISTORY_DEPTH = 2000;

/**
 * Largest `#A-#B` range that is expanded. The real ones are ~12 wide
 * (`issues #624-#636`); a wildly larger span is far likelier to be two
 * unrelated numbers joined by a dash than a genuine range, and expanding it
 * would blanket-block hundreds of issues.
 */
const MAX_RANGE_SPAN = 200;

const EXIT_CLEAR = 0;
const EXIT_BLOCKED = 1;
const EXIT_CANNOT_RUN = 2;

/**
 * A bare issue reference: `#123` NOT preceded by a repo-slug character. The
 * negative class excludes word chars, `.`, `/` and `-`, which is what makes
 * `opencap-frontend#267` a different repository's issue rather than ours.
 */
const BARE_REF = /(^|[^\w./-])#(\d+)/g;

/** An inclusive range, as in `(issues #638-#646)`. Hyphen or en dash. */
const REF_RANGE = /#(\d+)\s*[-–]\s*#(\d+)/g;

/**
 * Issue numbers referenced by a commit SUBJECT.
 *
 * Only text inside parenthetical groups counts — that is the convention's
 * structure, and the one filter that keeps a bare number in prose from being
 * read as a reference. Within a group the parse is deliberately permissive;
 * see the header on why recall is worth more than precision here.
 *
 * @param {string} subject a commit subject, with no sha prefix
 * @returns {Set<string>} issue numbers as strings
 */
function refsInSubject(subject) {
  const found = new Set();
  for (const group of subject.match(/\(([^()]*)\)/g) || []) {
    const inner = group.slice(1, -1);
    if (!/#\d/.test(inner)) continue;

    for (const match of inner.matchAll(BARE_REF)) found.add(match[2]);

    for (const match of inner.matchAll(REF_RANGE)) {
      const from = Number(match[1]);
      const to = Number(match[2]);
      if (to > from && to - from <= MAX_RANGE_SPAN) {
        for (let n = from; n <= to; n += 1) found.add(String(n));
      }
    }
  }
  return found;
}

/** Strip the `--oneline` sha prefix, leaving the subject. */
function subjectOf(oneline) {
  return oneline.replace(/^[0-9a-f]{7,40}\s+/, '');
}

/**
 * Commits whose subject references this issue.
 * @param {string[]} onelines `git log --oneline` lines, newest first
 */
function findFixes(onelines, issueNumber) {
  const wanted = String(issueNumber);
  return onelines.filter((line) => refsInSubject(subjectOf(line)).has(wanted));
}

/**
 * Branch/worktree names that encode this issue number.
 *
 * Matches the documented naming convention (`bug/issue-1853-slug`) on a number
 * BOUNDARY, so issue 185 does not match `issue-1853`. Also matches worktree
 * directory names, which in practice carry the number as a suffix
 * (`claimcheck-1853`).
 */
function namesMentioningIssue(names, issueNumber) {
  const boundary = new RegExp(`(?:^|[^0-9])${issueNumber}(?:[^0-9]|$)`);
  return names.filter((name) => boundary.test(name));
}

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd: cwd || process.cwd(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * The remote name whose URL points at TARGET_SLUG. Returns null when absent —
 * the caller turns that into exit 2, never into a clear result.
 *
 * @param {(args: string[]) => string} runGit injected for testability
 */
function resolveTargetRemote(runGit) {
  const output = runGit(['remote', '-v']);
  // `/slug` or `/slug.git` at the end of the URL — not a substring of a longer
  // slug, so `opencap` does not match `opencapstack-saas-backend` or vice versa.
  const urlEnd = new RegExp(`/${TARGET_SLUG}(?:\\.git)?$`);
  for (const line of output.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const [name, url] = parts;
    if (urlEnd.test(url)) return name;
  }
  return null;
}

/** Local branch names, plus worktree directory basenames. */
function collectInProgressNames(runGit) {
  const names = [];
  for (const line of runGit(['branch', '--list', '--format=%(refname:short)']).split('\n')) {
    const name = line.trim();
    if (name) names.push(name);
  }
  for (const line of runGit(['worktree', 'list', '--porcelain']).split('\n')) {
    const match = /^worktree\s+(.*)$/.exec(line.trim());
    if (match) names.push(match[1].split('/').filter(Boolean).pop());
  }
  return names;
}

/**
 * Issue #2052: the liveness metadata for each matched name.
 *
 * Collected ONLY for the handful of names that already matched the issue
 * number, never for the whole namespace — on this host that is 226 worktrees
 * and ~900 branches, and shelling out per entry would make the common case
 * slow enough that agents skip the check, which is worse than a noisy signal.
 *
 * Every lookup is individually guarded. A branch whose ref cannot be read, or a
 * worktree path that no longer exists, yields `lastCommit: null`, which
 * `liveInProgress` deliberately treats as live — see its note on failing open.
 */
function describeLiveness(matches, runGit, worktreePaths) {
  return matches.map((name) => {
    let lastCommit = null;
    let dirty = false;

    try {
      const out = runGit(['log', '-1', '--format=%ct', name]).trim();
      if (/^\d+$/.test(out)) lastCommit = Number(out);
    } catch (_) {
      // Not a readable ref — a worktree basename rather than a branch, say.
    }

    const wt = worktreePaths.get(name);
    if (wt) {
      try {
        dirty = runGit(['-C', wt, 'status', '--porcelain']).trim().length > 0;
      } catch (_) {
        // Path gone or not a worktree any more; leave dirty false and let the
        // commit-time branch decide.
      }
      if (lastCommit === null) {
        try {
          const out = runGit(['-C', wt, 'log', '-1', '--format=%ct']).trim();
          if (/^\d+$/.test(out)) lastCommit = Number(out);
        } catch (_) {
          // Leave null: unknown, therefore treated as live.
        }
      }
    }

    return { name, lastCommit, dirty };
  });
}

/** Worktree basename -> absolute path, for the dirty check above. */
function worktreePathsByBasename(runGit) {
  const map = new Map();
  try {
    for (const line of runGit(['worktree', 'list', '--porcelain']).split('\n')) {
      const match = /^worktree\s+(.*)$/.exec(line.trim());
      if (match) {
        const full = match[1];
        map.set(full.split('/').filter(Boolean).pop(), full);
      }
    }
  } catch (_) {
    // Non-fatal: without paths every entry simply has dirty=false, and the
    // commit-time check still applies.
  }
  return map;
}

/**
 * Issue #2052: how long a clean branch may sit before it is residue, not work.
 *
 * TWO HOURS, deliberately short. At the fleet's observed ~36 merges/hour a
 * branch idle this long is finished work whose name nobody removed; a day-long
 * window would keep reporting the whole day's completed issues, which is the
 * state that made the signal fire on 38 of 40 closed issues.
 */
const STALE_AFTER_SECONDS = 2 * 60 * 60;

/**
 * Issue #2052: keep only the in-progress entries that show signs of LIFE.
 *
 * Measured before this existed: the namespace grows monotonically and nothing
 * prunes it, so 38 of the 40 most recently closed issues were still reported as
 * "in progress". For four of them the stale name was the only reason the tool
 * answered BLOCKED.
 *
 * LIVENESS, NOT ISSUE STATE. Filtering on whether the issue is closed would
 * reintroduce exactly the staleness Rule 6 is built around — an issue's
 * observable open time has a median of seconds — and would make a deliberately
 * offline, non-racing signal depend on the GitHub API. Recency of work is
 * local, free, and is the thing the signal actually claims.
 *
 * THREE WAYS AN ENTRY SURVIVES, and the second two are the important ones:
 *   - a recent commit: work is moving.
 *   - UNCOMMITTED CHANGES AT ANY AGE: a crashed agent's unpushed work is the
 *     single most valuable thing this signal surfaces, and age must never
 *     discard it.
 *   - an UNKNOWN last-commit time: fail open. A false BLOCKED costs reading one
 *     line; a false CLEAR costs a duplicated fix cycle. Same asymmetry #1853
 *     records for its parse.
 *
 * @param {{name: string, lastCommit: number|null, dirty: boolean}[]} entries
 * @param {number} nowSeconds injected so tests need no clock control
 */
function liveInProgress(entries, nowSeconds) {
  return entries.filter((entry) => {
    if (entry.dirty) return true;
    if (entry.lastCommit === null || entry.lastCommit === undefined) return true;
    // `Math.max(0, ...)` so clock skew between the host and a worktree's
    // committer date cannot produce a negative age and read as fresh-by-accident
    // — it reads as fresh on purpose, which is the fail-open direction.
    const age = Math.max(0, nowSeconds - entry.lastCommit);
    return age < STALE_AFTER_SECONDS;
  });
}

/**
 * Issue #2052: decide the verdict from the three kinds of evidence separately.
 *
 * Previously history and namespace were collapsed into one BLOCKED, so residue
 * could outvote an empty history — which is what happened for #2023, #1952,
 * #1939 and #1909: all closed, no referencing commit subject, and a stale
 * branch as the sole evidence.
 *
 * A stale name with no live work and no history is not a reason to refuse to
 * start. It IS worth printing, because a stale branch is often where a crashed
 * agent's context lives and putting that in front of the next agent is #1853's
 * whole purpose — so it becomes a NOTE on a clear result rather than a refusal.
 */
function decideVerdict({ fixes, live, stale }) {
  const notes = [];
  if (stale.length) {
    notes.push(
      `  not blocking on ${stale.length} stale name(s) — no commits in ` +
        `${Math.round(STALE_AFTER_SECONDS / 3600)}h and nothing uncommitted:`
    );
    stale.forEach((entry) => notes.push(`    ${entry.name}`));
    notes.push(
      '    Residue from finished work, most likely (#2052). Worth a look if you\n' +
        '    expected this issue to be untouched — it may hold a crashed run.'
    );
  }
  const blocked = fixes.length > 0 || live.length > 0;
  return { exit: blocked ? EXIT_BLOCKED : EXIT_CLEAR, notes };
}

function parseIssueArg(argv) {
  const raw = argv.find((arg) => /^#?\d+$/.test(arg));
  if (!raw) return null;
  return Number(raw.replace('#', ''));
}

function main(argv = process.argv.slice(2)) {
  const issueNumber = parseIssueArg(argv);
  if (!issueNumber) {
    console.error('usage: npm run check:issue -- NNN');
    console.error('  NNN is the issue number, with or without a leading #.');
    return process.exit(EXIT_CANNOT_RUN);
  }

  const runGit = (args) => git(args);

  let remote;
  try {
    remote = resolveTargetRemote(runGit);
  } catch (err) {
    console.error(`[check:issue] could not read git remotes: ${err.message}`);
    return process.exit(EXIT_CANNOT_RUN);
  }
  if (!remote) {
    console.error(
      `[check:issue] no remote points at ${TARGET_SLUG}.\n` +
        '  Resolved by URL on purpose: this clone has remotes for two different\n' +
        '  repositories, and reading the wrong one reports every issue as unfixed.'
    );
    return process.exit(EXIT_CANNOT_RUN);
  }

  try {
    runGit(['fetch', remote, TARGET_BRANCH, '--quiet']);
  } catch (err) {
    console.error(
      `[check:issue] could not fetch ${remote}/${TARGET_BRANCH}: ${err.message}\n` +
        '  Refusing to answer from a stale history — a stale answer is exactly\n' +
        '  the false "clear" this check exists to prevent.'
    );
    return process.exit(EXIT_CANNOT_RUN);
  }

  let onelines;
  try {
    onelines = runGit([
      'log',
      '--oneline',
      `-${HISTORY_DEPTH}`,
      `${remote}/${TARGET_BRANCH}`,
    ])
      .split('\n')
      .filter(Boolean);
  } catch (err) {
    console.error(`[check:issue] could not read history: ${err.message}`);
    return process.exit(EXIT_CANNOT_RUN);
  }

  const fixes = findFixes(onelines, issueNumber);

  // Issue #2052: match, then split by liveness. A name alone is no longer
  // evidence of work in progress — the namespace is never pruned, so after a
  // day of fleet work it names almost every finished issue too.
  let live = [];
  let stale = [];
  try {
    const matched = namesMentioningIssue(collectInProgressNames(runGit), issueNumber);
    const described = describeLiveness(matched, runGit, worktreePathsByBasename(runGit));
    live = liveInProgress(described, Math.floor(Date.now() / 1000));
    const liveNames = new Set(live.map((entry) => entry.name));
    stale = described.filter((entry) => !liveNames.has(entry.name));
  } catch (err) {
    // Non-fatal: history is the primary signal. Say so rather than imply clear.
    console.error(
      `[check:issue] note: could not enumerate branches/worktrees (${err.message}) — ` +
        'the in-progress signal is MISSING from the result below.'
    );
  }

  const verdict = decideVerdict({ fixes, live, stale });

  if (verdict.exit === EXIT_CLEAR) {
    // Issue #2052: the namespace clause is conditional, because a CLEAR result
    // can now coexist with stale names listed in the notes below. Claiming
    // "no local branch is named for it" while printing two of them is the kind
    // of self-contradicting output that teaches agents to stop reading it.
    const namespaceClause = stale.length
      ? 'and nothing is actively being worked on it'
      : 'and no local branch or worktree is named for it';
    console.log(
      `[check:issue] #${issueNumber}: CLEAR — no subject in the last ${onelines.length} ` +
        `commits on ${remote}/${TARGET_BRANCH} references it, ${namespaceClause}.`
    );
    verdict.notes.forEach((line) => console.log(line));
    console.log('  Run this again immediately before opening the PR (CLAUDE.md rule 6).');
    return process.exit(EXIT_CLEAR);
  }

  console.error(`[check:issue] #${issueNumber}: BLOCKED — read these before writing anything.\n`);
  if (fixes.length) {
    console.error(`  subjects on ${remote}/${TARGET_BRANCH} referencing it (${fixes.length}):`);
    fixes.forEach((line) => console.error(`    ${line}`));
    console.error(
      '    The parse is deliberately permissive, so check whether these CLOSE the\n' +
        '    issue or merely cite it — but read them, do not assume.\n'
    );
  }
  if (live.length) {
    console.error(`  in progress locally (${live.length}):`);
    live.forEach((entry) => console.error(`    ${entry.name}`));
    console.error(
      '    Named for the issue AND showing recent commits or uncommitted work,\n' +
        '    so someone is on it right now (#2052).\n'
    );
  }
  verdict.notes.forEach((line) => console.error(line));
  return process.exit(EXIT_BLOCKED);
}

if (require.main === module) {
  main();
}

module.exports = {
  refsInSubject,
  subjectOf,
  findFixes,
  namesMentioningIssue,
  resolveTargetRemote,
  collectInProgressNames,
  parseIssueArg,
  // Issue #2052
  liveInProgress,
  decideVerdict,
  STALE_AFTER_SECONDS,
  main,
  TARGET_SLUG,
  TARGET_BRANCH,
  MAX_RANGE_SPAN,
  EXIT_CLEAR,
  EXIT_BLOCKED,
  EXIT_CANNOT_RUN,
};
