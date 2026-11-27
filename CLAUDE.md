# OpenCap Stack - Claude Code Context

## Project Overview

**OpenCap Stack** is a comprehensive financial management application for managing stakeholders, share classes, documents, activities, notifications, equity simulations, tax calculations, and financial reporting. Aligned with Open Cap Table Alliance (OCTA) schema.

**Repository**: https://github.com/Open-Cap-Stack/opencapstack

---

## Tech Stack

- **Backend**: Node.js + Express.js
- **Primary Database**: ZeroDB (via AINative API)
- **Frontend**: React (in `/frontend` submodule)
- **Testing**: Jest (unit) + Playwright (E2E)
- **AI**: LangChain + Anthropic + OpenAI
- **Storage**: MinIO (S3-compatible) + ZeroDB File Storage
- **Real-time**: Socket.IO + WebSockets

---

## ZeroDB Migration Status

### Phase Status (Updated 2026-02-02)
| Phase | Issues | Status |
|-------|--------|--------|
| Phase 1: Foundation | #4-#8 | Complete |
| Phase 2: Data Migration | #9-#14 | Complete |
| Phase 3: Code Migration | #15-#21 | Complete |
| Phase 4: Vector Operations | #22-#26 | Complete |
| Phase 5: Advanced Features | #27-#31 | Complete |
| Phase 6: MongoDB Removal | #32-#37 | **In Progress** |

### Phase 6 Progress
- [x] Issue #32: Remove MongoDB dependencies from code
- [x] Issue #33: Remove MongoDB from Docker configs
- [x] Issue #34: Remove PostgreSQL/Neo4j dependencies
- [x] Issue #35: Final validation and production readiness
- [x] Issue #36: Update documentation for ZeroDB
- [ ] Issue #37: Post-migration monitoring (in progress)

### ZeroDB Configuration
```bash
ENABLE_ZERODB=true
ZERODB_API_KEY=<configured in .env>
ZERODB_BASE_URL=https://api.ainative.studio/api/v1
AINATIVE_API_TOKEN=<configured in .env>
```

---

## Current Priorities

