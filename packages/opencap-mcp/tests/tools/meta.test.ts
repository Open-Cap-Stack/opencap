/**
 * Issue #1820 — `cap_table_summary` always reported `openSafes: 0`.
 *
 * `GET /api/v1/safes` returns `{ success, data: [...], pagination }`. The
 * handler's `extract()` looked for a `safes` key, which does not exist, and its
 * `Array.isArray(d)` fallback needs `d` itself to be an array — it is an
 * object. So a fully successful 200 with 8 rows yielded `[]`, and the count was
 * 0 for EVERY company.
 *
 * Observed live on production (`ainative-studio`), same credential, seconds
 * apart:
 *
 *   cap_table_summary  -> { openSafes: 0, unavailable: ['safes'] }
 *   GET /api/v1/safes  -> 200, 8 rows, 2 of them 'draft'
 *                         (one is a funded $250,000 investor record)
 *
 * ## THESE FIXTURES USE THE REAL WIRE SHAPES, AND THAT IS THE POINT
 *
 * The five endpoints do not agree on a response shape. Verified each one with a
 * live call rather than assumed:
 *
 *   /safes           { success, data: [...], pagination }
 *   /share-classes   bare array
 *   /equity-plans    bare array
 *
 * Nothing asserted the real wire shape, which is the direct reason this
 * survived: two of five counts were right and two of the zeros were
 * legitimately zero, so the output looked plausible. A fixture that guessed one
 * uniform shape would make this whole suite vacuous — the harness failure
 * #1650/#1745 document.
 *
 * ## The second defect, which is why the first hid
 *
 * `unavailable` was driven solely by `status === 'rejected'`, so a 200 whose
 * body could not be read was indistinguishable from an empty collection. The
 * only signal was a `0`, and `0` is a legitimate answer. "I could not read
 * this" and "this is empty" are now different claims — #1082's `queryFailed`
 * distinction at the tool boundary.
 */

import { metaTools } from '../../src/tools/meta.js';

const summaryTool = metaTools.find((t) => t.name === 'cap_table_summary')!;

/** The real shape of `GET /api/v1/safes`. */
const SAFES_WRAPPED = {
  success: true,
  data: [
    { safeId: 'safe_1', status: 'draft', investmentAmount: 1000 },
    { safeId: 'safe_2', status: 'draft', investmentAmount: 50000 },
    { safeId: 'safe_3', status: 'funded', investmentAmount: 250000 },
    { safeId: 'safe_4', status: 'cancelled', investmentAmount: 100000 },
  ],
  pagination: { page: 1, limit: 100, total: 4, pages: 1 },
};

/** The real shape of `GET /api/v1/share-classes` and `/equity-plans`. */
const SHARE_CLASSES_BARE = [{ name: 'Class A Common' }, { name: 'Class B Common' }];
const EQUITY_PLANS_BARE = [{ name: '2026 EIP' }, { name: '2026 Consultant Plan' }];

type Responses = {
  stakeholders?: unknown;
  shareClasses?: unknown;
  safes?: unknown;
  equityPlans?: unknown;
  grants?: unknown;
  reject?: string[];
};

/**
 * A client that answers each of the five paths with a chosen body, and can be
 * told to reject specific ones. Routing is by path so a reordering of the
 * handler's `Promise.allSettled` array cannot silently mismatch the fixtures.
 */
const clientFor = (r: Responses) => ({
  get: async (path: string) => {
    const which = path.includes('/stakeholders')
      ? 'stakeholders'
      : path.includes('/share-classes')
        ? 'shareClasses'
        : path.includes('/safes')
          ? 'safes'
          : path.includes('/equity-plans')
            ? 'equityPlans'
            : 'grants';

    if (r.reject?.includes(which)) {
      throw Object.assign(new Error('Access denied'), { response: { status: 403 } });
    }
    // `in` rather than `?? []`: a fixture that explicitly sets `null` must send
    // `null`, not an empty array. My first version used `?? []`, so the
    // null-body case never actually sent a null and failed for a harness reason
    // that looked like a code defect — the exact confusion these tests exist to
    // prevent at a different layer.
    const key = which as keyof Responses;
    return { data: key in r ? (r as Record<string, unknown>)[which] : [] };
  },
});

const runSummary = async (r: Responses) => {
  const result = await summaryTool.handler(
    { companyId: 'ainative-studio' },
    clientFor(r) as never
  );
  return JSON.parse((result.content[0] as { text: string }).text);
};

describe('#1820 the premise: the endpoints really do differ in shape', () => {
  it('ANTI-VACUITY: /safes is an OBJECT with a data key, not an array', () => {
    // If this fixture ever becomes a bare array, every assertion below passes
    // without exercising the bug at all.
    expect(Array.isArray(SAFES_WRAPPED)).toBe(false);
    expect(Array.isArray(SAFES_WRAPPED.data)).toBe(true);
    expect('safes' in SAFES_WRAPPED).toBe(false);
  });

  it('ANTI-VACUITY: /share-classes and /equity-plans really are bare arrays', () => {
    expect(Array.isArray(SHARE_CLASSES_BARE)).toBe(true);
    expect(Array.isArray(EQUITY_PLANS_BARE)).toBe(true);
  });

  it("ANTI-VACUITY: the pre-fix key list really did find nothing", () => {
    // The old expression, asserted rather than cited — so if it ever starts
    // working, this suite says so instead of quietly testing nothing.
    const d = SAFES_WRAPPED as unknown as Record<string, unknown>;
    const preFix = Array.isArray(d.safes) ? d.safes : Array.isArray(d) ? d : [];
    expect(preFix).toEqual([]);
  });
});

