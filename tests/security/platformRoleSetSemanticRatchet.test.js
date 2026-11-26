'use strict';

/**
 * Issue #1148 (follow-up to PR #1519) — the role-set half.
 *
 * WHAT #1519 DID, AND WHAT IT LEFT
 *
 * #1519 consolidated the nine local `assertCompanyParam` copies into one shared
 * helper in middleware/companyScope.js. That was the function half of #1148 and
 * it is done. This file closes the half #1519's own write-up names as out of
 * scope, and which is what #1148's severity note is actually about: "if the
 * role-set definition ever needs a correction, every local copy needs an
 * individual, manual fix instead of inheriting it for free".
 *
 * Six local copies of the TENANCY ROLE SET survived #1519 on main at 5222b690:
 *
 *   advancedAnalyticsController.js:15    LIVE (isPlatformCaller, used at :458)
 *   riskAssessmentController.js:18       LIVE (isPlatformCaller, used at :254/:277)
 *   dataRoomReconstructController.js:27  LIVE (isPlatformCaller, used at :66)
 *   apiKeyController.js:196              LIVE (used at :216)
 *   financialAnalyticsController.js:13   DEAD — #1519 removed its only caller
 *   fundraisingAnalyticsController.js:12 DEAD — #1519 removed its only caller
 *
 * WHY THE EXISTING GUARD DOES NOT SEE ANY OF THEM
 *
 * tests/security/platformRoleBoundary.test.js already asserts "no file
 * redefines the TENANCY role set locally". It was written during #1007 and is
 * credited with catching webhookController's function-local `ADMIN_ROLES_950`,
 * which a name-based grep had missed. It greps for the literal:
 *
 *     = new Set(['admin', 'superadmin', 'super_admin'])
 *
 * i.e. the THREE-element, PRE-#1007 spelling. #1007's entire purpose was to
 * drop `'admin'` from that set, so every local copy written AFTER #1007 landed
 * naturally has two elements and is invisible to the guard built to prevent it.
 * The guard can only ever catch a regression to the OLD wording, never a fresh
 * duplicate of the CORRECTED wording.
 *
 * apiKeyController.js:196 escaped twice over: two elements AND in the opposite
 * order (`['super_admin', 'superadmin']`). Even a two-element grep written
 * today would miss it unless someone thought to try both orderings.
 *
 * That is the third repetition of one lesson in this effort — webhookController's
 * ADMIN_ROLES_950, kycController's 24th copy re-added after the consolidation,
 * and #1081's 9 bare string comparisons. A search written against one SPELLING
 * of a value cannot see another spelling of the same value.
 *
 * SO THIS RATCHET MATCHES THE VALUE SEMANTICALLY
 *
 * Any `new Set([...])` whose members are the platform-role vocabulary, under
 * any member ordering, quoting style or whitespace. There is no source form to
 * hide behind.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const companyScope = require('../../middleware/companyScope');

/**
 * The one file that is SUPPOSED to define the set.
 */
const SOURCE_OF_TRUTH = 'middleware/companyScope.js';

/**
 * controllers/SPV.js is the one legitimate exception, carried over from #1007.
 * Its SPV_LIFECYCLE_ADMIN_ROLES answers a DIFFERENT question — "may this role
 * perform this privileged SPV lifecycle action" (cancel, closing->wired), where
 * plain `admin` is legitimately a yes — and those guards contain no company
 * comparison at all. Allowlisted by NAME, so a set named for tenancy cannot
 * hide behind the exemption.
 */
const ALLOWED_FILES = new Set(['controllers/SPV.js']);

/** The spellings of the platform tier. */
const PLATFORM_MEMBERS = ['superadmin', 'super_admin'];

/**
 * Strip `//` line comments and block comments before scanning.
 *
 * Deliberate, and the same choice tests/security/bareAdminRoleComparisonGuard.test.js
 * made for the same reason: nearly every file corrected by #1007 carries an
 * explanatory comment QUOTING the literal it used to contain
 * (`// ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`). Counting
 * those would make a fixed file look unfixed, make this ratchet un-passable,
 * and therefore make it worthless. Two cases below prove the stripping does not
 * blind the detector to live code sitting under such a comment.
 */
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

/**
 * Find every `new Set([...])` that is a tenancy role set, regardless of how it
 * is spelled.
 *
 * A set qualifies when it contains a super-admin spelling AND every member is
 * drawn from the known tenancy-role vocabulary. The second condition is what
 * keeps `new Set(['super_admin','superadmin','admin','founder','accountant'])`
 * (accountantController's QUEUE_READ_ROLES) out: that answers "who may read the
 * accountant queue", a different question, and narrowing it would be a
 * behaviour change rather than a de-duplication.
 */
