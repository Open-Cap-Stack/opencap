#!/bin/bash
#
# Issue #1966: reap git worktrees whose work is finished, so the fleet does not
# halt on ENOSPC again.
#
# Context: the build host hit 210Mi free of 460Gi and EVERY agent's Bash began
# failing — at that point an agent cannot even run the commands to diagnose it,
# and the symptom presents as unrelated tooling flakiness. The dominant
# repo-side consumer was ~200 unreaped worktrees. Measured again while writing
# this: 221 worktrees, 13G, growing ~10/hour.
#
# ============================================================================
# THE ONE IRREVERSIBLE MISTAKE, AND THE MEASUREMENT THAT SHAPED THIS SCRIPT
# ============================================================================
#
# A worktree may hold another agent's uncommitted work. Deleting it destroys
# that work, and per CLAUDE.md #1251 the loss is unattributable — it looks to
# the owner exactly like a regression in their own diff.
#
# The obvious rule is "merged AND clean". THAT RULE IS NOT SAFE, and it is not
# a theoretical objection: when first measured, this script's own worktree —
# with an agent actively working in it — was classified reapable. A worktree
# branched from main with no commits yet is BYTE-IDENTICAL in git state to one
# whose work is fully merged:
#
#     git status --porcelain   -> empty          (nothing written yet)
#     git merge-base --is-ancestor HEAD main -> true   (tip IS main)
#
# So "merged + clean" means "delete the agent who just started". The recency
# condition below is what separates those two, and the measurement says it
# discriminates sharply rather than being a guess:
#
#     0,0,0,1,2,3,5 min   <- 7 live agents (including this script's author)
#     19, 23 min          <- recently finished
#     211+ min            <- the stale cluster
#
# ============================================================================
# CONDITIONS — ALL must hold, and the default is to do nothing
# ============================================================================
#
#   1. The worktree is not the primary clone.
#   2. It is on a BRANCH, not detached. A detached worktree (baseline-*,
#      qa-verify-*) has no branch whose merged-ness can be tested, and this
#      script will not infer that a baseline checkout is disposable just
#      because it has nothing to compare. 50 of 221 are detached and ALL are
#      skipped.
#   3. `git status --porcelain` is completely empty — staged, unstaged AND
#      untracked. Untracked matters: a new test file an agent has not yet
#      added is exactly the work that must not be lost.
#   4. No in-progress operation: rebase-merge, rebase-apply, MERGE_HEAD,
#      CHERRY_PICK_HEAD, BISECT_LOG.
#   5. The branch is an ancestor of the REMOTE main (`saas-backend/main`),
#      fetched fresh. A local `main` ref can be hours stale, which would call
#      an unmerged branch merged.
#   6. Nothing in it has been touched for at least --min-idle minutes
#      (default 120). Measured from the newest mtime of .git/HEAD,
#      .git/logs/HEAD, .git/COMMIT_EDITMSG and the working tree itself —
#      NOT .git/index, for the reason documented at newest_mtime.
#
# DRY RUN IS THE DEFAULT. `--apply` is required to delete anything, and even
# then this uses `git worktree remove` (which refuses a dirty tree on its own,
# a second independent check) rather than `rm -rf`.
#
# What this deliberately does NOT do:
#   - run on a hook or timer. A background process deleting directories while
#     20 agents work is a worse failure than a full disk, and that is a
#     fleet-owner decision, not something to wire up quietly.
#   - touch caches. Already measured by others on #1966/#1959:
#     `npm cache clean --force` reclaimed ~30Gi, and the APFS snapshot effect
#     means a few hundred MB of cache deletion can free orders of magnitude
#     more than its own size. Do that FIRST, before considering worktrees.
#   - delete a branch. Only the worktree directory and its registration go;
#     the branch and all its commits remain in the clone.

set -uo pipefail

REPO="${REPO:-/Users/aideveloper/opencapstack}"
REMOTE_MAIN="${REMOTE_MAIN:-saas-backend/main}"
MIN_IDLE_MIN=120
APPLY=0
VERBOSE=0

