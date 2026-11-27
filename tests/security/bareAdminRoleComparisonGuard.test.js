'use strict';

/**
 * Issue #1081 — a ratcheting ledger for bare `role === 'admin'` comparisons
 *
 * WHY THIS GUARD EXISTS
 *
 * #1007/#1008 decided `admin` is company-scoped and only `super_admin` crosses
 * company boundaries, and narrowed PLATFORM_ROLES accordingly. That fix found
 * its call sites by grepping for role-SET usage (`ADMIN_ROLES.has(...)`,
 * `new Set(['admin','superadmin','super_admin'])`).
 *
 * It therefore missed every site that compares the role as a BARE STRING:
 *
 *     if (!DataRoom.hasPermission(room, uid, 'admin') && req.user?.role !== 'admin')
 *
 * Nine of those survived in dataRoomController.js alone — in the same file as
 * two sites the fix DID correct — and #1081 found them. Two were outright
 * tenancy bypasses: `!hasAccess && room.ownerCompany !== caller && role !== 'admin'`
 * makes a plain admin at any company satisfy the falsy branch regardless of the
 * ownership clause.
 *
 * This is the third time in this effort that a name- or shape-based search
 * missed a value-based occurrence:
 *
 *   - webhookController's FUNCTION-LOCAL `ADMIN_ROLES_950`
 *   - kycController's 24th copy, re-added after the consolidation
 *   - these 9 bare string comparisons
 *
 * The #1007 structural guard already matches the SET literal rather than the
 * variable name, which was the lesson from the first two. It does not match a
 * bare `'admin'` string comparison, which is the lesson from this one. Hence
 * this guard.
 *
 * WHY A LEDGER RATHER THAN A BAN
 *
 * There are 44 live sites across 17 files. Most are probably legitimate — a
 * bare `role === 'admin'` is correct wherever the question is "is this caller an
 * admin" rather than "may this caller cross company boundaries" (the SPV.js
 * lifecycle-gate distinction from #1007). Sweeping all 44 blind would risk
 * repeating the taxDocumentController and SPV.js regressions, where narrowing a
 * role removed a legitimate narrower permission.
 *
 * So this is a RATCHET, not a prohibition: the count per file may only go down.
 * Fixing a file lowers its entry; a new occurrence fails the test. That turns an
 * invisible 44-site debt into a visible, one-way one, and means the next
 * tenancy-vs-role audit starts from a list instead of a grep someone has to
 * think to run.
 *
 * Comment lines are excluded deliberately — the fixed sites above carry
 * explanatory comments quoting the old code, and counting those would make a
 * fix look like no change.
 */

const { execSync } = require('child_process');

/**
 * Live (non-comment) `role === 'admin'` / `role !== 'admin'` comparisons per
 * file, as of #1081. ONE-WAY: lower it when a file is fixed; never raise it.
 *
 * dataRoomController.js is deliberately ABSENT — #1081 removed all 9 of its
 * occurrences. If it reappears here, that fix regressed.
 */
