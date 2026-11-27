#!/bin/bash
#
# Issue #1966 option 2: tell an agent the host is nearly full BEFORE its tools
# start failing, so the failure is one clear sentence instead of a cascade of
# errors that look like unrelated tooling flakiness.
#
# ============================================================================
# WHY A PREFLIGHT, WHEN `df` ALREADY EXISTS
# ============================================================================
#
# Because an agent that hits this cannot run `df`. #1966 measured the host at
# 210Mi free of 460Gi, and at that point EVERY Bash tool call fails — each one
# needs to write an output file first. So the diagnostic is unavailable exactly
# when it is needed, and what the agent sees instead is:
#
#     ENOSPC: no space left on device, open
#     '/private/tmp/claude-501/.../tasks/<id>.output'
#
# on an unrelated command (a `grep`, in #1966's case), and then the same on
# every command after it. The worse variant is:
#
#     <bash output unavailable: output file ... could not be read (ENOENT).
#      This usually means another Claude Code process in the same project
#      deleted it during startup cleanup.>
#
# which reads as a harmless startup race and is the same disk exhaustion. An
# agent that does not recognise either will conclude its tooling is broken.
#
# The point of running this FIRST is that it costs one command while commands
# still work.
#
# ============================================================================
# THE TRAP THIS SCRIPT EXISTS TO PREVENT, WHICH IS NOT THE DISK ITSELF
# ============================================================================
#
# #1966 recorded a TRANSIENT FALSE GIT STATE during the exhaustion: `git status`
# briefly reported ~40 tracked files under `coverage-migration/` as deleted.
# They were not. An agent that trusted that reading could have committed a large
# spurious deletion — and per CLAUDE.md #1251 the loss would be unattributable,
# looking to its owner exactly like a regression in their own diff.
#
# So the headline advice when this trips is not "free some space". It is
# DO NOT TRUST git status, and re-verify your own tree before committing.
#
# ============================================================================
# WHY THE THRESHOLD IS IN GIGABYTES AND NOT A PERCENTAGE
# ============================================================================
#
# A percentage is wrong for this failure. The host is 460Gi, so 95% full still
# leaves 23Gi — plenty — while 99.95% full is the 210Mi that halted the fleet.
# What breaks tooling is the ABSOLUTE remainder, because what fails is writing
# a small output file. The default floor is 5Gi: comfortably above the point
# where tool calls fail, and below any level at which an agent should be
# worrying about disk.
#
# ============================================================================
# THE APFS CAVEAT, WHICH CHANGES WHAT YOU SHOULD DO ABOUT IT
# ============================================================================
#
# #1966's recovery is the load-bearing detail and it is counter-intuitive:
# deleting ~550M of go-build and pip caches took the host from 210Mi free to
# 32Gi free. That is not arithmetic. `df` under-reports on APFS until a
# snapshot releases, so a small delete can free orders of magnitude more than
# its own size.
#
# The practical consequence, which this script prints rather than leaving to be
# rediscovered: do NOT conclude you must delete 30G of someone's work. Delete a
# few hundred MB of genuinely disposable cache, RE-CHECK, and you may be done.
#
# ============================================================================
# WHAT THIS DELIBERATELY DOES NOT DO
# ============================================================================
#
#   - delete anything, ever. It has no --apply and no --fix. Every suggestion
#     it prints is a command for a human or agent to run deliberately.
#     Housekeeping that reclaims space by removing another agent's worktree is
#     the one irreversible mistake available on this host, and #1966 is
#     explicit that it should not be done by whoever happens to notice.
#   - run on a hook or timer. Same reasoning as reap-merged-worktrees.sh: that
#     is a fleet-owner decision, not something to wire up quietly.
#   - fail the build. It exits non-zero so a caller CAN gate on it, but
#     nothing in this repo invokes it automatically; wiring it into a workflow
#     is an opt-in.

set -uo pipefail

MIN_FREE_GB="${MIN_FREE_GB:-5}"
CHECK_PATH="${CHECK_PATH:-/}"
QUIET=0

