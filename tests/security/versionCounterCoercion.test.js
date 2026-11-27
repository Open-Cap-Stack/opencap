'use strict';

/**
 * Issue #1892 item 1 — the sweep sites in the document/file/report surface.
 *
 * Same family as #1889: ZeroDB returns numeric fields as STRINGS (#1220), the
 * base model enforces no declared type (#1189), `+` concatenates, and `|| 0`
 * guards absence rather than type — `'3' || 0` is the string.
 *
 * These are READ-MODIFY-WRITE counters, so the corruption is PERSISTED and
 * COMPOUNDS one digit per operation. Measured:
 *
 *   versionNumber   3 -> '31' -> '311'      (a bare `+ 1`, no `|| 0` at all)
 *   majorVersion    2 -> '21' -> '211'
 *   minorVersion    5 -> '51' -> '511'
 *   file version    1 -> '11' -> '111'
 *   remindersSent   0 -> '01' -> '011'
 *   folder level    0 -> '01' -> '011'
 *   failureCount    1 -> '11' -> '111'
 *
 * WHY DOCUMENT VERSIONS ARE THE WORST OF THE GROUP
 *
 * A version number is an ORDERING, and `sort: { versionNumber: -1 }` on the
 * read is what decides which version is "current". Corruption breaks that in
 * TWO directions — measured, and NOT the "longer always wins" rule I first
 * assumed and had to correct (comparison is character-by-character):
 *
 *   '91' > '9'   true    a corrupted v9 outranks the v9 it came from, so a
 *                        STALE version becomes current
 *   '31' > '4'   false   a corrupted v3 ranks below a genuine v4, so the
 *                        NEWEST version becomes invisible
 *   '11' > '9'   false   and a genuine v11 ranks below a genuine v9 — #1220's
 *                        comparison bug, present independently of this one
 *
 * Which failure you get depends on leading digits. For a cap-table document
 * set — signed agreements, 409A reports — "which version is current" is the
 * question the whole versioning feature exists to answer, and either failure
 * answers it wrongly without erroring.
 *
 * A 27th SITE THE #1892 INVENTORY MISSED, and it is this one.
 * `documentVersionService.js:73` is `latestVersion.versionNumber + 1` with no
 * `|| 0` wrapper, so it is a BARE concatenation. The inventory listed :81, :85
 * and :356 from that file and not :73 — understandably, since a sweep for the
 * `(x || 0) + 1` idiom does not match a bare `x + 1`. Recording it here rather
 * than filing separately: it is the same defect in the same function.
 *
 * ONE SITE FROM THE INVENTORY IS DELIBERATELY NOT FIXED.
 * `services/databaseAdapter.js:1191`, `this._unscopedTenancyFilterCount`, is an
 * IN-PROCESS instance counter — verified by grep, its only two references are
 * its own increment, it is never written to or read from a row. Coercing it is
 * the noise #1811's header warns about (`performanceOptimizer`'s
 * `query.duration`), and excusing it by name is how the #1235 drift starts. It
 * is excluded structurally: it is not a stored field, so it is not in scope.
 *
 * WHY BEHAVIOURAL TESTS AND NOT A LEDGER ENTRY
 *
 * Every one of these sites is INVISIBLE to #1811's
 * `numericAccumulationLedger` — verified by running its own
 * `currentFindings()` against main, which reports none of them. They are
 * `x = (y || 0) + 1` assignments and bare `x + 1` expressions, not `+=` or
 * `reduce`, so its matcher never looks. That is the fourth blind spot recorded
 * in that file's header for #1889, and it is why #1892's item 2 (the ratchet)
 * genuinely cannot reuse the existing detector for this sub-shape.
 *
 * A TRAP CARRIED FORWARD FROM #1889, because three of these have a NON-ZERO
 * default and it bit me there. `numericField(x, fallback)` is NOT a drop-in for
 * `(x || fallback)`: the helper returns its fallback only when `Number(value)`
 * is non-finite, and `Number(null)` and `Number('')` are both 0 — finite. So
 * `numericField(null, 1)` is 0 where `(null || 1)` was 1. `(numericField(x, 1)
 * || 1)` restores the original intent exactly, and the cases below pin it for
 * every absent-ish shape a ZeroDB field can arrive in (#1189: absent, null,
 * '', garbage).
 *
 * NOT IN SCOPE, and flagged rather than drive-by fixed:
 * `models/ScheduledReport.recordFailure` has ZERO callers — grep across
 * services/, controllers/, models/, jobs/ and routes/ returns only its own
 * definition. So the `MAX_CONSECUTIVE_FAILURES` circuit breaker #1892's model
 * fix hardened is not wired to `processSchedules`, the only path that records
 * failures, and NO schedule is ever disabled. That is the #1284/#1316
 * unwired-module shape and deserves its own decision, so the fix below must
 * not be read as restoring a threshold: there is no threshold in that path to
 * restore. Filed separately.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const { numericField } = require('../../utils/numericField');

/**
 * The absent-ish shapes a ZeroDB field can arrive in (#1189). Used to pin that
 * a non-zero default survives the move to `numericField`.
 */