usage() {
  cat <<USAGE
Reap git worktrees whose branch is merged, tree is clean, and which no agent
has touched recently.

  --apply              actually remove them (default: dry run, prints only)
  --min-idle MINUTES   how long untouched before eligible (default: 120)
  --verbose            explain the verdict for every worktree, not just the
                       reapable ones
  --help

Safe order of operations when the host is full (#1966, #1959):
  1. npm cache clean --force          <- biggest win, zero work destroyed
  2. rm -rf ~/Library/Caches/go-build ~/Library/Caches/pip
  3. re-check df; the APFS snapshot effect means you may already be done
  4. only then consider this script
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --min-idle) MIN_IDLE_MIN="$2"; shift 2 ;;
    --verbose) VERBOSE=1; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

cd "$REPO" || { echo "cannot cd to $REPO" >&2; exit 1; }

# Resolve through symlinks before comparing paths. On macOS `/tmp` is a symlink
# to `/private/tmp`, so `git worktree list` reports the resolved path while
# `$REPO` may hold the unresolved one — and the "is this the primary clone?"
# comparison below then FAILS TO MATCH, which would make the main clone itself
# a reaping candidate. Found by the safety test, not by reading: the fixture
# reported `worktrees examined: 2` for a one-worktree repo.
REPO="$(cd "$REPO" && pwd -P)"

# Condition 5 depends on a FRESH remote ref. A stale local ref would call an
# unmerged branch merged, which is the one way this script could delete work
# that is not yet on main.
if ! git fetch "${REMOTE_MAIN%%/*}" "${REMOTE_MAIN#*/}" --quiet 2>/dev/null; then
  echo "REFUSING: could not fetch $REMOTE_MAIN. Merged-ness cannot be judged" >&2
  echo "against a possibly-stale local ref, so nothing is eligible." >&2
  exit 1
fi
if ! git rev-parse --verify --quiet "$REMOTE_MAIN" >/dev/null; then
  echo "REFUSING: $REMOTE_MAIN does not resolve." >&2
  exit 1
fi

NOW=$(date +%s)
IDLE_SECS=$(( MIN_IDLE_MIN * 60 ))

newest_mtime() {
  # The newest mtime among the places real agent activity shows up.
  #
  # `.git/index` IS DELIBERATELY EXCLUDED, and this is the subtlest bug the
  # safety suite caught. `git status` REWRITES the index — it refreshes cached
  # stat information even when nothing changed. Measured directly:
  #
  #     touch -t <10h ago> .git/index   -> mtime 1795746180
  #     git status --porcelain          -> mtime 1795782233  (now)
  #
  # So this script's own condition-3 probe bumps the index of every worktree it
  # inspects. Including the index here would make the reaper PERMANENTLY
  # BLIND: every candidate would read as "active 0min ago", it would report
  # REAPABLE: 0 forever, and that zero would look like a correct, safe answer
  # rather than a broken detector — the #1082 false-clean-result shape.
  #
  # `logs/HEAD` is the reliable positive signal instead: git appends to it on
  # every commit, checkout, reset, merge and rebase, and never rewrites it for
  # a read. The working tree's own mtime catches an edit that has not yet
  # reached git at all.
  local wt="$1" gd newest=0 m f
  gd=$(git -C "$wt" rev-parse --git-dir 2>/dev/null) || { echo 0; return; }
  for f in "$gd/HEAD" "$gd/logs/HEAD" "$gd/COMMIT_EDITMSG" "$wt"; do
    [ -e "$f" ] || continue
    m=$(stat -f %m "$f" 2>/dev/null) || continue
    [ "$m" -gt "$newest" ] && newest=$m
  done
  echo "$newest"
}

in_progress() {
  local wt="$1" gd f
  gd=$(git -C "$wt" rev-parse --git-dir 2>/dev/null) || return 0
  for f in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD BISECT_LOG; do
    [ -e "$gd/$f" ] && return 0
  done
  return 1
}

REAPABLE=()
declare -i n_total=0 n_detached=0 n_dirty=0 n_inprog=0 n_unmerged=0 n_recent=0