usage() {
  cat <<'USAGE'
Check whether this host has enough free disk for an agent to work, and say so
in one line before the tools start failing opaquely (#1966).

  --min-free GB   floor below which this reports a problem (default: 5)
  --path PATH     filesystem to check (default: /)
  --quiet         print nothing when healthy; still exits non-zero if not
  --help

Exit codes:
  0  healthy
  1  below the floor — act before continuing
  2  bad usage

Nothing is ever deleted by this script. It prints what to run; you decide.

Recommended first command of a session on a shared build host:
  bash scripts/disk-preflight.sh
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --min-free) MIN_FREE_GB="$2"; shift 2 ;;
    --path) CHECK_PATH="$2"; shift 2 ;;
    --quiet) QUIET=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

case "$MIN_FREE_GB" in
  ''|*[!0-9]*) echo "--min-free must be a whole number of GB, got: $MIN_FREE_GB" >&2; exit 2 ;;
esac

# `df -g` reports whole gibibytes on macOS/BSD; -P keeps the output on one line
# even for a long device name, which is what makes field 4 reliable.
avail_gb="$(df -Pg "$CHECK_PATH" 2>/dev/null | awk 'NR==2 {print $4}')"

if [ -z "${avail_gb:-}" ]; then
  # Not a silent pass. If the check itself cannot run, say so — a preflight
  # that fails open is worse than none, because it is believed.
  echo "[#1966] disk-preflight: could not read free space for '$CHECK_PATH'." >&2
  echo "        Run 'df -h $CHECK_PATH' directly before continuing." >&2
  exit 1
fi

if [ "$avail_gb" -ge "$MIN_FREE_GB" ]; then
  [ "$QUIET" -eq 1 ] || echo "[#1966] disk-preflight: ${avail_gb}Gi free on ${CHECK_PATH} (floor ${MIN_FREE_GB}Gi) — OK"
  exit 0
fi

# ---------------------------------------------------------------------------
# Below the floor. Everything from here is advice, in the order #1966 measured
# as safest-and-most-effective first.
# ---------------------------------------------------------------------------

cat >&2 <<EOF

========================================================================
[#1966] LOW DISK: ${avail_gb}Gi free on ${CHECK_PATH}, floor is ${MIN_FREE_GB}Gi
========================================================================

READ THIS BEFORE RUNNING ANY OTHER COMMAND.

1. DO NOT TRUST \`git status\` RIGHT NOW.
   #1966 measured a transient FALSE state during exhaustion: ~40 tracked
   files reported as deleted that were not. Committing that reading would
   be a large spurious deletion, and per CLAUDE.md #1251 the loss would
   look to its owner like a regression in their own diff.
   Re-check \`git status\`, and \`node --check\` anything you had edited,
   AFTER recovering space and before committing.

2. If your tools have started failing with ENOSPC or with
   "output file could not be read (ENOENT)", that is THIS, not flakiness
   and not another process racing you.

3. Recover space in this order. Stop and re-check after each step:

     npm cache clean --force
     rm -rf ~/Library/Caches/go-build ~/Library/Caches/pip
     df -h ${CHECK_PATH}

   Why re-check rather than continue: on APFS, \`df\` under-reports until a
   snapshot releases, so deleting a few hundred MB can free TENS of
   gigabytes. #1966 went from 210Mi free to 32Gi by deleting ~550M. Do not
   conclude you need to delete 30G of someone's work.

4. Only if still short, look at worktree sprawl (the dominant repo-side
   consumer at ~12-18G). There is a script for it, and it is DRY RUN by
   default:

     bash scripts/reap-merged-worktrees.sh            # shows candidates
     bash scripts/reap-merged-worktrees.sh --apply    # removes them

   It refuses anything dirty, detached, mid-rebase, unmerged against the
   fetched remote main, or touched in the last 2 hours. That last condition
   is the one that matters: a worktree an agent JUST created is
   byte-identical in git state to one whose work is fully merged, so
   "merged and clean" alone would delete a live agent.

5. NEVER \`rm -rf\` a worktree you do not own, and never \`git stash\`
   (CLAUDE.md #1251 — the stash stack is shared across worktrees).

EOF

exit 1
