/**
 * Issue #1333 (META) — a ratchet against the lost-update race family.
 *
 * Eight instances of one bug shape were found and fixed in a single session:
 *
 *   #1261  EquityGrant.recordExercise + equityGrantController.exerciseGrant
 *   #1263  ConvertibleNote.convert
 *   #1264  SAFEConversion.execute/approve/cancel, SAFE.recordConversion/transitionTo
 *   #1289  terminationService.recordExercise + Termination.recordExercise
 *   #1304  AccountingTransaction.createIfNew  (check-then-act, a distinct shape)
 *   #1334  Warrant.exerciseShares
 *   #1361  BoardApproval.recordVote
 *   #1428  vestingScheduleController accelerate/pause/resume/terminate
 *   #1437  terminationService.extendExerciseWindow + updateTerminationStatus
 *
 * #1333's complaint is not that any one of them was unfixed — it is that each
 * was being fixed independently while an existing primitive went unused, so the
 * ninth instance would be written the same way. Fixing nine sites without
 * leaving something that catches the tenth is how this class recurs.
 *
 * This file is that something. It does NOT re-test the nine fixes (each has its
 * own suite); it asserts the STRUCTURAL properties that make a new instance
 * visible:
 *
 *   1. The three shared primitives exist and export what callers need.
 *   2. The optimistic-locking primitive they rest on can actually distinguish
 *      "my write won" from "a concurrent write won" — it could not until
 *      #1264, and every fix layered on it would have been ineffective.
 *   3. The known race-prone models route through a shared primitive rather than
 *      hand-rolling the rule again.
 *   4. No controller writes a lost-update-prone ledger field through
 *      `databaseAdapter`, which has no version support at all.
 *   5. A `VERSION_CONFLICT` handler is never dead code — #1333's sharpest
 *      finding was a catch block implying a protection the payload never
 *      requested.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

/** Strip comments: these assertions are about CODE, and the notes explaining
 *  each fix necessarily quote the buggy pattern they removed. */
const codeOnly = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|\s)\/\/.*$/gm, '');

describe('#1333 — the shared concurrency primitives exist', () => {
  it('ships all three, each covering a different shape', () => {
    // One primitive would be wrong: the shapes genuinely differ, and #1361 and
    // #1437 both turned on picking the right one. A single helper would have
    // forced refusal semantics onto cumulative merges, discarding legitimate
    // concurrent work.
    const guarded = require('../../models/base/guardedTransition');
    const ledger = require('../../models/base/appendToLedger');

    // One-shot status change: one caller should win, the rest genuinely lost.
    expect(typeof guarded.guardedTransition).toBe('function');
    // Keyed or cumulative merge: every contribution must survive, so the loser
    // re-reads and re-applies rather than being refused.
    expect(typeof guarded.guardedMerge).toBe('function');
    // Running total plus an event array: derive the total from the array.
    expect(typeof ledger.appendToLedger).toBe('function');
  });

  it('each primitive raises a typed conflict rather than reporting success', () => {
    // The defining failure of this bug class is a caller being TOLD its write
    // succeeded when it did not. A conflict has to be distinguishable from a
    // generic error so a controller can answer 409 instead of 500.
    const { TransitionConflictError } = require('../../models/base/guardedTransition');
    const { LedgerConflictError } = require('../../models/base/appendToLedger');

    expect(new TransitionConflictError('x').code).toBe('TRANSITION_CONFLICT');
    expect(typeof LedgerConflictError).toBe('function');
  });

  it('documents which primitive applies to which shape', () => {
    // #1333 is a META issue about the choice being re-derived every time. The
    // docblocks are the artefact that stops that, so their absence is a
    // regression even though no behaviour changes.
    const guarded = read('models', 'base', 'guardedTransition.js');
    const ledger = read('models', 'base', 'appendToLedger.js');

    expect(guarded).toMatch(/guardedMerge/);
    // Each must say why the OTHER is wrong for its shape — that comparison is
    // the part a reader needs.
    expect(guarded).toMatch(/cumulative|merge is not|both must survive/i);
    expect(ledger).toMatch(/guardedTransition/);
  });
});