# `--porcelain` so a path containing whitespace cannot split a field.
while IFS= read -r line; do
  case "$line" in
    worktree\ *) WT="${line#worktree }"; BR=""; DETACHED=0 ;;
    branch\ *)   BR="${line#branch }" ;;
    detached)    DETACHED=1 ;;
    "")
      [ -z "${WT:-}" ] && continue
      [ "$WT" = "$REPO" ] && { WT=""; continue; }
      [ -d "$WT" ] || { WT=""; continue; }
      n_total+=1

      if [ "${DETACHED:-0}" = "1" ] || [ -z "$BR" ]; then
        n_detached+=1
        [ "$VERBOSE" = "1" ] && echo "skip  detached            $WT"
        WT=""; continue
      fi

      # Recency is sampled FIRST, before any git command runs against this
      # worktree. Belt and braces for the index-rewrite problem documented in
      # newest_mtime: even if some future git read touches a file this check
      # reads, sampling before we inspect means we observe the agent's own
      # last activity rather than our own.
      mt=$(newest_mtime "$WT")

      if in_progress "$WT"; then
        n_inprog+=1
        [ "$VERBOSE" = "1" ] && echo "skip  operation in progress $WT"
        WT=""; continue
      fi

      if [ -n "$(git -C "$WT" status --porcelain 2>/dev/null)" ]; then
        n_dirty+=1
        [ "$VERBOSE" = "1" ] && echo "skip  dirty tree          $WT"
        WT=""; continue
      fi

      if ! git merge-base --is-ancestor "$BR" "$REMOTE_MAIN" 2>/dev/null; then
        n_unmerged+=1
        [ "$VERBOSE" = "1" ] && echo "skip  not merged          $WT  (${BR#refs/heads/})"
        WT=""; continue
      fi

      age=$(( (NOW - mt) / 60 ))
      if [ "$mt" = "0" ] || [ $(( NOW - mt )) -lt "$IDLE_SECS" ]; then
        n_recent+=1
        # This is the branch that would have deleted this script's own author.
        [ "$VERBOSE" = "1" ] && echo "skip  active ${age}min ago     $WT  (${BR#refs/heads/})"
        WT=""; continue
      fi

      REAPABLE+=("$WT|${BR#refs/heads/}|$age")
      WT=""
      ;;
  esac
done < <(git worktree list --porcelain; echo "")

echo "worktrees examined         : $n_total"
echo "  skipped, detached HEAD   : $n_detached"
echo "  skipped, dirty tree      : $n_dirty"
echo "  skipped, op in progress  : $n_inprog"
echo "  skipped, branch unmerged : $n_unmerged"
echo "  skipped, touched recently: $n_recent  (< ${MIN_IDLE_MIN}min)"
echo "  REAPABLE                 : ${#REAPABLE[@]}"
echo

if [ "${#REAPABLE[@]}" -eq 0 ]; then
  echo "Nothing to reap."
  exit 0
fi

for entry in "${REAPABLE[@]}"; do
  IFS='|' read -r wt br age <<<"$entry"
  sz=$(du -sh "$wt" 2>/dev/null | cut -f1)
  printf '  %-6s idle %5smin  %s  (%s)\n' "${sz:-?}" "$age" "$wt" "$br"
done
echo

if [ "$APPLY" != "1" ]; then
  echo "DRY RUN — nothing removed. Re-run with --apply to remove the above."
  echo "The branches and their commits are kept either way; only the"
  echo "directories and their worktree registrations go."
  exit 0
fi

# `declare -i` so `removed+=1` ARITHMETIC-adds. Without it, `+=` on a plain
# shell variable CONCATENATES: the first success printed "removed 01 of 1".
# Caught by the safety suite asserting the summary line, which is the only
# reason a cosmetic-looking bug in the one line an operator reads got found.
declare -i removed=0
for entry in "${REAPABLE[@]}"; do
  IFS='|' read -r wt br age <<<"$entry"
  # `git worktree remove` without --force refuses a dirty or locked tree. That
  # is a SECOND, independent check against the status probe above: if anything
  # changed in the seconds since, git declines and this script does not retry.
  if git worktree remove "$wt" 2>/dev/null; then
    echo "removed  $wt  ($br)"
    removed+=1
  else
    echo "KEPT     $wt  — git declined; left in place deliberately" >&2
  fi
done

echo
echo "removed $removed of ${#REAPABLE[@]}"
git worktree prune
df -h / | tail -1