const KNOWN_BARE_ADMIN_COMPARISONS = {
  // Issue #1997: 5 -> 4. `startReview`'s `req.user.role !== 'admin'` is gone,
  // replaced by `isPlatformRole` plus an ownership check. It was the inverted
  // form this file is about, and it was doing BOTH jobs wrongly at once: it
  // refused a genuine `super_admin` (whose role is not the string `admin`) and
  // admitted any company's `admin` to another tenant's 409A queue item.
  //
  // Lowered in the same change that removed it, which is exactly what #1826's
  // exact-match assertion exists to force. This entry's own drift to 30
  // against a live 11 is why that assertion was added, so leaving one unit of
  // slack here would be the same mistake in miniature.
  'controllers/accountantController.js': 4,
  'controllers/clerkyWebhookController.js': 1,
  'controllers/documentController.js': 2,
  'controllers/subscriptionTierController.js': 1,
  'controllers/valuation409AController.js': 1,
  'middleware/rateLimiter.js': 1,
  // Issue #1826: this ledger had drifted to 30 against a live count of 11. It
  // was never lowered as the debt it tracks was paid. Four entries are now
  // zero and are deleted per this file's own convention; two were lowered:
  //
  //   accountantController.js   9 -> 5   four comparisons genuinely removed
  //   apiMetricsController.js   1 -> 0   DELETED
  //   cacheController.js        3 -> 0   DELETED
  //   documentController.js    10 -> 2   #1087's fixes; the eight that went
  //                                      are now explanatory COMMENTS quoting
  //                                      the old expression, correctly excluded
  //                                      by countLiveComparisons. The 2 that
  //                                      remain are genuine "is this caller an
  //                                      admin" checks, not tenancy gates.
  //   investorController.js     1 -> 0   DELETED
  //   settingsController.js     2 -> 0   DELETED
  //
  // Where the 19 units went: #1276 deleted dead controller twins, #1299 added
  // company ownership to 12 by-id handlers, #1253 reserved tier writes for
  // platform roles, #1087 and #1441 fixed document and accountant gates. Every
  // one legitimately removed occurrences, and none lowered the ledger — because
  // nothing made them. The staleness report at the bottom of this file ALREADY
  // detected all six, and printed them to console.log while every assertion
  // passed green. Detected and unenforced is the #1752 shape: a result the
  // caller never receives.
  //
  // WHY THE SLACK WAS THE WHOLE PROBLEM. The per-file check is
  // `actual > ledger`, so for an entry stale by n units a regression must
  // reintroduce n+1 occurrences before anything fails. cacheController.js
  // could have regained THREE bare comparisons in silence, and the four zeroed
  // files were the likeliest to regress precisely because they had just been
  // cleaned. A ratchet carrying 19 units of allowance is not ratcheting.
  //
  // The same thing bit me from the other direction on #1811 the same night: I
  // set that guard's ceiling from the count on my base commit, and concurrent
  // work had moved the real figure by 8 before the merge. Eight units of slack
  // is eight regressions that land green. So this fix changes the MECHANISM as
  // well as the numbers — see the exact-match assertion below.
  // Issue #1229: routes/v1/subscriptionTierRoutes.js removed — its entry was
  // 1 and is now 0, so the line is deleted rather than lowered. That one
  // comparison was the file's `requireAdmin`, and it was wrong in BOTH
  // directions: it over-granted a company-scoped `admin` write access to the
  // platform-wide tier definitions every tenant's billing reads, and
  // simultaneously refused a genuine `super_admin`, whose role string is not
  // 'admin'. It now uses the shared isPlatformRole.
  //
  // Issues #1151/#1154/#1256: financialReportAuthController.js (2) and
  // financialReportingController.js (2) removed — both files are DELETED, so
  // their entries are 0 rather than lowered. Both were unmounted dead-code
  // twins of controllers/v1/financialReportController.zerodb.js; see
  // tests/security/deadControllerTwinGuard.test.js, which now asserts they
  // cannot return.
  //
  // Worth stating why this is a real 4-site reduction and not bookkeeping: a
  // dead file holding debt in this ledger inflates the total against which the
  // "no new sites" assertion is measured, so the ratchet reads as looser than
  // the live surface actually is. financialReportAuthController's two
  // comparisons were in `checkUserPermissions` and `authorizeReportAccess`,
  // both treating a company-scoped `admin` as an unconditional pass in a file
  // whose `validateApiKey` sibling was a no-op auth stub — exactly the debt
  // this ledger exists to make visible, in code that could never run.
  //
  // Issues #915/#1257: SPVDocument.js (1), SPVTimeline.js (1) and
  // SPVInvestor.js (2) removed — all four entries are now 0, so the lines are
  // deleted rather than lowered.
  //
  // Those four were not merely "an admin check" — they were the ONLY tenancy
  // gate in each file's local `verifySPVOwnership`, written as
  //
  //     if (req.user && req.user.role !== 'admin' && req.user.role !== 'super_admin') {
  //       // ...the only company comparison in the function
  //     }
  //
  // so the company comparison was SKIPPED ENTIRELY for a company-scoped
  // `admin`. This is the shape the ledger's preamble calls out as the dangerous
  // one ("`!hasAccess && room.ownerCompany !== caller && role !== 'admin'` makes
  // a plain admin at any company satisfy the falsy branch regardless of the
  // ownership clause") — three more instances of it, in three files, two
  // byte-identical. The three local copies are replaced by one shared
  // `verifySPVOwnership` in middleware/spvAccessMiddleware.js built on
  // isPlatformRole + resourceCompanyId.
};