### Active Workstreams
1. **ZeroDB Phase 6 Completion** (Issue #37 - Monitoring)
2. **Test Coverage** (Issues #39-#43) - Achieving 80%+ coverage
3. **Compliance Features** (Issues #59-#74) - 409A, SAFE, Tax compliance

### Issue Commands
```bash
# List all open issues
gh issue list --state open

# List critical issues
gh issue list --label critical

# View issue details
gh issue view {number}

# Work on an issue
git checkout -b feature/issue-{number}-{slug}
```

---

## Critical Rules

### 1. Git Commits - ZERO TOLERANCE
**NEVER include in commits, PRs, or issues:**
- "Claude", "Anthropic", "claude.com"
- "Generated with [AI Tool]"
- "Co-Authored-By: [AI]"
- Any AI tool attribution

### 2. File Placement
- Documentation → `docs/{category}/`
- Scripts → `scripts/`
- No `.md` files in root (except README.md, CLAUDE.md)
- No `.sh` scripts in root

### 3. Testing (MANDATORY)
```bash
# Run all tests
npm test

# Run with coverage (80%+ required)
npm run test:coverage

# Run E2E tests
npm run test:e2e

# Validate production readiness
node scripts/validate-production-readiness.js
```
- Execute tests before ANY commit
- Include test output in PRs
- Minimum 80% coverage for new features

### 4. TDD Workflow
1. **Red**: Write failing tests first
2. **Green**: Minimal code to pass
3. **Refactor**: Improve with tests green

### 5. NEVER `git stash` when worktrees share this clone (issue #1251)

A worktree isolates the working tree and index, **not** the stash stack — that
lives in the clone (`.git/refs/stash`) and is shared by every worktree. So
`git stash pop` can apply another agent's branch into your tree and wipe your
uncommitted work. The real cost is that the foreign changes cause test failures
that look exactly like a regression from *your* change, and bisecting your own
diff cannot find the cause, because the cause is not in your diff.

```bash
scripts/worktree-safe.sh check                    # am I at risk?
scripts/worktree-safe.sh snapshot <file>...       # instead of `git stash`
scripts/worktree-safe.sh restore  <file>...       # instead of `git stash pop`
scripts/worktree-safe.sh baseline /tmp/baseline   # clean main to diff failures against
```

Never `git stash drop` or `git stash clear` to tidy up — those entries are other
agents' in-flight work.

Three related traps, all hit for real during this session:
- A truncated revert yields `Tests: 0 total`, which at a glance is
  indistinguishable from a clean pass. `worktree-safe.sh restore` runs
  `node --check` and refuses rather than letting it be misread as evidence.
- `git checkout --ours <file>` during a **rebase** means *upstream*, not your
  branch, and silently discards your side of the conflict. Re-apply your change
  onto the upstream version instead.
- `.claude/` here is a **symlink to a different repo**
  (`/Users/aideveloper/core/.claude`). Editing anything under it modifies a
  shared checkout outside this project, is immediately visible to every other
  agent on the machine, and will never appear in your branch or PR.

### 5b. If your tools start failing for no reason, check the disk FIRST (issue #1966)

The build host hit 210Mi free of 460Gi and **every** agent's `Bash` began
failing — each tool call must write an output file. The diagnostic is therefore
unavailable exactly when you need it, and it does not present as a disk error:

```
ENOSPC: no space left on device, open '/private/tmp/claude-501/.../tasks/<id>.output'
```

…on an unrelated command, then on every command after it. The worse variant
reads as a benign startup race and is the same exhaustion:

```
<bash output unavailable: output file ... could not be read (ENOENT).
 This usually means another Claude Code process ... deleted it during startup cleanup.>
```

```bash
bash scripts/disk-preflight.sh                    # one command, run it before you need it
bash scripts/reap-merged-worktrees.sh             # DRY RUN: what is safe to reap
bash scripts/reap-merged-worktrees.sh --apply     # actually reap it
```

Two things that are not obvious, both measured on #1966:

- **Do not trust `git status` while the disk is full.** It transiently reported
  ~40 tracked files as deleted that were not. Committing that reading is a
  large spurious deletion, and per #1251 it looks to its owner like a
  regression in their own diff. Re-check after recovering, before committing.
- **Do not delete something huge.** On APFS `df` under-reports until a snapshot
  releases, so clearing ~550M of `go-build`/`pip` cache took the host from
  210Mi to **32Gi** free. Clear a few hundred MB of cache, re-check `df`, and
  you are probably already done — you do not need to delete 30G of anyone's
  work.

Never `rm -rf` a worktree you do not own; `reap-merged-worktrees.sh` refuses
anything dirty, detached, mid-rebase, unmerged, or touched in the last 2 hours.
That last condition is the load-bearing one: a worktree an agent just created
is byte-identical in git state to one whose work is fully merged, so
"merged and clean" alone would delete a live agent.

### 6. Check the MERGED HISTORY before claiming an issue, and again before the PR (issue #1838)

A "starting work on #NNN" comment cannot prevent duplicate work. Measured on
this repo: **~36 merges/hour to `main`**, and the window in which a PR is
observably open is **17 seconds**. So:

- `gh pr list --state open` never sees the competing PR — it does not exist
  long enough.
- `gh issue list` is stale the moment it returns.
- A claim comment is **write-only** coordination: it informs a *future* reader,
  not a concurrent one. On a real collision both agents claim before either can
  see the other.
- **`state: OPEN` is not evidence the work is outstanding.** Issues routinely
  stay open after a fix merges — either the PR said `Refs` rather than `Fixes`
  on purpose (a multi-part issue), or nobody closed it.

The merged git history is the only signal that cannot be stale relative to the
work, because it *is* the merge. Run:

```bash
npm run check:issue -- NNN     # 0 = clear, 1 = blocked, 2 = could not tell
```

Run it **twice**: once before claiming, and again immediately before opening the
PR. At ~36 merges/hour a 30-minute fix cycle spans ~18 merges, so a check that
was clean at claim time is worth nothing at PR time.

Three things about the check are load-bearing, each verified against real
history rather than assumed:

- **It reads commit SUBJECTS, not `git log --grep`.** `--grep` searches the
  commit BODY too, and bodies cite related issues constantly: `--grep "#1602"`
  returns 53 commits and `--grep "(#1602)"` still returns 13, against **1**
  real fix. An unreadable result gets skipped, which is worse than nothing.
- **It parses the reference convention instead of pattern-matching it.** This
  rule originally said `grep -E "\(#NNN[ )]"`, and #1853 measured what that
  misses: **149 of 1074** references (13.9%) over the trailing 800 commits.
  Worked example — `(#947, #1062, #1336)` hides **all three** issues, because
  the leading `\(` rules out the last two and the trailing `[ )]` rules out the
  first (a comma follows it). The only number that one-liner sees in that
  subject is the PR's own `(#1433)`. Space-separated lists, `(issues #624-#636)`
  ranges and `(closes #565, #564, #563)` are all real forms in this history and
  all invisible to it. `(#1771 part 2)` and `(#1764 item 3)`, the multi-part
  forms the `[ )]` class was added for, still resolve.
- **Exit 2 is not exit 0.** "I could not tell" must never read as "clear". In
  particular this clone has remotes for **two different repositories**
  (`origin` is `opencap`; `saas-backend` is the deployed one), so the check
  resolves the remote by URL rather than by name — reading `origin/main` would
  report every issue as unfixed, a false "go" on every single query.

It also reports whether the issue is **already in progress**, read from the
branch and worktree namespace. History answers "already fixed" and structurally
cannot answer that one; the namespace does not race either, because like a merge
it is created by the act of starting work rather than by an announcement about
it. A branch or worktree named for your issue means another agent already
started it — that is the signal that caught the #1842 collision, where there was
no history, no claim comment, and an issue minutes old.

A non-empty result means **read those commits before writing anything**. The
parse is deliberately permissive: a false BLOCKED costs you reading four subject
lines, a false CLEAR costs a whole duplicated fix cycle.

Related trap: if `gh pr create` reports *"a pull request for branch ... already
exists"*, check whether that PR is for **your own** branch before concluding
you were beaten to it — a hook in this repo can push and open the PR ahead of
you. Edit the existing PR (`gh pr edit`) rather than creating a second one
under a new branch name.

---

## Project Structure

```
opencapstack/
├── app.js              # Express app entry point
├── controllers/        # Route controllers (30+ files)
├── models/            # Data models (ZeroDB compatible)
├── routes/            # API routes
├── services/          # Business logic
│   ├── zerodbService.js      # ZeroDB API client
│   └── databaseAdapter.js    # Database abstraction
├── middleware/        # Express middleware
├── config/            # Configuration files
├── tests/             # Jest test files
├── e2e/               # Playwright E2E tests
├── scripts/           # Utility scripts
├── docs/              # Documentation (50+ files)
├── deployment/        # Kubernetes & Terraform
├── frontend/          # React frontend (submodule)
├── .claude/           # Claude Code skills & commands
└── .ainative/         # AI agent configuration
```

---

## Common Commands

```bash
# Development
npm run dev              # Start with nodemon
npm run dev:full         # Backend + Frontend

# Testing
npm test                 # Run Jest tests
npm run test:coverage    # With coverage report
npm run test:e2e         # Playwright E2E

# Validation
node scripts/validate-production-readiness.js

# Linting
npm run lint             # ESLint
npm run format           # Prettier

# GitHub Issues
gh issue list --state open
gh issue view {number}
```

---

## Branch Naming Convention

```
feature/issue-{number}-{slug}
bug/issue-{number}-{slug}
chore/issue-{number}-{slug}
```

**Examples:**
- `feature/issue-64-safe-data-model`
- `bug/issue-125-enum-mismatch`
- `chore/issue-37-monitoring`

---

## Key Documentation

| Document | Location |
|----------|----------|
| Production Readiness Report | `docs/reports/PHASE6_PRODUCTION_READINESS_REPORT.md` |
| ZeroDB Migration Guide | `docs/zerodb-migration-guide.md` |
| ZeroDB Service Docs | `docs/zerodb-service.md` |
| Security Audit | `docs/security/SECURITY_AUDIT_REPORT.md` |
| API Documentation | `docs/API_Documentation_Sprint1.md` |
| Deployment Guide | `deployment/README.md` |

---

## Environment Variables

Required in `.env`:
```bash
# ZeroDB (Primary Database - REQUIRED)
ENABLE_ZERODB=true
ZERODB_API_KEY=<your-key>
ZERODB_BASE_URL=https://api.ainative.studio/api/v1
AINATIVE_API_TOKEN=<your-token>

# Server
PORT=5000
JWT_SECRET=your-secret-key
NODE_ENV=development

# MongoDB (Optional - for sync only)
# MONGODB_URI=mongodb://localhost:27017/opencap
# SYNC_ENABLED=false
```

---

## Deployment Checklist

- [x] ZeroDB production readiness validated
- [x] Docker configs updated (MongoDB removed)
- [x] Kubernetes configs updated
- [ ] All tests passing (`npm test`)
- [ ] Coverage >= 80%
- [ ] No AI attribution in commits
- [ ] Linting passes (`npm run lint`)
- [ ] Monitoring configured (Issue #37)

---

**Last Updated**: 2026-02-02
**ZeroDB Status**: Production Ready (100% validation)
**Current Focus**: Issue #37 (Monitoring) + Test Coverage