describe('#1333 — the optimistic lock underneath actually discriminates', () => {
  it('stamps a per-write token, not just an incremented version', () => {
    // THE LOAD-BEARING ASSERTION IN THIS FILE.
    //
    // `ZeroDBModel.updateOne`'s read-after-write check compared the stored
    // `__v` against the value THAT CALL computed as `doc.__v + 1`. ZeroDB has
    // no compare-and-swap, so two writers that both read version N both compute
    // N+1, both PUT, and both read back N+1 — and both conclude they won. The
    // version number is not a discriminator: the two writers' expected values
    // are identical by construction.
    //
    // So `expectedVersion` — the primitive #1333 correctly identifies as
    // existing and unused — was ineffective for exactly the purpose it exists
    // for. Every fix in this family that rests on it (#1264, #1361, #1428,
    // #1437) would have looked right and still lost writes.
    //
    // #1264 added a write-identity token so the read-back answers "is the
    // stored row the one I wrote?" rather than "is it at the number I
    // predicted?". Removing it silently re-breaks nine fixes at once, which is
    // why it is asserted structurally here and not only through behaviour.
    const src = codeOnly(read('models', 'base', 'ZeroDBModel.js'));

    expect(src).toMatch(/__wtok/);
    // The verification must compare the token, not the version, when one was
    // stamped.
    expect(src).toMatch(/verified\.__wtok\s*!==\s*writeToken/);
  });

  it('only applies the stricter check to callers that opted in', () => {
    // Scoped deliberately: making every write throw on contention would turn
    // latent races across the codebase into new runtime errors rather than
    // fixing them. The guarantee is real for callers that ask for it.
    const src = codeOnly(read('models', 'base', 'ZeroDBModel.js'));
    expect(src).toMatch(/options\.expectedVersion\s*!==\s*undefined/);
  });
});