describe('#1820 cap_table_summary counts SAFEs from the real response shape', () => {
  it('THE REPORTED BUG: openSafes counts drafts instead of always reporting 0', async () => {
    const summary = await runSummary({
      safes: SAFES_WRAPPED,
      shareClasses: SHARE_CLASSES_BARE,
      equityPlans: EQUITY_PLANS_BARE,
      stakeholders: [],
      grants: [],
    });

    // Two of the four are 'draft'. Pre-fix this was 0 for every company.
    expect(summary.openSafes).toBe(2);
  });

  it('does NOT list safes as unavailable when the request succeeded', async () => {
    // The second defect: `unavailable: ['safes']` appeared live while the
    // request demonstrably succeeded.
    const summary = await runSummary({
      safes: SAFES_WRAPPED,
      shareClasses: SHARE_CLASSES_BARE,
      equityPlans: EQUITY_PLANS_BARE,
      stakeholders: [],
      grants: [],
    });

    expect(summary.unavailable).not.toContain('safes');
  });

  it('counts an `open` status as well as `draft`', async () => {
    const summary = await runSummary({
      safes: { success: true, data: [{ safeId: 's1', status: 'open' }] },
    });

    expect(summary.openSafes).toBe(1);
  });

  it('excludes funded and cancelled SAFEs from openSafes', async () => {
    const summary = await runSummary({
      safes: {
        success: true,
        data: [
          { safeId: 's1', status: 'funded' },
          { safeId: 's2', status: 'cancelled' },
          { safeId: 's3', status: 'converted' },
        ],
      },
    });

    expect(summary.openSafes).toBe(0);
    // But the collection WAS readable, so it must not be called unavailable.
    expect(summary.unavailable).not.toContain('safes');
  });
});

describe('#1820 the bare-array endpoints keep working', () => {
  it('counts share classes and equity plans from bare arrays', async () => {
    // These worked by accident via the old `Array.isArray(d)` fallback. The fix
    // must not regress them — that fallback is still the first branch.
    const summary = await runSummary({
      shareClasses: SHARE_CLASSES_BARE,
      equityPlans: EQUITY_PLANS_BARE,
      safes: SAFES_WRAPPED,
      stakeholders: [],
      grants: [],
    });

    expect(summary.shareClasses).toBe(2);
    expect(summary.equityPlans).toBe(2);
    expect(summary.unavailable).toEqual([]);
  });

  it('would still count them if the API ever wrapped them in { data }', async () => {
    // Why `'data'` was added to ALL FIVE key lists rather than only the SAFE
    // one: the other four work by accident today, and a later API change
    // wrapping share-classes would silently zero that count with nothing
    // failing. #1398's `findByType` "survived by accident" until the boundary
    // was made explicit.
    const summary = await runSummary({
      shareClasses: { success: true, data: SHARE_CLASSES_BARE },
      equityPlans: { success: true, data: EQUITY_PLANS_BARE },
      safes: SAFES_WRAPPED,
    });

    expect(summary.shareClasses).toBe(2);
    expect(summary.equityPlans).toBe(2);
    expect(summary.unavailable).toEqual([]);
  });

  it('counts only active grants', async () => {
    const summary = await runSummary({
      grants: { success: true, data: [{ status: 'active' }, { status: 'cancelled' }] },
    });

    expect(summary.activeGrants).toBe(1);
  });
});

describe('#1820 "unreadable" and "empty" are different claims', () => {
  it('a genuine rejection is still reported as unavailable', async () => {
    // My own credential 403s on /equity-grants, and `unavailable` was CORRECT
    // for that one. The rejected branch must survive the fix.
    const summary = await runSummary({
      safes: SAFES_WRAPPED,
      reject: ['grants'],
    });

    expect(summary.unavailable).toContain('equity-grants');
    expect(summary.activeGrants).toBe(0);
  });

  it('a settled response that is not a list is reported as unavailable, not as 0', async () => {
    // The failure mode that hid the bug: pre-fix this returned `openSafes: 0`
    // with safes ABSENT from `unavailable`, i.e. a confident wrong answer.
    const summary = await runSummary({
      safes: { success: true, message: 'something unexpected' },
    });

    expect(summary.openSafes).toBe(0);
    expect(summary.unavailable).toContain('safes');
  });

  it('a genuinely EMPTY collection is reported as 0 and NOT unavailable', async () => {
    // The other side of that distinction, and the availability guard: a company
    // with no SAFEs must not be told its data could not be read.
    const summary = await runSummary({
      safes: { success: true, data: [], pagination: { total: 0 } },
      shareClasses: [],
      equityPlans: [],
      stakeholders: [],
      grants: [],
    });

    expect(summary.openSafes).toBe(0);
    expect(summary.unavailable).toEqual([]);
  });

  it('a null body is unavailable rather than silently empty', async () => {
    const summary = await runSummary({ safes: null });

    expect(summary.unavailable).toContain('safes');
  });

  it('every collection failing yields all five in unavailable', async () => {
    const summary = await runSummary({
      reject: ['stakeholders', 'shareClasses', 'safes', 'equityPlans', 'grants'],
    });

    expect(summary.unavailable.sort()).toEqual(
      ['equity-grants', 'equity-plans', 'safes', 'share-classes', 'stakeholders'].sort()
    );
  });
});
