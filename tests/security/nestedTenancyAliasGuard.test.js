'use strict';

/**
 * Issue #1627, part 2 — `stripTenancyFields` is DEPTH-1, and that contract has
 * now caused two confirmed retenanting holes.
 *
 * THE CONTRACT, AND WHY IT BIT TWICE
 *
 * `stripTenancyFields` deletes the six `COMPANY_ID_ALIASES` from the TOP LEVEL
 * of a payload. `resourceCompanyId` reads any of those spellings, so stripping
 * all six is right — at depth 1.
 *
 * But three subsystems keep a record's real tenancy NESTED:
 *
 *   fileStorage     metadata.companyId    -> #1596
 *   agentMemory     metadata.company_id   -> #1627 part 1
 *   documentAudit   metadata.companyId    -> fixed at documentAuditController:550
 *
 * For those, a top-level strip removes nothing that matters and the handler
 * reads as hardened. Both #1596 and #1627 were fixed endpoint-locally — their
 * commits touch `companyScope.js` zero times — so the primitive was never told
 * about either, and nothing in the repo would have noticed a third.
 *
 * Two instances in two unrelated subsystems is a contract problem, not a
 * coincidence. This file is the part that makes instance three a red test.
 *
 * WHY NOT JUST RECURSE — the option deliberately NOT taken
 *
 * Widening the strip is the obvious fix and is wrong to do as a side effect.
 * ~40 call sites pass `req.body` straight in, and several legitimately carry
 * nested client data containing a `companyId` that means something else: a
 * report filter naming the company to report ON, a webhook payload echoing a
 * provider's own field. Recursively deleting those would silently corrupt
 * correct requests — converting a confidentiality bug into a data-loss one,
 * the #1007 shape. It needs a per-caller audit, which is its own change.
 *
 * So the primitive REPORTS instead: `findNestedTenancyAliases` names the exact
 * dotted paths, `stripTenancyFields` warns when it sees one, and a caller that
 * has checked records the fact with `{ allowNested: true }` — an argument this
 * test can read, where a comment would drift.
 *
 * WHAT THIS GUARD ASSERTS, AND THE ONE THING IT CANNOT
 *
 * It pins the detector's behaviour, the three known nested-tenancy subsystems
 * (so a regression to a top-level-only strip in any of them fails here), and
 * the alias-list drift that let this spread. It cannot prove a brand-new
 * subsystem is safe, because "is this nested companyId the record's tenancy?"
 * is a semantic question no static check answers. It makes that question
 * visible at the moment the payload is stripped, which is the best available.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const {
  stripTenancyFields,
  findNestedTenancyAliases,
  warnOnNestedTenancyAlias,
  COMPANY_ID_ALIASES,
} = require('../../middleware/companyScope');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const TENANT = { userId: 'u1', role: 'admin', companyId: 'COMP-OWN' };
const PLATFORM = { userId: 'sa', role: 'super_admin', companyId: 'COMP-OWN' };

let warn;
beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

describe('#1627p2: the detector names the exact nested path', () => {
  it('finds a nested snake_case company_id — the spelling that retenanted a memory', () => {
    // #1627's own lesson: `company_id` is the only spelling that retenants an
    // agent memory, because getMemoryById keys on it. A detector that looked
    // only for `companyId` would have found nothing.
    expect(findNestedTenancyAliases({ metadata: { company_id: 'COMP-VICTIM' } }))
      .toEqual(['metadata.company_id']);
  });

  it('finds every alias spelling, not just the two common ones', () => {
    for (const alias of COMPANY_ID_ALIASES) {
      expect(findNestedTenancyAliases({ metadata: { [alias]: 'X' } }))
        .toEqual([`metadata.${alias}`]);
    }
  });

  it('does NOT report a TOP-level alias — stripTenancyFields already handles it', () => {
    // Reporting it would fire on essentially every call in the repo and the
    // warning would be ignored within a day.
    expect(findNestedTenancyAliases({ companyId: 'X', company_id: 'Y' })).toEqual([]);
  });

  it('walks arrays by index, so a batch payload names the offending element', () => {
    // storeMemoriesBatch's shape. `items[1].company_id` is actionable;
    // "something nested" is not.
    expect(findNestedTenancyAliases({ items: [{ name: 'a' }, { company_id: 'V' }] }))
      .toEqual(['items[1].company_id']);
  });

  it('reports several paths at once rather than stopping at the first', () => {
    const paths = findNestedTenancyAliases({
      metadata: { company_id: 'A' },
      settings: { ownerCompanyId: 'B' },
    });
    expect(paths.sort()).toEqual(['metadata.company_id', 'settings.ownerCompanyId']);
  });

  it('ignores null, undefined and empty values — those cannot retenant anything', () => {
    // resourceCompanyId skips them explicitly, so flagging them would mean
    // warning about an already-harmless payload.
    for (const val of [null, undefined, '']) {
      expect(findNestedTenancyAliases({ metadata: { companyId: val } })).toEqual([]);
    }
  });

  it('survives a cyclic payload instead of hanging', () => {
    // A request body can be constructed with a cycle; an unguarded walk would
    // hang the process rather than fail a test.
    const cyclic = { metadata: { companyId: 'X' } };
    cyclic.self = cyclic;
    expect(findNestedTenancyAliases(cyclic)).toEqual(['metadata.companyId']);
  });

  it('is depth-capped, and reports within the cap', () => {
    expect(findNestedTenancyAliases({ a: { b: { c: { ParentCompanyID: 'Z' } } } }))
      .toEqual(['a.b.c.ParentCompanyID']);
    // Far below any real tenancy field; a finding here would be noise.
    let deep = { companyId: 'X' };
    for (let i = 0; i < 12; i += 1) deep = { nest: deep };
    expect(findNestedTenancyAliases(deep)).toEqual([]);
  });

  it('returns [] for non-objects rather than throwing', () => {
    for (const bad of [null, undefined, 42, 'str', true]) {
      expect(findNestedTenancyAliases(bad)).toEqual([]);
    }
  });
});

describe('#1627p2: stripTenancyFields keeps its depth-1 behaviour exactly', () => {
  it('still strips every alias at the top level', () => {
    const payload = { name: 'keep' };
    for (const alias of COMPANY_ID_ALIASES) payload[alias] = 'EVIL';

    const safe = stripTenancyFields(payload, TENANT);

    expect(safe.name).toBe('keep');
    for (const alias of COMPANY_ID_ALIASES) expect(safe[alias]).toBeUndefined();
  });

  it('still does NOT remove a nested alias — the contract is unchanged', () => {
    // The guard reports; it does not silently rewrite nested client data. This
    // assertion is the one that would break if someone made the strip
    // recursive without doing the per-caller audit first.
    const safe = stripTenancyFields(
      { metadata: { company_id: 'STILL-HERE' } }, TENANT
    );
    expect(safe.metadata).toEqual({ company_id: 'STILL-HERE' });
  });

  it('still returns a fresh object the caller may mutate', () => {
    // shareClassController mutates the result; returning req.body would leak
    // those edits back into the request (noted in the primitive's own docs).
    const payload = { name: 'x', metadata: { company_id: 'Y' } };
    const safe = stripTenancyFields(payload, TENANT);
    safe.name = 'mutated';
    expect(payload.name).toBe('x');
    expect(safe).not.toBe(payload);
  });

  it('still returns a non-object payload unchanged', () => {
    for (const bad of [null, undefined, 42, 'str']) {
      expect(stripTenancyFields(bad, TENANT)).toBe(bad);
    }
  });

  it('still lets a platform role keep tenancy fields', () => {
    const safe = stripTenancyFields({ companyId: 'NAMED' }, PLATFORM);
    expect(safe.companyId).toBe('NAMED');
  });
});

describe('#1627p2: the warning is loud, actionable, and suppressible', () => {
  it('warns on a nested alias, naming the path and both prior issues', () => {
    stripTenancyFields({ metadata: { company_id: 'V' } }, TENANT);

    expect(warn).toHaveBeenCalledTimes(1);
    const msg = warn.mock.calls[0][0];
    // The path, so the message is actionable from a log line alone.
    expect(msg).toContain('metadata.company_id');
    // The precedents, so whoever reads it knows this is a known class.
    expect(msg).toContain('#1596');
    expect(msg).toContain('#1627');
    // The two ways out, both named.
    expect(msg).toContain('allowNested');
    expect(msg).toMatch(/documentAuditController|agentMemoryController/);
  });

  it('does NOT warn on an ordinary top-level-only payload', () => {
    // Non-vacuity for the whole describe: if it warned on everything, the
    // assertions above would be meaningless and the warning useless.
    stripTenancyFields({ companyId: 'EVIL', name: 'ok', count: 3 }, TENANT);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn for a platform role, which may legitimately set tenancy', () => {
    stripTenancyFields({ metadata: { company_id: 'NAMED' } }, PLATFORM);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is silenced by { allowNested: true }, and still strips the top level', () => {
    const safe = stripTenancyFields(
      { companyId: 'EVIL', filters: { companyId: 'REPORT-TARGET' } },
      TENANT,
      { allowNested: true }
    );

    expect(warn).not.toHaveBeenCalled();
    // Suppressing the warning must not suppress the actual strip.
    expect(safe.companyId).toBeUndefined();
    expect(safe.filters.companyId).toBe('REPORT-TARGET');
  });

  it('warnOnNestedTenancyAlias returns the paths, so a caller can act on them', () => {
    const paths = warnOnNestedTenancyAlias({ metadata: { companyId: 'V' } }, 'myHandler');
    expect(paths).toEqual(['metadata.companyId']);
    expect(warn.mock.calls[0][0]).toContain('myHandler');
  });

  it('returns [] and stays quiet when there is nothing to report', () => {
    expect(warnOnNestedTenancyAlias({ companyId: 'X' }, 'myHandler')).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('#1627p2: the three known nested-tenancy subsystems stay fixed', () => {
  // A ratchet on the actual fixes. Each of these reads tenancy from a NESTED
  // field, so a top-level-only strip is a live retenanting hole there — which
  // is precisely what #1596 and #1627 were. If any regresses to stripping only
  // the outer body, this fails.
  const SUBSYSTEMS = [
    ['controllers/agentMemoryController.js', 'metadata', '#1627 part 1'],
    ['controllers/documentAuditController.js', 'metadata', 'documentAudit'],
  ];

  for (const [file, container, label] of SUBSYSTEMS) {
    it(`${file} strips the INNER ${container} object (${label})`, () => {
      const src = read(file);
      // The inner object itself must be the argument — not the request body
      // with the inner object left inside it.
      expect(src).toMatch(
        new RegExp(`stripTenancyFields\\(\\s*${container}\\b`)
      );
    });
  }

  it('fileStorage still records tenancy under a nested key, so #1596 stays relevant', () => {
    // Pinning the PRECONDITION, not the fix: if file tenancy ever moves to the
    // top level, #1596's whole class stops applying to it and the next reader
    // should know that rather than inferring it from a stale comment.
    const src = read('controllers/fileStorageController.js');
    expect(src).toMatch(/metadata\.companyId/);
  });
});

describe('#1627p2: the alias list has one home', () => {
  it('the primitive exports the full six-spelling list', () => {
    // If this shrinks, every strip in the repo silently narrows.
    expect(COMPANY_ID_ALIASES).toEqual(expect.arrayContaining([
      'companyId', 'company_id', 'ownerCompany',
      'ownerCompanyId', 'ParentCompanyID', 'parentCompanyId',
    ]));
  });

  it('no file carries its OWN copy of the alias list any more (#1673)', () => {
    // #984's drift hazard, measured rather than asserted away. Each of these
    // reimplemented the list locally — which is exactly how a correction to
    // the shared one fails to reach them, and how the nested-tenancy handling
    // ended up solved three separate times in three separate ways.
    //
    // #1673 did the consolidating this comment anticipated ("a separate change
    // with its own review"), so the count is now ZERO and this is a hard
    // assertion rather than a visible-count ratchet. All four now import
    // COMPANY_ID_ALIASES or delegate to stripTenancyFields/resourceCompanyId.
    const candidates = [
      'controllers/integrationMarketplaceController.js',
      'controllers/eventStreamingController.js',
      'services/secondaryTransactionService.js',
      'services/eventStreamingService.js',
    ];

    const localCopies = candidates.filter((rel) => {
      const src = read(rel);
      // A local list names the two rarest spellings together; no incidental
      // mention does that.
      return /ParentCompanyID/.test(src) && /parentCompanyId/.test(src)
        && /ownerCompanyId/.test(src);
    });

    // eslint-disable-next-line no-console
    console.log(
      `[#1627p2] ${localCopies.length} file(s) still carry a local alias list: `
      + localCopies.join(', ')
    );

    // #1673: zero, not "no more than four".
    expect(localCopies).toEqual([]);

    /**
     * NON-VACUITY, which the old `toBeGreaterThan(0)` provided and a
     * zero-expectation cannot: prove the detector still MATCHES something by
     * running it against the file that legitimately defines the list. If the
     * three-spelling heuristic ever stops working, this fails rather than
     * reporting a clean repo.
     */
    const canonical = read('middleware/companyScope.js');
    expect(/ParentCompanyID/.test(canonical)).toBe(true);
    expect(/parentCompanyId/.test(canonical)).toBe(true);
    expect(/ownerCompanyId/.test(canonical)).toBe(true);
  });
});