describe('#1333 — the race-prone models route through a primitive', () => {
  // Every model that #1333 and its children named as carrying this shape. A
  // model dropping back to a hand-rolled read-compute-write is the drift this
  // META issue was filed about.
  const MUST_USE_A_PRIMITIVE = [
    ['models', 'SAFE.js'],
    ['models', 'SAFEConversion.js'],
    ['models', 'ConvertibleNote.js'],
    ['models', 'BoardApproval.js'],
    ['models', 'VestingSchedule.js'],
    ['models', 'Warrant.js'],
    ['models', 'Termination.js']
  ];

  it.each(MUST_USE_A_PRIMITIVE)('%s/%s imports a shared primitive', (dir, file) => {
    const src = read(dir, file);
    expect(src).toMatch(/require\(['"]\.\/base\/(guardedTransition|appendToLedger)['"]\)/);
  });

  /**
   * `EquityGrant.recordExercise` is the ONE deliberate exception, and the
   * reasoning is recorded here rather than left for someone to rediscover and
   * "tidy up".
   *
   * `appendToLedger` was extracted FROM this function — its own docblock cites
   * `EquityGrant.recordExercise  #1261  (fixed, this approach)` as the approach
   * it generalises. So on the face of it this is the duplication #1333 objects
   * to, and consolidating looks like an easy win.
   *
   * It is not, because the two differ in one deliberate respect. The shared
   * primitive DERIVES the running total by summing the re-read history array.
   * `recordExercise` instead persists `newExercisedTotal` — the same figure its
   * overshoot check was evaluated against — and its own comment explains why:
   *
   *   "They differ only when the stored counter sat ABOVE its own history sum
   *    (a ledger entry lost or never written while the counter advanced), and
   *    there a fresh array sum would silently write the total DOWN — undoing
   *    exercised shares the ceiling check had just counted, and re-opening
   *    headroom that should not exist."
   *
   * That is a correctness argument specific to a grant's share ceiling, not an
   * oversight: `baseExercised` already takes `Math.max(derived, stored)` for
   * the same reason. Routing this through the primitive would re-open the
   * headroom hole on exactly the drifted rows the #1261 fix was written to
   * handle safely.
   *
   * So the assertion is not "use the primitive" — it is "if you do not, own the
   * race properties yourself and say why". Both halves are checked, so the
   * exception cannot silently become a plain unguarded write.
   */
  it('EquityGrant owns its ledger race properties and documents the exception', () => {
    const raw = read('models', 'EquityGrant.js');
    const src = codeOnly(raw);

    // It must still implement every property the primitive guarantees:
    // bounded retries, a stable per-event id, append onto a re-read array, and
    // a read-back that detects a displaced entry.
    expect(src).toMatch(/EXERCISE_COMMIT_ATTEMPTS/);
    expect(src).toMatch(/exerciseEventId/);
    expect(src).toMatch(/findByGrantId\(grantId\)/);

    // And it must explain why it is not using the shared helper, so the next
    // reader does not consolidate away the headroom protection above.
    expect(raw).toMatch(/exerciseLedgerAppendRace|#1289|#1334|appendToLedger/);
  });

  it('no OTHER model re-derives the retry loop the primitives own', () => {
    // A bespoke attempts loop around a ledger write is the signature of the
    // rule being re-implemented. The primitives own the retry budget; a model
    // counting its own attempts has stopped using them.
    //
    // EquityGrant is exempted explicitly — see the case above for why — rather
    // than by a pattern that would also exempt a genuinely new offender.
    const EXEMPT = new Set(['EquityGrant.js']);
    const offenders = [];
    const modelsDir = path.join(ROOT, 'models');
    for (const file of fs.readdirSync(modelsDir)) {
      if (!file.endsWith('.js') || EXEMPT.has(file)) continue;
      const src = codeOnly(fs.readFileSync(path.join(modelsDir, file), 'utf8'));
      const hasOwnAttemptLoop = /for\s*\(\s*let\s+attempt\s*=/.test(src);
      const usesPrimitive = /appendToLedger|guardedTransition|guardedMerge/.test(src);
      if (hasOwnAttemptLoop && !usesPrimitive) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe('#1333 — a VERSION_CONFLICT handler is never dead code', () => {
  /**
   * #1333's sharpest single finding: `equityGrantController.js` carried a
   * `VERSION_CONFLICT` catch block and comments implying optimistic locking was
   * active on the exercise path, while the update payload never requested a
   * version check — so the handler was unreachable and the protection existed
   * only in comments. A reviewer trusting it would not go looking for the race.
   *
   * That is worse than no handler, so it is guarded generally: any file
   * catching VERSION_CONFLICT (or TRANSITION_CONFLICT) must plausibly be able
   * to receive one.
   */
  const filesCatchingConflict = () => {
    const out = [];
    for (const dir of ['controllers', 'services']) {
      const full = path.join(ROOT, dir);
      for (const file of fs.readdirSync(full)) {
        if (!file.endsWith('.js')) continue;
        const src = codeOnly(fs.readFileSync(path.join(full, file), 'utf8'));
        if (/VERSION_CONFLICT|TRANSITION_CONFLICT|LEDGER_CONFLICT/.test(src)) {
          out.push([dir, file, src]);
        }
      }
    }
    return out;
  };

  it('finds files to check, so this guard cannot pass vacuously', () => {
    expect(filesCatchingConflict().length).toBeGreaterThan(0);
  });

  it('every conflict handler sits behind a write that can raise one', () => {
    const offenders = [];
    for (const [dir, file, src] of filesCatchingConflict()) {
      // A conflict can only arrive from a version-asserted write: through a
      // shared primitive, through an explicit expectedVersion, or by delegating
      // to a model method that does one of those. A file that handles the error
      // while writing only through databaseAdapter — which ignores its options
      // argument entirely — has a dead handler.
      //
      // The delegation forms are matched explicitly rather than by a loose
      // `Guarded\(`: `equityGrantController` reaches its conflict through
      // `EquityGrant.recordExercise`, which is version-asserted inside the
      // model but named nothing like a guard. A narrower pattern reported it as
      // a dead handler when it is in fact the #1261 fix working — the exact
      // false positive this comment exists to stop someone "fixing" by
      // deleting a live handler.
      //
      // Issue #1549/#1550: `requireVersionGuard` is the OTHER opt-in signal
      // and has to be listed, or this guard reports a LIVE handler as dead.
      // #1550 added it precisely because `expectedVersion` is not a reliable
      // opt-in: `guardedMerge` passes `current.__v`, which is `undefined` on
      // exactly the versionless rows the guard exists for. So a caller wanting
      // a guard on a legacy row passes `requireVersionGuard` and deliberately
      // NOT `expectedVersion` — and that write raises VERSION_CONFLICT through
      // the same `__wtok` read-after-write check as any other guarded write.
      //
      // Found by this guard firing on authController.js's #1549 fix: the guard
      // working as intended on a pattern it had not been taught yet, which is
      // the same false-positive shape the comment above warns against.
      //
      // Issue #2079: `.transitionTo(` is the third such pattern, and it fired
      // the same way — on SPVNested.js's new conflict handler, which is LIVE:
      // `SPV.transitionTo` delegates to `guardedTransition` inside the model.
      // Listed rather than worked around, after checking that every model
      // exposing the name really is version-asserted — SPV and SAFE both go
      // through `guardedTransition`, and Valuation409A passes an explicit
      // `expectedVersion`. It had not surfaced before only because
      // `TransferRequest.transitionTo`, the fourth, has no controller that
      // catches its conflict.
      const canRaise = new RegExp([
        'expectedVersion',
        'requireVersionGuard',
        'guardedTransition',
        'guardedMerge',
        'appendToLedger',
        '\\w+Guarded\\(',           // e.g. pauseGuarded(, extendWindowGuarded(
        '\\.recordExercise\\(',     // EquityGrant / Termination ledger appends
        '\\.recordVote\\(',
        '\\.recordConversion\\(',
        '\\.transitionTo\\('        // SPV / SAFE / Valuation409A status transitions
      ].join('|')).test(src);
      if (!canRaise) offenders.push(`${dir}/${file}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe('#1333 — controllers do not write ledger fields through databaseAdapter', () => {
  /**
   * `databaseAdapter.findByIdAndUpdate` ignores its options argument, so it
   * cannot assert a version under any circumstances. Writing a
   * lost-update-prone field through it is the shape of #1261's controller half
   * and all four of #1428's handlers.
   *
   * Scoped to the fields this family actually corrupts, rather than banning the
   * adapter outright — most writes through it are single-field updates where a
   * last-write-wins is the intended behaviour.
   */
  const LEDGER_FIELDS = [
    'exercisedShares',
    'exerciseHistory',
    'vestedShares',
    'unvestedShares',
    'sharesForfeited',
    'exerciseWindowDays',
    'totalSharesTendered',
    'boardMembers'
  ];

  it('finds controllers to check, so this guard cannot pass vacuously', () => {
    const dir = path.join(ROOT, 'controllers');
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.js')).length).toBeGreaterThan(20);
  });

  it.each(LEDGER_FIELDS)('no controller sets %s via findByIdAndUpdate', (field) => {
    const offenders = [];
    const dir = path.join(ROOT, 'controllers');
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.js')) continue;
      const src = codeOnly(fs.readFileSync(path.join(dir, file), 'utf8'));

      // Look for the field being assigned inside a findByIdAndUpdate call.
      // Matched over a bounded window rather than the whole file so an
      // unrelated mention elsewhere does not trip it.
      const calls = src.match(/findByIdAndUpdate\([\s\S]{0,700}?\)\s*;/g) || [];
      for (const call of calls) {
        if (new RegExp(`\\b${field}\\s*:`).test(call)) {
          offenders.push(`${file}`);
          break;
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
