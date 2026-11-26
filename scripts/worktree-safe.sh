#!/usr/bin/env bash
#
# worktree-safe.sh — stash-free alternatives for parallel worktree agents.
#
# Issue #1251. A git worktree isolates the working tree and index, but NOT the
# stash stack: that lives in the clone (.git/refs/stash) and is shared by every
# worktree. So `git stash` in one worktree pushes onto the stack another pops
# from, and a `pop` can apply a different agent's branch into your tree while
# wiping your own uncommitted work.
#
# The failure is nasty because the foreign changes produce test failures that
# look exactly like a regression from YOUR change — and bisecting your own diff
# cannot find the cause, because the cause is not in your diff.
#
# This script wraps the two operations agents actually reach for `git stash` to
# do, neither of which needs it.
#
# Usage:
#   scripts/worktree-safe.sh snapshot <file>...   save files aside
#   scripts/worktree-safe.sh restore  <file>...   put them back (syntax-checked)
#   scripts/worktree-safe.sh diff     <file>...   show snapshot vs working tree
#   scripts/worktree-safe.sh baseline [dir]       detached worktree on upstream main
#   scripts/worktree-safe.sh check                report shared-stash risk
#
# Typical non-vacuity check (confirm your tests fail against the old code):
#
#   scripts/worktree-safe.sh snapshot services/foo.js
#   git show HEAD:services/foo.js > services/foo.js
#   npx jest tests/security/foo.test.js          # expect FAILURES
#   scripts/worktree-safe.sh restore services/foo.js

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
# Keyed by worktree path, so two agents running this concurrently in different
# worktrees never collide in the snapshot area.
WT_KEY="$(printf '%s' "$REPO_ROOT" | shasum | cut -c1-12)"
SNAP_DIR="${TMPDIR:-/tmp}/worktree-safe-$WT_KEY"

die() { printf 'worktree-safe: %s\n' "$*" >&2; exit 1; }
info() { printf 'worktree-safe: %s\n' "$*"; }

# A reverted-then-restored JS file that got truncated yields `Tests: 0 total`,
# which at a glance is indistinguishable from a clean pass. Catch it here rather
# than letting it be misread as evidence.
syntax_check() {
  local f="$1"
  case "$f" in
    *.js|*.cjs|*.mjs)
      if ! node --check "$f" 2>/dev/null; then
        die "RESTORED FILE IS SYNTACTICALLY INVALID: $f
     Do not trust any test result from this tree. Recover with:
       git checkout -- '$f'   (discards local changes to it)"
      fi
      ;;
    *.json)
      node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" 2>/dev/null \
        || die "RESTORED FILE IS INVALID JSON: $f"
      ;;
  esac
}

cmd_snapshot() {
  [ "$#" -gt 0 ] || die "snapshot needs at least one file"
  mkdir -p "$SNAP_DIR"
  for f in "$@"; do
    [ -f "$f" ] || die "not a file: $f"
    local rel dest
    rel="$(python3 -c "import os,sys; print(os.path.relpath(os.path.abspath(sys.argv[1]), sys.argv[2]))" "$f" "$REPO_ROOT")"
    case "$rel" in ../*) die "refusing to snapshot outside the repo: $f";; esac
    dest="$SNAP_DIR/$rel"
    mkdir -p "$(dirname "$dest")"
    cp "$f" "$dest"
    info "saved $rel"
  done
  info "snapshot area: $SNAP_DIR"
}

cmd_restore() {
  [ "$#" -gt 0 ] || die "restore needs at least one file"
  for f in "$@"; do
    local rel src
    rel="$(python3 -c "import os,sys; print(os.path.relpath(os.path.abspath(sys.argv[1]), sys.argv[2]))" "$f" "$REPO_ROOT")"
    src="$SNAP_DIR/$rel"
    [ -f "$src" ] || die "no snapshot for $rel (did you run 'snapshot' first?)"
    cp "$src" "$f"
    syntax_check "$f"
    info "restored $rel (syntax OK)"
  done
  info "verify with: git diff --stat"
}

cmd_diff() {
  [ "$#" -gt 0 ] || die "diff needs at least one file"
  local rc=0
  for f in "$@"; do
    local rel src
    rel="$(python3 -c "import os,sys; print(os.path.relpath(os.path.abspath(sys.argv[1]), sys.argv[2]))" "$f" "$REPO_ROOT")"
    src="$SNAP_DIR/$rel"
    [ -f "$src" ] || die "no snapshot for $rel"
    diff -u "$src" "$f" || rc=1
  done
  return $rc
}

# A separate detached worktree on upstream main is a more honest baseline than
# reverting in place: it is main as-is, rather than your tree minus your changes.
cmd_baseline() {
  local dir="${1:-${TMPDIR:-/tmp}/worktree-safe-baseline-$WT_KEY}"
  local remote ref
  # Prefer the remote this repo actually deploys from.
  if git rev-parse --verify --quiet saas-backend/main >/dev/null; then
    remote=saas-backend
  else
    remote=origin
  fi
  ref="$remote/main"
  info "fetching $ref"
  git fetch "$remote" main --quiet || info "fetch failed (race?) — using the ref already on disk"

  [ -e "$dir" ] && die "$dir already exists; remove it first:
     git worktree remove --force '$dir'"

  git worktree add --detach "$dir" "$ref" >/dev/null
  # Tests need deps; symlinking beats a multi-minute install per baseline.
  if [ -d "$REPO_ROOT/node_modules" ] && [ ! -e "$dir/node_modules" ]; then
    ln -s "$REPO_ROOT/node_modules" "$dir/node_modules"
    info "linked node_modules"
  fi
  info "baseline ready at $dir ($(git -C "$dir" rev-parse --short HEAD))"
  info "run your suite there, then: git worktree remove --force '$dir'"
}

cmd_check() {
  local wt_count stash_count
  wt_count="$(git worktree list | wc -l | tr -d ' ')"
  stash_count="$(git stash list | wc -l | tr -d ' ')"

  info "worktrees sharing this clone: $wt_count"
  info "entries on the SHARED stash stack: $stash_count"

  if [ "$stash_count" -gt 0 ]; then
    printf '\n  The stash stack is shared across all %s worktrees. These entries\n' "$wt_count"
    printf '  belong to other agents — do NOT pop, drop, or clear them:\n\n'
    git stash list | sed 's/^/    /'
  fi

  if [ "$wt_count" -gt 1 ]; then
    printf '\n'
    info "VERDICT: multiple worktrees — 'git stash' is UNSAFE here. Use snapshot/restore."
    return 1
  fi
  info "VERDICT: single worktree — stash is safe, but snapshot/restore still works."
}

case "${1:-}" in
  snapshot) shift; cmd_snapshot "$@" ;;
  restore)  shift; cmd_restore  "$@" ;;
  diff)     shift; cmd_diff     "$@" ;;
  baseline) shift; cmd_baseline "$@" ;;
  check)    shift; cmd_check ;;
  ""|-h|--help|help)
    sed -n '3,30p' "$0" | sed 's/^# \{0,1\}//'
    ;;
  *) die "unknown command: $1 (try --help)" ;;
esac
