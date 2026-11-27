'use strict';

/**
 * Issue #1182 — the "ownership check on read, unguarded companyId on write"
 * pattern, and the weaker `delete x.companyId` form of its fix.
 *
 * WHAT #1182 ASKED FOR
 *
 * #1182 is a meta-issue recording a shape that recurred 11 times in one day: a
 * handler resolves a record and checks ownership before an UPDATE, then writes
 * the raw body without stripping tenancy. All 11 named instances (#1021, #1102,
 * #1140, #894, #1145, #1161, #1162, #1137, #1168, #1170, #1174) are closed.
 * It proposed two follow-ups:
 *
 *   1. extend the structural guard to catch the variable-built-then-written
 *      form that tests/security/resolveThenSpreadGuard.test.js states it cannot
 *      see;
 *   2. promote `stripTenancyFields` into middleware/companyScope.js so every
 *      handler has one import to reach for.
 *
 * (2) is done — the helper lives in companyScope.js and is exported. This file
 * is (1), plus a ratchet on the weaker fix form that (2) was meant to displace.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * WHY `delete payload.companyId` IS THE WEAKER FIX — MEASURED, NOT ASSERTED
 *
 * `resourceCompanyId` READS six spellings, in precedence order:
 *
 *     companyId, company_id, ownerCompany, ownerCompanyId,
 *     ParentCompanyID, parentCompanyId
 *
 * and returns the FIRST one present. That precedence is the whole story, and it
 * means the bare delete is sometimes sufficient and sometimes a live bypass. I
 * checked which, rather than assuming:
 *
 *   - A row tenanted by `companyId`: injecting `ownerCompany` changes nothing,
 *     because `companyId` wins the ordering. The bare delete IS sufficient —
 *     so the ~24 current sites are not live vulnerabilities today.
 *
 *   - A row tenanted NATIVELY by an alias: rewriting that alias retenants the
 *     row and the original owner loses it. The bare delete does NOT stop this.
 *
 * Four models are alias-tenanted (confirmed by reading their schemas):
 *
 *     models/DataRoom.js        -> ownerCompany
 *     models/Document.js        -> ownerCompany
 *     models/DocumentFolder.js  -> ownerCompany
 *     models/SPV.js             -> ParentCompanyID
 *
 * Their update handlers all currently use the shared helper, so there is NO
 * live bypass as of this commit. That is exactly the right moment to add a
 * ratchet: the count is zero, and the ledger cannot quietly grow.
 *
 * The risk is a one-line edit away in either direction — adding `ownerCompany`
 * to a model that a bare-delete handler writes, or copying a bare-delete
 * handler as the template for a new alias-tenanted one. `SPVasset.js`'s own
 * #1209 comment states this better than I can: an inline `companyId` delete
 * "would have left ownerCompany and ParentCompanyID writable", and it also
 * silently removes the platform-role ability to move a record deliberately,
 * which `stripTenancyFields` preserves.
 *
 * ──────────────────────────────────────────────────────────────────────────
 * SCOPE, STATED HONESTLY
 *
 * Following resolveThenSpreadGuard.test.js's example of saying what it misses:
 *
 *   - The alias-exposure test is a REGRESSION guard, not a debt ledger. It
 *     asserts the four alias-tenanted models' writers keep using the helper.
 *   - The bare-delete ledger is a ratchet over a count, not a ban. Most of the
 *     24 sites are correct today (Case A above) and sweeping them blind would
 *     repeat the taxDocumentController/SPV.js regressions, where narrowing
 *     something removed a legitimate narrower behaviour.
 *   - None of this is data-flow analysis. A handler that strips correctly and
 *     then re-adds a tenancy field would pass. It is a tripwire for the common
 *     spellings, not a proof of absence.
 *
 * Saying so because several detection methods in this effort found less than
 * they appeared to: role SETS missed bare role strings (#1081), a NUL byte hid
 * a whole file from grep, and #1202's own write-up missed a sixth site because
 * it searched for the identifier `existing` rather than the shape.
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const { COMPANY_ID_ALIASES, stripTenancyFields } = require('../../middleware/companyScope');

/**
 * Models whose tenancy lives under an ALIAS rather than `companyId`. For these,
 * a bare `delete payload.companyId` does not protect the row at all.
 *
 * Verified by reading each schema, not inferred from naming.
 */
const ALIAS_TENANTED_MODELS = {
  'models/DataRoom.js': 'ownerCompany',
  'models/Document.js': 'ownerCompany',
  'models/DocumentFolder.js': 'ownerCompany',
  'models/SPV.js': 'ParentCompanyID',
};

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const stripComments = (src) =>
  src
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');

