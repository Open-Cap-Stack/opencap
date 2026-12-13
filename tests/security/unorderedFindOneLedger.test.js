/**
 * Issue #1991: `databaseAdapter.findOne(model, query)` with no sort option.
 *
 * ================================================================
 * ASK (1) OF #1991 NEEDS NO CODE CHANGE, AND THAT IS A MEASUREMENT
 * ================================================================
 *
 * The issue offers two asks: (1) add sort support to `findOne`, or (2) audit
 * the call sites. Ask (1) is already satisfied — `findOne` spreads `options`
 * after `limit: 1` and `_findInZeroDB` forwards `sort` into
 * `zerodbService.queryTable`'s request body, so ordering happens REMOTE-SIDE
 * before the limit truncates.
 *
 * Verified against the real adapter with a stubbed transport, not by reading:
 * see 'the adapter already forwards a sort' below. A caller that wants the
 * latest row can have it today by passing one.
 *
 * So the whole of #1991 is ask (2), and the finding that matters is:
 *
 *     ~119 adapter findOne call sites. ZERO pass a sort.
 *
 * ================================================================
 * WHY A LEDGER AND NOT A RATCHET
 * ================================================================
 *
 * "Does this caller mean the latest one?" is not decidable from syntax — it
 * depends on uniqueness the schema does not declare (#1189). Most of the 119
 * are unique-by-key reads where order is meaningless and a sort would be
 * noise. A zero-tolerance guard would therefore be #1235's failure mode: a
 * long excuse list of correct code, which trains readers to skip it.
 *
 * This reports the ORDER-SENSITIVE SUBSET and records a reason per group.
 *
 * ================================================================
 * HOW IT WAS VALIDATED — AND THE TWO FALSE-POSITIVE CLASSES IT FOUND IN ITSELF
 * ================================================================
 *
 * Per #1906/#1852: a sweep has told you nothing until it catches a case known
 * to be there. The control is #1940's pre-fix revision (`9fde80bc~1`), where
 * `findOne('FinancialReport', { companyId })` fed runway maths. The detector
 * catches BOTH of its sites (`:148`, `:421`), and goes silent on them after
 * the fix while still reporting the `IndustryBenchmark` read in the same file
 * that #1940 did not touch — so it discriminates fixed from unfixed within one
 * file, which a file-level check could not.
 *
 * Two false-positive classes surfaced on the first run and were fixed in the
 * DETECTOR rather than excused in a list:
 *
 *   32 -> 29  `findOne('Admin', { Email: email })` and the `Employee`
 *             equivalent, plus `findOne('ApiKey', { keyHash })`. All three are
 *             unique-identifying lookups; they were reported only because the
 *             unique-key set was matched case-SENSITIVELY and this repo spells
 *             the column `Email`. Comparison is now case-insensitive, which
 *             also covers `Slug`, `Token` and any other PascalCase column.
 *
 *   29 -> 22  `findOne('SubscriptionPlan', { planId })` reported three times
 *             because the enclosing function is `getCurrentPlan` or the result
 *             is assigned to `currentPlan`. `planId` identifies one plan, so
 *             ordering is meaningless — the word describes the FUNCTION's job,
 *             not this read's. An ordering word leaks across every call in a
 *             long method, so a unique key in the filter now overrides it.
 *
 * That asymmetry is deliberate: the structural condition (a scoping-only
 * filter) stands on its own, while the textual one only promotes a filter that
 * was already ambiguous. Every one of the 22 survivors has a scoping-only
 * filter; none rests on wording alone.
 */

const path = require('path');

const {
  scanRepo,
  findUnorderedFindOnes,
  looksUnique,
  hasSortOption,
  adapterFindOne,
  parseSource,
} = require('../../scripts/lib/unordered-findone-reads');

const { execFileSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');

/**
 * THE LEDGER, grouped with a reason. 22 entries.
 *
 * SEVERITY ASSESSED, per #1911's Finding 1 — an unassessed entry gets read as
 * a low-severity chore, and two of the three entries that filer took off the
 * numeric ledger turned out to be live money bugs.
 *
 * GROUP 1 — Subscription {companyId, status}, 13 sites. THE REAL FINDING.
 *   controllers/investorController.js:184, inviteManagementController.js:47,
 *   userController.js:68, billingService.js:100/141/728/824/1052/1086/1517,
 *   subscriptionService.js:368/395/565
 *
 *   These read "the company's active subscription" with no sort. The question
 *   is whether a company can hold more than one active row, and the answer is
 *   YES, established from the write path rather than assumed:
 *
 *     - `subscriptionService.createSubscription` validates the plan and calls
 *       `databaseAdapter.create('Subscription', …)`. There is NO check for an
 *       existing active subscription on that company. Nothing refuses a
 *       second one.
 *     - #1736 records that ZeroDB has no unique constraint or conditional
 *       insert, so even a check-then-act guard would race.
 *     - The codebase does not itself believe in uniqueness: `:627` reads
 *       subscriptions as a LIST with an explicit `sort: { createdAt: -1 }`,
 *       and `deletePlan` treats active subscriptions as a collection.
 *
 *   Consequence: on a company with two active rows — a failed upgrade, a
 *   retried webhook, a support-created second row — billing reads an
 *   arbitrary one. `getCurrentPlan` can report the OLD plan's limits after an
 *   upgrade, and `reactivateSubscription` (`:1086`, filtering
 *   `{companyId, cancelAtPeriodEnd: true}`) can reactivate the wrong row.
 *   That is a money-and-entitlements path, not a reporting one.
 *
 *   NOT FIXED HERE. The correct sort key is a product decision (createdAt?
 *   currentPeriodEnd? highest tier?) and #1736 says the real fix may be an
 *   invariant rather than an ORDER BY. Filed as the ledger's top entry so the
 *   decision has a home, rather than guessing a key and making the wrong row
 *   deterministic — which is worse than arbitrary, because it looks correct.
 *
 * GROUP 2 — StripeCustomer {companyId}, 3 sites.
 *   billingService.js:962/1135/1213. Same shape, tenancy-only filter. Lower
 *   severity only because a company plausibly has one Stripe customer, but
 *   nothing enforces it and a duplicate would silently bill the wrong one.
 *
 * GROUP 3 — ExchangeRate. WAS 2 sites (currencyService.js:131/170), now 1.
 *   `:131` filtered a DATE RANGE (`$gte` start-of-day, `$lt` end-of-day) into a
 *   single-row read. Several rates can exist within one day, and this took an
 *   arbitrary one — a currency conversion that varied run to run on the same
 *   input. The clearest #1940-shaped entry after group 1.
 *
 *   FIXED as #2059: it now sorts `{ updatedAt: -1, date: -1 }`. The key choice
 *   is the non-obvious part and is worth recording here, because the obvious
 *   one-key fix is wrong: `updateRates`'s UPDATE path writes `rates` and
 *   `updatedAt` only and leaves `date` alone, so a row created at 08:00 and
 *   refreshed at 16:30 still carries `date` 08:00 with the newest rates. A
 *   `date: -1` sort would prefer a merely later-CREATED row and return the
 *   staler rates. `updatedAt` is "most recently recorded rate for that day".
 *
 *   The SURVIVING site, `:228` (was `:170`), is the read inside `updateRates`
 *   that decides update-vs-insert. Deliberately NOT fixed, and #2059's
 *   reasoning for that was verified rather than assumed — but the real reason
 *   is tighter than "a write path is benign", and it DEPENDS on the sort key
 *   above: `updateRates` picks an arbitrary same-day row and refreshes it,
 *   which gives that row the newest `updatedAt`, and the read then returns
 *   exactly that row. So the arbitrary pick cannot produce a wrong answer.
 *   Under a `date: -1` read it would not be benign. Pinned in
 *   tests/security/exchangeRateHistoricalSort.test.js so a future change of
 *   that sort key cannot silently invalidate this entry's justification.
 *
 * GROUP 4 — IndustryBenchmark {industry}, 2 sites.
 *   financialAnalyticsService.js:314, fundraisingAnalyticsService.js:476.
 *   `:476` is the read #1940 left behind in the file it fixed, which is why it
 *   doubles as the detector's discrimination control.
 *
 * GROUP 5 — single sites, 2.
 *   employeeSelfServiceController.js:346 `User {userId}` — `userId` is a
 *   scoping key here rather than the row id, so it can match several rows.
 *   riskAssessmentService.js:208 `RiskAlert {companyId, type, status}` — a
 *   check-then-act dedup read, which is #1736's family more than #1991's; the
 *   file's own comment at that line already says so.
 */
/**
 * #2059: 22 -> 21. `currencyService.js:131` (group 3) now passes an explicit
 * sort. Pasted from a detector run on this tree, which reported
 * "Ledger drift: 21 findings, EXPECTED 22" — not derived by subtracting.
 *
 * A drop is ratcheted as loudly as an addition, per this file's own equality
 * assertion: the check is `!==`, so leaving it at 22 would let one NEW
 * unsorted findOne land green.
 *
 * 21 -> 8: the 13 `Subscription` reads in group 1 now go through the ordered
 * `findCurrentSubscription` helper.
 */
const EXPECTED_FINDINGS = 8;

describe('#1991 adapter findOne reads with no sort', () => {
  /**
   * The measurement that reframes the issue: the capability already exists,
   * so this is an audit, not an adapter change. Asserted against the real
   * adapter with only the transport stubbed, because reading the source and
   * concluding "sort is forwarded" is exactly the kind of inference that put
   * a wrong claim in #1940's commit message and caused this issue to be filed.
   */
  describe('the adapter already forwards a sort', () => {
    const loadAdapterWithStub = () => {
      jest.resetModules();
      const zerodb = require('../../services/zerodbService');
      const calls = [];
      jest.spyOn(zerodb, 'queryTable').mockImplementation(async (table, opts) => {
        calls.push({ table, opts });
        return { data: [] };
      });
      const mod = require('../../services/databaseAdapter');
      const adapter = mod.default || mod;
      adapter._ensureInitialized = async () => {};
      return { adapter, calls };
    };

    afterEach(() => jest.restoreAllMocks());

    it('puts an explicit sort on the wire alongside limit 1', async () => {
      const { adapter, calls } = loadAdapterWithStub();
      await adapter.findOne('FinancialReport', { companyId: 'c1' }, { sort: { reportDate: -1 } });
      expect(calls).toHaveLength(1);
      expect(calls[0].opts.sort).toEqual({ reportDate: -1 });
      // The limit must still be 1 — ordering is remote-side, so the single row
      // returned is the FIRST of the sorted set, not an arbitrary row sorted
      // afterwards. This is what makes a caller-supplied sort sufficient.
      expect(calls[0].opts.limit).toBe(1);
    });

    it('sends no sort when the caller passes none, which is the gap', async () => {
      const { adapter, calls } = loadAdapterWithStub();
      await adapter.findOne('FinancialReport', { companyId: 'c1' });
      expect(calls).toHaveLength(1);
      expect(calls[0].opts.sort).toBeUndefined();
      expect(calls[0].opts.limit).toBe(1);
    });
  });

  it('the live population matches the ledger exactly', () => {
    const scan = scanRepo(repoRoot);
    const rendered = scan.results
      .map((r) => `${r.file}:${r.line} [${r.model}] ${r.reasons.join(' + ')}`)
      .join('\n');
    // An EQUALITY, not a floor, in both directions — #1968's ledger went stale
    // by 4 in the downward direction and left room for 4 regressions to land
    // green. A fix here must lower this number deliberately.
    if (scan.results.length !== EXPECTED_FINDINGS) {
      throw new Error(
        `Ledger drift: ${scan.results.length} findings, EXPECTED ${EXPECTED_FINDINGS}.\n`
        + `Live population:\n${rendered}`
      );
    }
    expect(scan.results.length).toBe(EXPECTED_FINDINGS);
  });

  it('reports itself as a lower bound, never as a total', () => {
    // Three documented reasons the real population is larger, so nobody reads
    // 22 as "all of them":
    //   - a model name passed as a VARIABLE is skipped (no string literal);
    //   - a spread in the options argument is treated as "a sort may be
    //     present", deliberately conservative toward fewer findings;
    //   - a spread or computed key in the query makes the fields unknowable.
    const source = `
      async function f(model, companyId, opts) {
        const a = await databaseAdapter.findOne(model, { companyId });
        const b = await databaseAdapter.findOne('Subscription', { companyId }, { ...opts });
        const c = await databaseAdapter.findOne('Subscription', { ...filter });
        return [a, b, c];
      }`;
    expect(findUnorderedFindOnes(source)).toEqual([]);
  });

  /**
   * THE POSITIVE CONTROL. #1906 earned this the hard way: its first detector
   * reported six confident findings and caught neither known instance.
   */
  describe('catches the known instance at its pre-fix revision', () => {
    const show = (rev, file) => execFileSync(
      'git', ['show', `${rev}:${file}`], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
    );

    it('#1940 — findOne(FinancialReport, {companyId}) feeding runway maths', () => {
      const before = show('9fde80bc~1', 'services/fundraisingAnalyticsService.js');
      const hits = findUnorderedFindOnes(before).filter((h) => h.model === 'FinancialReport');
      // BOTH sites, not just the one the issue quotes.
      expect(hits).toHaveLength(2);
      expect(hits.every((h) => h.reasons.some((r) => r.includes('scoping-only')))).toBe(true);
    });

    it('goes silent on those two after the fix, but NOT on the untouched read', () => {
      // The discrimination that a file-level check could not make: #1940 fixed
      // two reads in this file and left a third. Same file, different verdicts.
      const after = require('fs').readFileSync(
        path.join(repoRoot, 'services/fundraisingAnalyticsService.js'), 'utf8'
      );
      const hits = findUnorderedFindOnes(after);
      expect(hits.filter((h) => h.model === 'FinancialReport')).toHaveLength(0);
      expect(hits.filter((h) => h.model === 'IndustryBenchmark')).toHaveLength(1);
    });
  });

  describe('the predicate is actually discriminating', () => {
    it('flags a tenancy-only filter into a single-row read', () => {
      const source = `
        async function f(companyId) {
          return databaseAdapter.findOne('FinancialReport', { companyId });
        }`;
      expect(findUnorderedFindOnes(source).map((h) => h.model)).toEqual(['FinancialReport']);
    });

    it('does NOT flag the same read once a sort is passed', () => {
      const source = `
        async function f(companyId) {
          return databaseAdapter.findOne('FinancialReport', { companyId }, { sort: { reportDate: -1 } });
        }`;
      expect(findUnorderedFindOnes(source)).toEqual([]);
    });

    it('does NOT flag a unique-key read, even inside a getCurrentX function', () => {
      // The 29 -> 22 false-positive class, pinned so it cannot come back.
      const source = `
        async function getCurrentPlan(planId) {
          const currentPlan = await databaseAdapter.findOne('SubscriptionPlan', { planId });
          return currentPlan;
        }`;
      expect(findUnorderedFindOnes(source)).toEqual([]);
    });

    it('does NOT flag an email or hash lookup, whatever its capitalisation', () => {
      // The 32 -> 29 class. `Email` is the spelling this repo actually uses.
      const source = `
        async function f(email, keyHash) {
          const a = await databaseAdapter.findOne('Admin', { Email: email });
          const b = await databaseAdapter.findOne('ApiKey', { keyHash });
          return [a, b];
        }`;
      expect(findUnorderedFindOnes(source)).toEqual([]);
    });

    it('treats companyId as scoping, never as unique', () => {
      // Counting a tenancy key as unique would make the detector blind to its
      // own positive control, which is how #1940 happened in the first place.
      expect(looksUnique('companyId')).toBe(false);
      expect(looksUnique('tenantId')).toBe(false);
      expect(looksUnique('safeId')).toBe(true);
      expect(looksUnique('Email')).toBe(true);
      expect(looksUnique('keyHash')).toBe(true);
    });

    it('does not mistake a non-adapter findOne for an adapter one', () => {
      // A mongoose-style `Model.findOne()` is a different API with its own
      // default ordering semantics and is out of scope.
      const source = `
        async function f(companyId) {
          return Subscription.findOne({ companyId });
        }`;
      expect(findUnorderedFindOnes(source)).toEqual([]);
    });

    it('reads a real, non-trivial file population', () => {
      // Guards against the whole scan going vacuous — the #1836 lesson, where
      // a size floor over the wrong population stayed green while the detector
      // was blind to an entire directory.
      const scan = scanRepo(repoRoot);
      expect(scan.filesScanned).toBeGreaterThan(300);
    });
  });

  it('every ledger entry rests on the structural condition, not on wording', () => {
    // The asymmetry stated in the header, asserted rather than described: an
    // ordering word may PROMOTE an ambiguous filter but must never carry an
    // entry on its own, because it leaks across a long method.
    const scan = scanRepo(repoRoot);
    const wordingOnly = scan.results.filter(
      (r) => !r.reasons.some((x) => x.includes('scoping-only'))
    );
    expect(wordingOnly).toEqual([]);
  });
});