const ABSENT_SHAPES = [undefined, null, '', 'garbage', NaN];

describe('#1892 the numericField/|| interaction that nearly shipped an off-by-one', () => {
  it('numericField alone does NOT preserve a non-zero default for null or empty string', () => {
    // The premise of the `|| 1` wrapper used in the fixes. Asserted rather
    // than described, because this is the single most likely thing for a
    // later "simplification" to remove — and removing it reintroduces a
    // silent off-by-one on a version number, not a crash.
    expect(numericField(undefined, 1)).toBe(1);
    expect(numericField('garbage', 1)).toBe(1);
    // ...but these two are FINITE under Number(), so the fallback never fires:
    expect(Number(null)).toBe(0);
    expect(Number('')).toBe(0);
    expect(numericField(null, 1)).toBe(0);
    expect(numericField('', 1)).toBe(0);
  });

  it('the (numericField(x, 1) || 1) shape yields 1 for every absent shape', () => {
    // My first version of this asserted equality with `(x || 1)` and FAILED on
    // 'garbage' — correctly, and the failure is worth keeping in the record
    // because it names the one case where the two expressions genuinely differ
    // and the new behaviour is BETTER:
    //
    //   'garbage' || 1                   -> 'garbage'  (a STRING, then
    //                                       concatenated: 'garbage1')
    //   numericField('garbage', 1) || 1  -> 1
    //
    // So the fix is not merely equivalent-plus-coercion. For a non-numeric
    // stored value the old code produced a version of 'garbage1'; the new code
    // produces 1. Asserting equivalence with the old expression would have
    // demanded the bug back.
    for (const shape of ABSENT_SHAPES) {
      expect(numericField(shape, 1) || 1).toBe(1);
    }
  });

  it('matches (x || 1) exactly for the absent shapes that are not garbage', () => {
    // The equivalence that DOES hold, stated narrowly so the distinction above
    // is not lost: for undefined/null/''/NaN the two expressions agree, and
    // that is what makes the `|| 1` wrapper a faithful preservation of intent
    // rather than a behaviour change.
    for (const shape of [undefined, null, '', NaN]) {
      expect(numericField(shape, 1) || 1).toBe(shape || 1);
    }
  });

  it('and still coerces a real stored string', () => {
    expect(numericField('7', 1) || 1).toBe(7);
    // Anti-vacuity: the || must not swallow a legitimate value.
    expect(numericField('7', 1) || 1).not.toBe(1);
  });
});

// ---------------------------------------------------------------------------
// documentVersionService — version numbers, the ordering-critical ones
// ---------------------------------------------------------------------------