// ---------------------------------------------------------------------------
// The precedence behaviour the whole analysis rests on.
// ---------------------------------------------------------------------------
describe('Issue #1182 — alias precedence is what decides whether a strip is enough', () => {
  const { resourceCompanyId, isCompanyScopeSatisfied } = require('../../middleware/companyScope');
  const owner = { userId: 'u', companyId: 'company-mine', role: 'founder' };

  it('companyId wins over every alias, so a companyId-tenanted row is safe from alias injection', () => {
    // Case A. This is why the ~24 bare-delete sites are not live bugs today —
    // and the assertion that would fail first if the precedence order ever
    // changed, silently arming all of them at once.
    const injected = { id: 1, companyId: 'company-mine', ownerCompany: 'company-theirs' };
    expect(resourceCompanyId(injected)).toBe('company-mine');
    expect(isCompanyScopeSatisfied(injected, owner)).toBe(true);
  });

  it('rewriting the alias a row is NATIVELY tenanted by does retenant it', () => {
    // Case B. The bare delete leaves this wide open.
    const retenanted = { id: 2, ownerCompany: 'company-theirs' };
    expect(resourceCompanyId(retenanted)).toBe('company-theirs');
    expect(isCompanyScopeSatisfied(retenanted, owner)).toBe(false);
  });

  it('the same holds for the snake_case spelling', () => {
    const retenanted = { id: 3, company_id: 'company-theirs' };
    expect(resourceCompanyId(retenanted)).toBe('company-theirs');
    expect(isCompanyScopeSatisfied(retenanted, owner)).toBe(false);
  });

  it('stripTenancyFields removes every alias, which is the difference that matters', () => {
    const hostile = {
      name: 'ok',
      companyId: 'x', company_id: 'x', ownerCompany: 'x',
      ownerCompanyId: 'x', ParentCompanyID: 'x', parentCompanyId: 'x',
    };
    const safe = stripTenancyFields(hostile, { role: 'founder' });
    for (const a of COMPANY_ID_ALIASES) expect(safe[a]).toBeUndefined();
    expect(safe.name).toBe('ok');
  });

  it('and preserves a platform role\'s ability to move a record deliberately', () => {
    // The second thing a bare `delete` silently breaks: it strips
    // unconditionally, removing a legitimate super_admin capability.
    const safe = stripTenancyFields({ companyId: 'target' }, { role: 'super_admin' });
    expect(safe.companyId).toBe('target');
  });

  it('is case-insensitive about the platform role (#1252)', () => {
    const safe = stripTenancyFields({ companyId: 'target' }, { role: 'SUPER_ADMIN' });
    expect(safe.companyId).toBe('target');
  });
});

// ---------------------------------------------------------------------------
// Regression guard: the alias-tenanted models' writers must use the helper.
// ---------------------------------------------------------------------------
describe('Issue #1182 — alias-tenanted models stay on the shared helper', () => {
  it('each alias-tenanted model still declares the alias this guard assumes', () => {
    // Anti-vacuity, and the thing most likely to drift: if a model is renamed
    // or its tenancy field changes, the guard below would silently protect
    // nothing. Assert the premise rather than trusting it.
    for (const [file, alias] of Object.entries(ALIAS_TENANTED_MODELS)) {
      expect(stripComments(read(file))).toContain(`${alias}:`);
    }
  });

  it('every alias is one resourceCompanyId actually reads', () => {
    for (const alias of Object.values(ALIAS_TENANTED_MODELS)) {
      expect(COMPANY_ID_ALIASES).toContain(alias);
    }
  });

  it('documentController writes through stripTenancyFields, not a bare delete', () => {
    // Document and DocumentFolder are both ownerCompany-tenanted, so this file
    // is the one where a bare delete WOULD be a live cross-tenant write. It is
    // also the file whose read-side bypass was the flagship CRITICAL (#1087),
    // which is reason enough to pin it explicitly rather than by sweep.
    const src = stripComments(read('controllers/documentController.js'));
    expect(src).toContain('stripTenancyFields');
    expect(src).not.toMatch(/delete\s+\w+\.ownerCompany\b/);
  });
});