const countLiveComparisons = () => {
  const raw = execSync(
    `grep -rnE "role (!==|===) 'admin'" controllers/ routes/ middleware/ services/ || true`,
    { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
  ).toString();

  const counts = {};
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const [file, , ...rest] = line.split(':');
    const code = rest.join(':').trim();
    // Only live code is debt. The #1081 fixes quote the old expression in
    // comments, and counting those would make a fix look like a no-op.
    if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
    counts[file] = (counts[file] || 0) + 1;
  }
  return counts;
};

describe('Issue #1081 — bare admin role comparisons (ratcheting ledger)', () => {
  const counts = countLiveComparisons();

  /**
   * Issue #1081 anti-blindness check, added after a real near-miss.
   *
   * A NUL byte written into controllers/kycController.js made git and grep
   * classify it as BINARY, so it vanished from every text search — including
   * the sweep that produced this ledger. The file still parsed and ran (NUL is
   * legal inside a JS string) and its tests passed, so nothing surfaced it.
   *
   * That defeats BOTH detection strategies this effort has relied on: matching
   * the identifier and matching the value. A grep cannot find a pattern in a
   * file it refuses to read as text.
   *
   * The ledger happened to be unaffected (kycController has no bare role
   * comparison), but only by luck. So assert the precondition directly: every
   * source file this guard searches must actually be searchable.
   */
  it('every searched source file is greppable as text', () => {
    const files = execSync(
      "grep -rl --binary-files=without-match '' controllers routes middleware services --include='*.js' | sort",
      { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
    ).toString().trim().split('\n').filter(Boolean);

    const all = execSync(
      "find controllers routes middleware services -name '*.js' | sort",
      { cwd: process.cwd(), maxBuffer: 10 * 1024 * 1024 }
    ).toString().trim().split('\n').filter(Boolean);

    // A file present on disk but absent from the text-searchable set contains
    // a NUL or other byte that makes grep treat it as binary — so this guard,
    // and every other grep-based check, is silently blind to it.
    const unsearchable = all.filter((f) => !files.includes(f));

    expect(unsearchable).toEqual([]);
  });

  /**
   * Anti-vacuity: if the pattern or the paths ever stop matching, every
   * assertion below passes while measuring nothing — the exact failure mode
   * that let #1081's nine sites hide from #1007's search.
   *
   * Issue #1826 replaced a `total > 10` floor here. That floor was measured
   * against an actual of 11, so ONE more legitimate fix would have made it
   * vacuous — and the obvious repair (lower it to 8) recreates the same problem
   * one fix later. The number was tracking the wrong thing.
   *
   * What the check actually needs to prove is that the SWEEP STILL WORKS, and
   * that is better asserted against a known occurrence than against a count
   * that is supposed to shrink to zero. `middleware/rateLimiter.js` is the
   * anchor: it holds exactly one bare comparison, it is a legitimate "is this
   * caller an admin" rate-limit exemption rather than a tenancy gate, so it is
   * not expected to be fixed away. If it ever is, this test fails loudly and
   * whoever does it picks a new anchor — which is the right amount of friction,
   * and strictly better than a magic number that silently decays into
   * tautology.
   */
  it('still finds the anchor occurrence, so the grep has not gone blind', () => {
    expect(counts['middleware/rateLimiter.js']).toBeGreaterThanOrEqual(1);
    // And the sweep as a whole reaches more than one file, so a single
    // surviving match cannot carry the whole guard.
    expect(Object.keys(counts).length).toBeGreaterThan(1);
  });

  it('introduces no NEW file with a bare admin comparison', () => {
    const unexpected = Object.keys(counts)
      .filter((f) => !(f in KNOWN_BARE_ADMIN_COMPARISONS))
      .sort();

    expect(unexpected).toEqual([]);
  });

  it('never increases the count in any known file (one-way ratchet)', () => {
    const increased = Object.entries(counts)
      .filter(([f, n]) => f in KNOWN_BARE_ADMIN_COMPARISONS
        && n > KNOWN_BARE_ADMIN_COMPARISONS[f])
      .map(([f, n]) => `${f}: ${KNOWN_BARE_ADMIN_COMPARISONS[f]} -> ${n}`);

    expect(increased).toEqual([]);
  });

  it('keeps dataRoomController.js clear, since #1081 fixed all 9', () => {
    // The regression test for this issue specifically. Stated separately from
    // the generic ratchet so a reintroduction names the right issue.
    expect(counts['controllers/dataRoomController.js']).toBeUndefined();
  });

  /**
   * Issue #1826: THE LEDGER MUST BE EXACT, not merely an upper bound.
   *
   * This replaces a `console.log` that already detected every stale entry and
   * failed nothing. All six were being printed on every run while the suite
   * reported 6/6 passing, which is why a 19-unit drift survived four months and
   * five separate fixes. A detector whose result only reaches a log is the
   * #1752 shape — the caller never receives it — and here the "caller" is
   * whoever is about to leave the ledger stale.
   *
   * THE TRADE, STATED PLAINLY. Exact-match means the next legitimate fix turns
   * this test RED until its author lowers the entry in the same change. That is
   * deliberate, and it is the point: a ledger whose only purpose is to shrink
   * should make shrinking it part of the change that shrinks the debt. The
   * alternative is what this issue documents.
   *
   * The failure message says exactly which numbers to write, so the remedy is
   * mechanical rather than an investigation.
   *
   * The `>` ratchet above is KEPT rather than replaced. Two assertions that
   * overlap are worth it here because they fail for different reasons and a
   * reader needs to tell them apart: `>` means "a regression was introduced",
   * exact-match means "the ledger is out of date". Collapsing them would make
   * a genuine security regression and a bookkeeping lapse indistinguishable.
   */
  it('the ledger matches the live count exactly (no stale slack)', () => {
    const stale = Object.entries(KNOWN_BARE_ADMIN_COMPARISONS)
      .filter(([f, n]) => (counts[f] || 0) !== n)
      .map(([f, n]) => `  ${f}: ledger ${n}, actual ${counts[f] || 0}`);

    if (stale.length) {
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const ledgerTotal = Object.values(KNOWN_BARE_ADMIN_COMPARISONS)
        .reduce((a, b) => a + b, 0);
      throw new Error(
        'KNOWN_BARE_ADMIN_COMPARISONS is stale. An entry above its real count '
        + 'is dead slack: a regression must exceed the LEDGER, not the actual, '
        + 'so that many occurrences can reappear silently.\n\n'
        + `${stale.join('\n')}\n\n`
        + `ledger total ${ledgerTotal}, live total ${total}.\n`
        + 'Lower each entry to its actual, deleting any that reach 0, and say '
        + 'in a comment where the occurrences went.'
      );
    }

    expect(stale).toEqual([]);
  });

  it('every ledger entry names a file that still exists', () => {
    // An entry for a deleted file is slack the guard can never discharge, and
    // it inflates the total the ratchet is measured against — the reasoning
    // this file already records for the financialReport* twins.
    const fs = require('fs');
    const path = require('path');
    const missing = Object.keys(KNOWN_BARE_ADMIN_COMPARISONS)
      .filter((f) => !fs.existsSync(path.resolve(process.cwd(), f)));

    expect(missing).toEqual([]);
  });
});