const findLocalRoleSets = (rawSrc) => {
  const src = stripComments(rawSrc);
  const hits = [];
  const re = /new\s+Set\s*\(\s*\[([^\]]*)\]\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const members = m[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"`]|['"`]$/g, '').toLowerCase())
      .filter(Boolean);
    if (!members.length) continue;
    const KNOWN = new Set(['admin', ...PLATFORM_MEMBERS]);
    const isRoleSet =
      members.some((r) => PLATFORM_MEMBERS.includes(r)) &&
      members.every((r) => KNOWN.has(r));
    if (isRoleSet) hits.push({ index: m.index, members });
  }
  return hits;
};

const sourceFiles = () =>
  execSync(
    'git ls-files controllers routes services middleware models | grep "\\.js$" || true',
    { cwd: REPO_ROOT }
  )
    .toString()
    .trim()
    .split('\n')
    .filter(Boolean);

// ---------------------------------------------------------------------------
// The detector itself must be proven before it is trusted
// ---------------------------------------------------------------------------

describe('Issue #1148: the semantic detector sees what the hard-coded grep could not', () => {
  it('fires on the exact two-element spelling that survived #1007', () => {
    // Verbatim from financialAnalyticsController.js:13 et al on main.
    const hits = findLocalRoleSets(
      "const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);"
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].members).toEqual(['superadmin', 'super_admin']);
  });

  it('fires on the REVERSED ordering that escaped twice over', () => {
    // Verbatim from apiKeyController.js:196. The reason an order-sensitive
    // grep — even one updated to two elements today — would still miss it.
    const hits = findLocalRoleSets(
      "const PLATFORM_ROLES = new Set(['super_admin', 'superadmin']);"
    );
    expect(hits).toHaveLength(1);
    expect(hits[0].members).toEqual(['super_admin', 'superadmin']);
  });

  it('still fires on the OLD three-element spelling the #1007 guard greps for', () => {
    // Regressing to the pre-#1007 wording must not become invisible just
    // because the detector was generalised.
    expect(
      findLocalRoleSets("const ADMIN_ROLES = new Set(['admin', 'superadmin', 'super_admin']);")
    ).toHaveLength(1);
  });

  it('fires regardless of quoting style and whitespace', () => {
    expect(findLocalRoleSets('const R = new Set(["super_admin","superadmin"]);')).toHaveLength(1);
    expect(
      findLocalRoleSets("const R = new Set([ 'super_admin' ,\n  'superadmin' ]);")
    ).toHaveLength(1);
    expect(findLocalRoleSets('const R = new Set([`superadmin`, `super_admin`]);')).toHaveLength(1);
  });

  it('does not fire on unrelated Sets', () => {
    expect(findLocalRoleSets("new Set(['pending', 'approved'])")).toEqual([]);
    expect(findLocalRoleSets('new Set()')).toEqual([]);
    expect(findLocalRoleSets("new Set(['admin', 'manager', 'employee'])")).toEqual([]);
  });

  it('does not fire on a role set answering a DIFFERENT question', () => {
    // accountantController's QUEUE_READ_ROLES. Narrowing it would change
    // behaviour, not remove duplication, so the detector must leave it alone.
    expect(
      findLocalRoleSets(
        "const QUEUE_READ_ROLES = new Set(['super_admin', 'superadmin', 'admin', 'founder', 'accountant']);"
      )
    ).toEqual([]);
  });

  it('ignores the literal when it appears only inside a COMMENT', () => {
    // The shape the #1007 remediation left in ~20 files.
    expect(
      findLocalRoleSets(
        '// this file used to define its own\n' +
          "// `ADMIN_ROLES = new Set(['admin','superadmin','super_admin'])`. 23 files carried\n" +
          'const ADMIN_ROLES = PLATFORM_ROLES;\n'
      )
    ).toEqual([]);
    expect(findLocalRoleSets("/* old: new Set(['superadmin','super_admin']) */\n")).toEqual([]);
  });

  it('still fires on LIVE code sitting right under such a comment', () => {
    // The real risk of stripping comments is blinding the detector. This is
    // the proof that the exclusion buys passability without buying vacuity.
    const hits = findLocalRoleSets(
      "// historical: new Set(['admin','superadmin','super_admin'])\n" +
        "const PLATFORM_ROLES = new Set(['superadmin', 'super_admin']);\n"
    );
    expect(hits).toHaveLength(1);
  });

  it('a trailing comment on the same line does not hide the code before it', () => {
    expect(
      findLocalRoleSets("const R = new Set(['superadmin', 'super_admin']); // local copy\n")
    ).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The ratchet
// ---------------------------------------------------------------------------

describe('Issue #1148: only companyScope defines the tenancy role set', () => {
  it('found files to scan — the ratchet is not vacuous', () => {
    expect(sourceFiles().length).toBeGreaterThan(50);
  });

  it('companyScope itself still defines it, so the ratchet has a subject', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, SOURCE_OF_TRUTH), 'utf8');
    expect(findLocalRoleSets(src).length).toBeGreaterThanOrEqual(1);
  });

  it('no other file redefines it, in ANY spelling', () => {
    const offenders = [];
    for (const rel of sourceFiles()) {
      if (rel === SOURCE_OF_TRUTH || ALLOWED_FILES.has(rel)) continue;
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs)) continue;
      const hits = findLocalRoleSets(fs.readFileSync(abs, 'utf8'));
      if (hits.length) {
        offenders.push(`${rel} -> ${hits.map((h) => h.members.join('|')).join(', ')}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the SPV.js exemption still names its set for the LIFECYCLE question', () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'controllers/SPV.js'), 'utf8');
    expect(src).toContain('SPV_LIFECYCLE_ADMIN_ROLES');
  });

  it('ADMIN_ROLES remains the SAME OBJECT as PLATFORM_ROLES', () => {
    // #1519's refactor is behaviour-preserving only because #1007 collapsed
    // these two sets. Pinned here too: if they ever diverge, the five sites
    // #1519 merged change authorization silently.
    expect(companyScope.ADMIN_ROLES).toBe(companyScope.PLATFORM_ROLES);
    expect(companyScope.PLATFORM_ROLES.has('admin')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The four live sites keep behaving, now through the shared predicate
// ---------------------------------------------------------------------------

describe('Issue #1148: the four live call sites resolve through isPlatformRole', () => {
  const MIGRATED = [
    'controllers/advancedAnalyticsController.js',
    'controllers/riskAssessmentController.js',
    'controllers/dataRoomReconstructController.js',
    'controllers/apiKeyController.js'
  ];

  it.each(MIGRATED)('%s imports isPlatformRole from companyScope', (rel) => {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    expect(src).toMatch(/isPlatformRole/);
    expect(src).toMatch(/require\(['"]\.\.\/middleware\/companyScope['"]\)/);
  });

  it.each(MIGRATED)('%s no longer reads a role via a bare Set .has()', (rel) => {
    // #1175: PLATFORM_ROLES holds only lowercase members, so a raw .has() on a
    // role read from a stored user record silently DENIES a correctly
    // privileged caller. Three of these four re-derived the normalisation by
    // hand, and apiKeyController did it a fourth, different way. One predicate
    // means one normalisation.
    const src = stripComments(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    expect(src).not.toMatch(/(PLATFORM_ROLES|ADMIN_ROLES)\s*\.\s*has\s*\(/);
  });

  it('the two DEAD declarations #1519 orphaned are gone', () => {
    // #1519 removed the only caller of each but left the declaration behind.
    // A dead tenancy role set is a trap: the next person to need a platform
    // check in these files finds a local one already sitting there.
    for (const rel of [
      'controllers/financialAnalyticsController.js',
      'controllers/fundraisingAnalyticsController.js'
    ]) {
      const src = stripComments(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
      expect(src).not.toMatch(/const\s+PLATFORM_ROLES\s*=/);
    }
  });
});

// ---------------------------------------------------------------------------
// Behavioural proof, not just structural: the migrated predicates still gate
// ---------------------------------------------------------------------------

describe('Issue #1148: isPlatformRole gates these sites exactly as before', () => {
  const { isPlatformRole } = companyScope;

  it('admits both super-admin spellings', () => {
    expect(isPlatformRole('super_admin')).toBe(true);
    expect(isPlatformRole('superadmin')).toBe(true);
  });

  it('admits them in any CASING — which three of the four did not before', () => {
    expect(isPlatformRole('SUPER_ADMIN')).toBe(true);
    expect(isPlatformRole('Super_Admin')).toBe(true);
    expect(isPlatformRole('SuperAdmin')).toBe(true);
  });

  it('still refuses a company-scoped admin (#1007/#1008)', () => {
    expect(isPlatformRole('admin')).toBe(false);
    expect(isPlatformRole('ADMIN')).toBe(false);
  });

  it('refuses the other roles and every falsy input', () => {
    ['founder', 'manager', 'employee', 'investor', 'client', 'accountant'].forEach((r) => {
      expect(isPlatformRole(r)).toBe(false);
    });
    [undefined, null, '', 0, false].forEach((v) => {
      expect(isPlatformRole(v)).toBe(false);
    });
  });
});

describe('Issue #1148: the migrated modules still load', () => {
  it.each([
    ['advancedAnalyticsController', '../../controllers/advancedAnalyticsController'],
    ['riskAssessmentController', '../../controllers/riskAssessmentController'],
    ['dataRoomReconstructController', '../../controllers/dataRoomReconstructController'],
    ['apiKeyController', '../../controllers/apiKeyController'],
    ['financialAnalyticsController', '../../controllers/financialAnalyticsController'],
    ['fundraisingAnalyticsController', '../../controllers/fundraisingAnalyticsController']
  ])('%s', (_label, modPath) => {
    expect(() => require(modPath)).not.toThrow();
  });
});