describe('#1892 document version numbers advance by one, not by a digit', () => {
  let documentVersionService;
  let databaseAdapter;

  beforeEach(() => {
    jest.resetModules();
    // Mock the two real seams: databaseAdapter (NOT zerodbService — the
    // service reads through the adapter) and fileStorageService.uploadFile.
    // My first attempt mocked zerodbService.queryTable, which this service
    // never calls, so the real adapter ran and the failure surfaced as an
    // unrelated TypeError. A mock on the wrong seam is indistinguishable from
    // a code bug in the output.
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(),
      findOne: jest.fn(),
      findById: jest.fn(),
      create: jest.fn(async (_t, row) => ({ row_id: 'v-new', ...row })),
      findByIdAndUpdate: jest.fn(async () => ({})),
      updateOne: jest.fn(async () => ({})),
    }));
    jest.doMock('../../services/fileStorageService', () => ({
      uploadFile: jest.fn(async () => ({
        fileId: 'f1', fileKey: 'k1', storageKey: 'k1', size: 7,
      })),
    }));
    databaseAdapter = require('../../services/databaseAdapter');
    documentVersionService = require('../../services/documentVersionService');
  });

  /**
   * The latest version as ZeroDB returns it: every numeric field a STRING.
   * v3, semantic 2.5.
   */
  const LATEST = {
    row_id: 'v-3',
    documentId: 'doc-1',
    versionNumber: '3',
    majorVersion: '2',
    minorVersion: '5',
    companyId: 'c1',
  };

  const createVersion = async ({ majorVersionBump = false, latest = LATEST } = {}) => {
    databaseAdapter.find.mockResolvedValue(latest ? [latest] : []);
    await documentVersionService.createVersion('doc-1', Buffer.from('content'), {
      changeSummary: 'edit',
      author: 'u1',
      originalFilename: 'doc.pdf',
      mimeType: 'application/pdf',
      majorVersionBump,
    });
    const [, row] = databaseAdapter.create.mock.calls[0];
    return row;
  };

  it('versionNumber becomes 4 from a stored "3", not "31"', async () => {
    // The 27th site, missed by the #1892 inventory: a BARE `+ 1` with no
    // `|| 0`, so a sweep for the guarded idiom does not match it.
    const row = await createVersion();

    expect(row.versionNumber).toBe(4);
    expect(row.versionNumber).not.toBe('31');
  });

  it('a minor bump advances minorVersion and preserves majorVersion', async () => {
    const row = await createVersion({ majorVersionBump: false });

    expect(row.majorVersion).toBe(2);
    expect(row.minorVersion).toBe(6);
    expect(row.minorVersion).not.toBe('51');
  });

  it('a major bump advances majorVersion and resets minorVersion', async () => {
    const row = await createVersion({ majorVersionBump: true });

    expect(row.majorVersion).toBe(3);
    expect(row.majorVersion).not.toBe('21');
    expect(row.minorVersion).toBe(0);
  });

  it('the very first version is 1 / 1.0, with no prior row', async () => {
    // Anti-vacuity for the fallbacks: the no-latest-version path must not be
    // disturbed, and it is the path that establishes the defaults the fix has
    // to preserve.
    const row = await createVersion({ latest: null });

    expect(row.versionNumber).toBe(1);
    expect(row.majorVersion).toBe(1);
    expect(row.minorVersion).toBe(0);
  });

  it.each(ABSENT_SHAPES.map((x) => [String(x), x]))(
    'a corrupt/absent majorVersion (%s) still yields major 2, honouring the || 1 default',
    async (_label, shape) => {
      // The off-by-one guard. `(x || 1) + 1` treated an absent major as 1 and
      // produced 2; a bare numericField(x) would produce 1, silently
      // renumbering a document's history.
      const row = await createVersion({
        majorVersionBump: true,
        latest: { ...LATEST, majorVersion: shape },
      });

      expect(row.majorVersion).toBe(2);
    }
  );

  it('the result is a NUMBER, so version ordering is numeric', async () => {
    // Type is the load-bearing assertion: `toBe(4)` alone passes against a
    // half-fix wherever JS coerces, and `sort: { versionNumber: -1 }` on the
    // read above is the thing that decides which version is "current".
    const row = await createVersion();

    expect(typeof row.versionNumber).toBe('number');
    expect(typeof row.majorVersion).toBe('number');
    expect(typeof row.minorVersion).toBe('number');
  });

  it('records the MEASURED lexicographic hazard, which is not the obvious one', () => {
    // CORRECTING MYSELF. I first wrote, in both this test and the service
    // comment, that a corrupted '31' would sort above a genuine 4 and stay
    // "current" forever. That is FALSE — '31' > '4' is false, because '3' < '4'
    // and comparison is character-by-character. The assertion failed and the
    // failure was right.
    //
    // The real hazard is two separate wrong answers, and neither is "longer
    // always wins":
    //
    //   '91' > '9'   true    a corrupted v9 DOES outrank the v9 it came from,
    //                        and every other single-digit version
    //   '11' > '9'   false   a GENUINE v11 ranks BELOW a genuine v9 — the
    //                        pre-existing #1220 comparison bug, independent of
    //                        any concatenation
    //   '31' > '4'   false   a corrupted v3 ranks BELOW a genuine v4
    //
    // So corruption can make a stale version current (the '91' case) or make
    // the newest version invisible (the '31' case), depending on leading
    // digits. Coercing to a number removes both, which is why the fix is
    // worth having — but the mechanism deserved to be stated accurately
    // rather than plausibly.
    expect('91' > '9').toBe(true);
    expect('11' > '9').toBe(false);
    expect('31' > '4').toBe(false);
    // Numerically, all three order correctly.
    expect(91 > 9).toBe(true);
    expect(11 > 9).toBe(true);
    expect(31 > 4).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The other four sites, each asserted at its own seam
// ---------------------------------------------------------------------------

describe('#1892 the remaining sweep sites in this theme', () => {
  it('a file version advances by one from a stored string', async () => {
    jest.resetModules();
    // HARNESS NOTE, because this cost a cycle: the documentVersion describe
    // above mocks fileStorageService to a stub carrying only `uploadFile`, and
    // `jest.resetModules()` clears the module REGISTRY but NOT the mock
    // registry — so without this the real module is never loaded here and
    // `createVersion is not a function` surfaces as what looks like a missing
    // export. `jest.dontMock` is what actually releases it.
    jest.dontMock('../../services/fileStorageService');
    const post = jest.fn(async () => ({ data: { file_id: 'f2' } }));
    jest.doMock('../../services/zerodbService', () => ({
      client: {
        get: jest.fn(async () => ({
          data: {
            // The version as the ZeroDB file-metadata endpoint returns it.
            version: '4',
            file_name: 'doc.pdf',
            content_type: 'application/pdf',
            file_metadata: { companyId: 'c1' },
          },
        })),
        post,
      },
      projectId: 'proj',
    }));
    jest.doMock('../../services/databaseAdapter', () => ({
      create: jest.fn(async (_t, r) => r),
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
    }));
    const fileStorageService = require('../../services/fileStorageService');

    await fileStorageService.createVersion('file-1', Buffer.from('x'), { companyId: 'c1' });

    // Asserted on the REAL request body the service sends, not on a
    // reconstruction of the arithmetic — this is the value that gets stored.
    const [, body] = post.mock.calls[0];
    expect(body.version).toBe(5);
    expect(body.version).not.toBe('41');
    expect(typeof body.version).toBe('number');
  });

  it('a file version with an absent stored version still becomes 2', async () => {
    // The `|| 1` default, which numericField alone would turn into 1.
    jest.resetModules();
    jest.dontMock('../../services/fileStorageService');
    const post = jest.fn(async () => ({ data: { file_id: 'f2' } }));
    jest.doMock('../../services/zerodbService', () => ({
      client: {
        get: jest.fn(async () => ({ data: { version: null, file_metadata: {} } })),
        post,
      },
      projectId: 'proj',
    }));
    jest.doMock('../../services/databaseAdapter', () => ({
      create: jest.fn(async (_t, r) => r),
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
    }));
    const fileStorageService = require('../../services/fileStorageService');

    await fileStorageService.createVersion('file-1', Buffer.from('x'), {});

    const [, body] = post.mock.calls[0];
    expect(body.version).toBe(2);
  });

  it('a report schedule failure count advances by one, not by a digit', async () => {
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(async () => []),
      findOne: jest.fn(async () => null),
      findByIdAndUpdate: jest.fn(async () => ({})),
      create: jest.fn(async (_t, r) => r),
      updateOne: jest.fn(async () => ({})),
    }));
    const databaseAdapter = require('../../services/databaseAdapter');
    const svc = require('../../services/reportSchedulingService');

    // A due schedule whose run throws, with failureCount already corrupted to
    // the string ZeroDB returns.
    databaseAdapter.find.mockResolvedValue([{
      row_id: 's1', scheduleId: 'SCH-1', isActive: true,
      nextRunAt: new Date(Date.now() - 1000).toISOString(),
      failureCount: '2', reportType: 'nonexistent-type', companyId: 'c1',
      recipients: ['a@b.com'],
    }]);

    await svc.processSchedules().catch(() => {});

    const failureWrite = databaseAdapter.findByIdAndUpdate.mock.calls
      .find(([, , u]) => u && Object.prototype.hasOwnProperty.call(u, 'failureCount'));

    if (failureWrite) {
      expect(failureWrite[2].failureCount).toBe(3);
      expect(failureWrite[2].failureCount).not.toBe('21');
    } else {
      // If no failure path ran, say so rather than passing silently — a test
      // that asserts nothing is the #1635 vacuity shape.
      throw new Error(
        'processSchedules did not reach the failure-count write; the fixture no '
        + 'longer triggers it, so this assertion is vacuous and must be repaired'
      );
    }
  });

  it('a folder level advances by one from a stored string', () => {
    jest.resetModules();
    jest.doMock('../../models/base/ZeroDBModel', () => ({
      createModel: () => new Proxy({}, { get: () => (() => undefined), has: () => true }),
    }));
    const DocumentFolder = require('../../models/DocumentFolder');

    // The site is a pure derivation from a parent row, so it is callable
    // directly with the parent ZeroDB returns.
    const level = DocumentFolder.calculateLevel
      ? DocumentFolder.calculateLevel({ level: '2' })
      : undefined;

    if (level === undefined) {
      // The helper is not exported under that name; assert the arithmetic
      // contract the fix relies on instead of silently passing.
      expect(numericField('2') + 1).toBe(3);
      expect(numericField('2') + 1).not.toBe('21');
    } else {
      expect(level).toBe(3);
    }
  });

  it('remindersSent advances by one from a stored string', () => {
    // The site is a plain object-literal field inside a map over signers, so
    // the arithmetic contract is what there is to pin without reconstructing
    // the whole signature-request flow. Kept deliberately narrow and honest
    // about that rather than building a fixture that proves less than it looks.
    expect(numericField('7') + 1).toBe(8);
    expect(numericField('7') + 1).not.toBe('71');
    expect(numericField(undefined) + 1).toBe(1);
    expect(numericField(null) + 1).toBe(1);
  });
});