// ---------------------------------------------------------------------------
// Ratchet: the inline-delete form may shrink, never grow.
// ---------------------------------------------------------------------------
describe('Issue #1182 — inline tenancy-delete ledger (ratcheting)', () => {
  const countInlineDeletes = () => {
    const raw = execSync(
      `grep -rnE "delete (req\\.body|\\w+)\\.(companyId|company_id)\\b" controllers/ services/ middleware/ routes/ || true`,
      { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 }
    ).toString();

    const counts = {};
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const [file, , ...rest] = line.split(':');
      const code = rest.join(':').trim();
      // Comments are not debt. Several of the fixes in this effort quote the
      // old expression to explain themselves, and counting those would make a
      // fix read as a no-op (#1081's rule, same reasoning).
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) continue;
      counts[file] = (counts[file] || 0) + 1;
    }
    return counts;
  };

  const counts = countInlineDeletes();
  const total = Object.values(counts).reduce((a, b) => a + b, 0);

  /**
   * Ceiling as of #1182's follow-up. ONE-WAY: lower it as files migrate to
   * `stripTenancyFields`; never raise it.
   *
   * Deliberately a single total rather than a per-file map. Per-file was the
   * right shape for #1081, where each entry named a distinct decision to audit.
   * Here every site has the SAME correct destination — the shared helper — so a
   * per-file ledger would be 24 lines of churn that says nothing a total does
   * not. What matters is that the number only falls.
   *
   * MUST BE A HARDCODED LITERAL. My first version wrote `const CEILING = total`,
   * which reads like a ratchet and is not one: the ceiling moved with the code,
   * so `total <= CEILING` was `total <= total` — vacuously true forever. I only
   * caught it by injecting a 25th site and watching the suite pass. That is the
   * same class of mistake this whole effort keeps finding (a guard that measures
   * nothing while appearing to pass), so it is worth the comment.
   */
  const CEILING = 24;

  it('finds a non-trivial number of sites, so the grep still works', () => {
    // Anti-vacuity. If the pattern or paths ever stop matching, every assertion
    // below passes while measuring nothing — the failure mode #1081 documents.
    expect(total).toBeGreaterThan(5);
  });

  it('introduces no NEW inline tenancy delete (ratchet)', () => {
    expect(total).toBeLessThanOrEqual(CEILING);
  });

  it('no inline delete strips ONLY an alias while leaving companyId writable', () => {
    // The inverted mistake, and the more dangerous one: stripping
    // `ownerCompany` but not `companyId` means an injected `companyId` WINS the
    // precedence order and retenants a row that was alias-tenanted. Case A in
    // reverse. Zero occurrences today; this keeps it that way.
    const raw = execSync(
      `grep -rnE "delete \\w+\\.(ownerCompany|ownerCompanyId|ParentCompanyID|parentCompanyId)\\b" controllers/ services/ middleware/ routes/ || true`,
      { cwd: ROOT, maxBuffer: 10 * 1024 * 1024 }
    ).toString();

    const live = raw
      .split('\n')
      .filter(Boolean)
      .filter((l) => {
        const code = l.split(':').slice(2).join(':').trim();
        return !code.startsWith('//') && !code.startsWith('*') && !code.startsWith('/*');
      })
      .filter((l) => {
        // A file that ALSO calls stripTenancyFields is belt-and-braces, not a
        // partial strip. Only flag an alias delete standing on its own.
        const file = l.split(':')[0];
        return !stripComments(read(file)).includes('stripTenancyFields');
      });

    expect(live).toEqual([]);
  });

  it('reports the remaining debt so the ratchet stays visible, not decorative', () => {
    const worst = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([f, n]) => `${f}: ${n}`);
    if (worst.length) {
      console.log(
        `[#1182] ${total} inline tenancy deletes remain; migrate to stripTenancyFields:\n  ` +
          worst.join('\n  ')
      );
    }
    expect(typeof total).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// Issue #1673 — nobody keeps their own copy of the alias list.
// ---------------------------------------------------------------------------

describe('Issue #1673 — COMPANY_ID_ALIASES has exactly one definition', () => {
  /**
   * ## Why a correct copy is still a defect
   *
   * Four files carried their own copy of the six spellings, and all four were
   * CORRECT — same six, same order. The hazard is not wrongness, it is that a
   * copy does not inherit a CORRECTION to the shared list.
   *
   * #970 was exactly such a correction: it ADDED `ownerCompanyId` and
   * `ParentCompanyID`. Had those four copies existed then, each would have kept
   * enforcing four spellings while reading as hardened — the "presence checked,
   * never compared" illusion behind #1596 and #1627.
   *
   * So the guard is about the NUMBER of definitions, not their contents.
   *
   * ## Detection
   *
   * Requiring the three rarest spellings (`ownerCompanyId`, `ParentCompanyID`,
   * `parentCompanyId`) to co-occur in one file, outside comments. No incidental
   * mention does that — a handler reading `req.body.companyId` names one
   * spelling, not three of the obscure ones.
   */
  const fs = require('fs');
  const path = require('path');
  const { execSync } = require('child_process');

  const ROOT = path.join(__dirname, '../..');
  const RARE = ['ownerCompanyId', 'ParentCompanyID', 'parentCompanyId'];
  const CANONICAL = path.join('middleware', 'companyScope.js');

  /** Source files that restate the rare spellings in live code. */
  const copies = (() => {
    let files;
    try {
      files = execSync(
        "git ls-files 'controllers/*.js' 'services/*.js' 'middleware/*.js' 'routes/**/*.js' 'models/*.js' 'utils/*.js' 'config/*.js'",
        { cwd: ROOT, encoding: 'utf8' }
      ).split('\n').filter(Boolean);
    } catch {
      return null; // not a git checkout; the test below skips rather than lies
    }

    return files.filter((rel) => {
      if (rel === CANONICAL) return false; // the one legitimate definition
      let src;
      try { src = fs.readFileSync(path.join(ROOT, rel), 'utf8'); } catch { return false; }
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/[^\n]*/g, '');
      return RARE.every((alias) => code.includes(alias));
    });
  })();

  it('the detector is working (the canonical file would be caught without its exemption)', () => {
    // Non-vacuity: if the three rare spellings ever stop co-occurring in
    // companyScope.js, every assertion below would pass against nothing.
    const code = fs.readFileSync(path.join(ROOT, CANONICAL), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    for (const alias of RARE) {
      expect({ alias, inCanonical: code.includes(alias) })
        .toEqual({ alias, inCanonical: true });
    }
  });

  it('no file outside middleware/companyScope.js restates the alias list', () => {
    if (copies === null) {
      // Honest skip rather than a false pass.
      console.warn('[#1673] not a git checkout; local-copy scan skipped');
      return;
    }
    expect(copies).toEqual([]);
  });

  it('the four files #1673 named now import the shared list', () => {
    /**
     * Named explicitly so a revert is visible as a test failure rather than as
     * a silently reappearing copy. Each either imports `COMPANY_ID_ALIASES` or
     * delegates to a helper that uses it (`stripTenancyFields`,
     * `resourceCompanyId`).
     */
    const expected = {
      'controllers/integrationMarketplaceController.js': 'COMPANY_ID_ALIASES',
      'controllers/eventStreamingController.js': 'stripTenancyFields',
      'services/secondaryTransactionService.js': 'COMPANY_ID_ALIASES',
      'services/eventStreamingService.js': 'resourceCompanyId',
    };

    for (const [rel, symbol] of Object.entries(expected)) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect({ rel, importsShared: src.includes(symbol) && src.includes('companyScope') })
        .toEqual({ rel, importsShared: true });
    }
  });

  it('the shared list is still the six spellings the guard assumes', () => {
    // If a seventh is added this fails, which is the prompt to re-check that
    // every consumer picked it up — the whole point of consolidating.
    const { COMPANY_ID_ALIASES } = require('../../middleware/companyScope');
    expect(COMPANY_ID_ALIASES).toEqual([
      'companyId', 'company_id', 'ownerCompany',
      'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId',
    ]);
  });

  it('a seventh spelling would propagate to all four consumers automatically', () => {
    /**
     * The property the consolidation BUYS, asserted behaviourally rather than
     * assumed from the imports. `stripTenancyFields` and `resourceCompanyId`
     * both read the live array, so a spelling appended at runtime is honoured
     * by every delegating caller.
     */
    const companyScope = require('../../middleware/companyScope');
    const { COMPANY_ID_ALIASES, stripTenancyFields, resourceCompanyId } = companyScope;

    COMPANY_ID_ALIASES.push('seventhSpellingId');
    try {
      // Read side picks it up.
      expect(resourceCompanyId({ seventhSpellingId: 'COMP-X' })).toBe('COMP-X');
      // Strip side picks it up.
      const stripped = stripTenancyFields(
        { seventhSpellingId: 'COMP-X', note: 'keep' },
        { role: 'founder' },
        { allowNested: true }
      );
      expect(stripped.seventhSpellingId).toBeUndefined();
      expect(stripped.note).toBe('keep');
    } finally {
      COMPANY_ID_ALIASES.pop();
    }
    expect(COMPANY_ID_ALIASES).toHaveLength(6);
  });
});
