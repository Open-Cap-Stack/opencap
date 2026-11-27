/**
 * Issue #1906: the FOURTH defect class — a reader asks a row for a field name
 * no models/ schema declares, gets `undefined`, and a zero default turns it
 * into a confident zero.
 *
 * Two known instances, each found by someone happening to read a file:
 *   #1873  all 4 stakeholder reports read undeclared names -> silent zeros
 *   #1869  option-pool-summary read grant.quantity / vestedQuantity /
 *          exercisedQuantity -> every company's pool reported 0 granted, 0%
 *
 * No existing detector can see it, because each matches a different mechanism:
 * `_id` vs `row_id` is the right field wrongly SPELLED (#1661/#1706); string
 * concatenation is the right field with the wrong TYPE (#1784/#1811); an
 * undefined `companyId` is the right field with a missing PREDICATE (#1033).
 * Here the field is simply absent, so there is nothing of those kinds to match.
 *
 * `numericAccumulationLedger` had in fact already SEEN #1869's fields and
 * discarded them — its docblock lists `grant.vestedQuantity`,
 * `grant.exercisedQuantity` and `plan.sharesReserved` as "filtered out — no
 * models/ schema declares it". This ledger is deliberately that filter's
 * complement: the population the numeric ledger throws away is the population
 * this family lives in.
 *
 * ================================================================
 * WHAT THIS FILE IS, AND IS NOT
 * ================================================================
 *
 * It is NOT a zero-tolerance ratchet. #1906 asked for the first-run population
 * to be measured before anyone decided whether a ratchet was viable, and the
 * measurement says it is not — yet. Of 15 findings, I can argue only a minority
 * are defects, and #1189 is the reason: the base model does not enforce declared
 * schema, so an undeclared field CAN be legitimately stored and read back.
 *
 * So this is a LEDGER with a per-entry reason, in the shape #1748 established
 * after its own guard turned out to be a fixed list. It fails when the count
 * CHANGES in either direction:
 *   - upward, so a new instance of the family cannot be added silently;
 *   - downward, so fixing one without recording it fails loudly rather than
 *     leaving a stale ceiling, which is the mistake the numeric ledger's own
 *     header documents making twice in one night.
 *
 * ================================================================
 * HOW THE DETECTOR WAS VALIDATED, AND WHY THAT MATTERS MORE THAN THE COUNT
 * ================================================================
 *
 * #1906 warned, citing #1852: "a sweep returning zero has told you nothing
 * until it has been shown to catch a case already known to be there." That
 * warning earned its place immediately. My FIRST version reported six confident
 * findings on current main and caught NEITHER known instance when run against
 * the pre-fix revisions. Three separate defects, each invisible without the
 * controls:
 *
 *   1. It only inspected `const x = await Model.find()` declarators, so it
 *      missed `let rows = []; rows = await Model.find()` — which is how
 *      #1873's own service binds its rows, because the read sits in a
 *      try/catch with a `[]` fallback.
 *   2. It exempted every call-wrapped read as "a coercion the author chose",
 *      which skipped `numericField(grant.quantity, 0)` — the #1784 helper, and
 *      the exact spelling of #1869's bug. A coercion defaulting to 0 is the
 *      STRONGEST signal in this family, not an exemption from it.
 *   3. It required the model to be the call receiver (`EquityGrant.find`), so
 *      it could not see `databaseAdapter.find('EquityGrant', {...})` — which is
 *      how #1869 reads, and a dominant pattern in this repo.
 *
 * Both controls pass now, and are pinned below against the real pre-fix
 * revisions rather than reconstructed fixtures. A detector validated only
 * against current main would have been unfalsifiable.
 */

const fs = require('fs');
const path = require('path');

const {
  scanRepo,
  findUndeclaredFieldReads,
  declaredFieldsByModel,
  zeroProducingContext,
  parseSource,
  walkAst,
  listFiles,
} = require('../../scripts/lib/undeclared-field-reads');

const repoRoot = path.resolve(__dirname, '..', '..');

/**
 * THE LEDGER. Exact count, with a reason per group.
 *
 * Classification is mine and is stated as argument, not fact — #1906 asked for
 * the population to be reported rather than a precision figure asserted.
 *
 * LIKELY DEFECT (the #1906 family proper)
 *   valuation409APdfService.js:334  val.aiDCFResult
 *     models/Valuation409A.js's own docblock audits a real production record
 *     (`val_353464ca-…`, ainative-studio, status `released`) and finds
 *     `aiDCFResult` ABSENT, alongside `fairMarketValue` and `amount`. So this
 *     read is undefined on real rows and feeds arithmetic. Same shape as #1869.
 *
 *   fundraisingAnalyticsService.js:154,155,429,430
 *     financials.monthlyBurnRate / financials.currentCash, both `|| 0` into
 *     runway maths. Neither name is declared by any models/ schema; the only
 *     `monthlyBurnRate` in models/ is a local destructure in MaterialEvent.js.
 *     A runway of 0 months is a confident, wrong, reportable number.
 *
 *   advancedAnalyticsService.js:295,304,308,740  sh.equityHoldings
 *     Undeclared on Stakeholder and nowhere else, `|| 0` into analytics sums.
 *
 * CONFIRMED DEFECT — I GOT THIS ONE WRONG FIRST TIME (see #1913)
 *   SPV.js:1383-1386,1407  TotalAssets / CommittedCapital / InvestedCapital /
 *                          CurrentValuation / ReturnRate
 *     These are real defects: the names are never WRITTEN anywhere in the
 *     repo. Verified over controllers/, services/, models/, utils/,
 *     middleware/, jobs/ and scripts/ for both write shapes (`Field:` in an
 *     object literal and `.Field =`) — no hit for any of the five. The SPV
 *     write path stores camelCase (`spvType`, `valuation`, `totalRaised`), and
 *     models/SPV.js keeps PascalCase only for its original six
 *     (`SPVID`, `Name`, `Status`, `ParentCompanyID`, `CreationDate`,
 *     `ComplianceStatus`). The dashboard reads PascalCase names from the
 *     camelCase group, so every aggregate is structurally 0 and topPerformers
 *     is storage order. Filed and owned by #1913 (SPV theme).
 *
 *     RESOLVED by #1913. All five reads are gone from controllers/SPV.js, so
 *     this group no longer appears in the live population (15 -> 10). The two
 *     that had a defensible counterpart now read it: committed and invested
 *     capital are summed from LP rows' `committedAmount`/`wiredAmount`, the
 *     source #1388 already made authoritative for a single SPV's totalRaised.
 *     The other three were DROPPED rather than remapped and are reported as
 *     explicit nulls with a reason — `TotalAssets` has no counterpart, and
 *     `valuation` on the model is `enum:['capped','uncapped']`, a term
 *     structure rather than a mark, so pointing `CurrentValuation` at it would
 *     have been the most plausible-looking wrong change available. `ReturnRate`
 *     needs a cost basis that is not modelled. Per #1873: a structurally-zero
 *     column is worse than an absent one, because it is believed.
 *
 *     MY ORIGINAL ENTRY HERE SAID "probably legitimate — #1189 drift, stored
 *     but never declared", citing tests/security/spvAnalyticsNumericFields
 *     .test.js whose fixtures carry `TotalAssets: '1000000'`. That was wrong,
 *     and the way it was wrong is worth keeping rather than quietly deleting:
 *     `STRING_SPVS` is a HAND-BUILT FIXTURE constructed to exercise string
 *     coercion, and I read it as evidence that production rows carry the
 *     field. A fixture agreeing with the code it tests is exactly #1906's own
 *     hard part 3 — "a fixture for model X carries keys X does not declare" —
 *     which I had written into this very file as a known gap two screens
 *     above, and then walked into while classifying an entry.
 *
 *     So the reusable lesson is narrower than "check fixtures": a fixture is
 *     evidence about the CODE's expectations, never about the DATA. Only a
 *     write site or a production row is evidence of storage. That is the check
 *     that distinguishes this group from the genuinely-legitimate
 *     `plan.sharesReserved` case, which the numeric ledger could point at a
 *     real production value for.
 *
 * UNDETERMINABLE, AND THEREFORE EXCLUDED FROM THE SCAN ENTIRELY
 *   bulkReportsService.js (4 sites on BulkReportJob)
 *     There is no models/BulkReportJob.js, so "undeclared" cannot be decided —
 *     every field on such a row looked undeclared by construction. That was 4
 *     of the first run's 19, i.e. 21% structural noise concentrated in one
 *     file. The scan now returns nothing for a model with no schema file,
 *     because "I cannot tell" must not be reported as "this is a bug".
 */
// 15 -> 10 (#1913): the five SPV.js reads above are fixed. Measured from this
// scanner's own output after the fix, not decremented by hand.
const EXPECTED_FINDINGS = 10;

/** The two known instances, at the revisions where they were still live. */
const CONTROLS = [
  {
    issue: '#1873',
    fixedBy: 'b504be3eec3c82062a1cb178beec43f86e6d56c2',
    file: 'services/stakeholderReportService.js',
    // `let equities = []; equities = await EquityGrant.find(...)` then
    // `.map(equity => ({ ..., exercisableOptions: equity.exercisableOptions || 0 }))`
    bindingShape: 'reassignment + .map propagation',
  },
  {
    issue: '#1869',
    fixedBy: '9066698c95b3afde00a6029b2ed0ea5ebfe58e38',
    file: 'services/optionPoolCalculatorService.js',
    // `databaseAdapter.find('EquityGrant', ...)` then
    // `for (const grant of equityGrants) totalVested += numericField(grant.vestedQuantity, 0)`
    bindingShape: 'adapter string model + for-of + numericField',
  },
];

describe('#1906 undeclared-field reads that silently become zero', () => {
  const scan = scanRepo(repoRoot);

  it('the live population matches the ledger exactly', () => {
    const rendered = scan.results
      .map((r) => `${r.file}:${r.line} ${r.binding}.${r.field} [${r.model}] (${r.context})`)
      .join('\n');
    // Printed on failure so a change is diagnosable without re-running the
    // scanner by hand — and so a DROP is as loud as an addition.
    expect({ count: scan.results.length, rendered }).toEqual({
      count: EXPECTED_FINDINGS,
      rendered,
    });
    expect(scan.results).toHaveLength(EXPECTED_FINDINGS);
  });

  it('reports itself as a lower bound, never as a total', () => {
    // Same-function scoping cannot follow a row across a function boundary, so
    // the count is a floor. #1811's ledger documents the cost of letting a
    // reader infer completeness from a number like this.
    expect(scan.isLowerBound).toBe(true);
  });

  it('the two fixed instances are silent now', () => {
    for (const control of CONTROLS) {
      const hits = scan.results.filter((r) => r.file === control.file);
      expect(hits).toEqual([]);
    }
  });

  /**
   * POSITIVE CONTROLS — the assertions #1906 specifically asked for.
   *
   * Run the CURRENT detector against the PRE-FIX source of each known instance,
   * read out of git rather than reconstructed, so the fixture cannot drift from
   * what the bug actually looked like. Schemas come from the same historical
   * revision, which matters: #1869's fix also ADDED fields to
   * models/EquityPlanModel.js, so scanning old code against today's schemas
   * would quietly understate the finding.
   */
  describe('catches both known instances at their pre-fix revisions', () => {
    const { execFileSync } = require('child_process');

    const showAt = (rev, file) => {
      try {
        return execFileSync('git', ['show', `${rev}:${file}`], {
          cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
        });
      } catch (e) {
        return null;
      }
    };

    it.each(CONTROLS)('$issue ($bindingShape)', ({ fixedBy, file }) => {
      const preFix = showAt(`${fixedBy}^`, file);
      if (preFix === null) {
        // A shallow clone cannot reach the parent revision. Skipping is correct;
        // asserting a pass would be worse than saying nothing.
        console.warn(`[#1906] ${fixedBy}^:${file} unreachable — control skipped.`);
        return;
      }

      const schemas = declaredFieldsByModel();
      const hits = findUndeclaredFieldReads(preFix, schemas);

      // THE ASSERTION THAT FAILED FOR THREE DIFFERENT REASONS BEFORE IT PASSED.
      // If this ever goes to zero, the detector has lost the family and the
      // count above is decoration.
      expect(hits.length).toBeGreaterThan(0);
    });

    it('the controls are not passing by accident of a shared file', () => {
      // Two controls in the same file would be one control wearing two hats.
      expect(new Set(CONTROLS.map((c) => c.file)).size).toBe(CONTROLS.length);
    });
  });

  /**
   * ANTI-VACUITY FLOOR.
   *
   * The failure this is guarding against is a detector that quietly stops
   * matching — after which the count assertion can be "fixed" downward and the
   * ledger becomes a rubber stamp. The count alone cannot distinguish "nothing
   * is wrong" from "nothing is being looked at", so pin the machinery.
   */
  describe('the detector is actually looking at something', () => {
    it('reads a real, non-trivial schema population from models/', () => {
      expect(scan.declaredFieldCount).toBeGreaterThan(500);
    });

    it('scans a real, non-trivial file population', () => {
      const files = listFiles(repoRoot);
      expect(files.length).toBeGreaterThan(100);
      expect(files.some((f) => f.endsWith('services/stakeholderReportService.js'))).toBe(true);
      expect(files.some((f) => f.endsWith('controllers/SPV.js'))).toBe(true);
    });

    it('recognises a DECLARED field as declared, so it is not flagging everything', () => {
      // companyId is declared on dozens of models. A detector that flagged it
      // would flag essentially every read in the repo.
      const { allDeclared } = declaredFieldsByModel();
      expect(allDeclared.has('companyId')).toBe(true);
      expect(allDeclared.has('createdAt')).toBe(true);
    });

    it('flags a synthetic instance of the family', () => {
      const source = `
        async function report(companyId) {
          const grants = await EquityGrant.find({ companyId });
          let total = 0;
          for (const g of grants) { total += g.notADeclaredFieldAnywhere || 0; }
          return total;
        }
      `;
      const hits = findUndeclaredFieldReads(source, declaredFieldsByModel());
      expect(hits.map((h) => h.field)).toContain('notADeclaredFieldAnywhere');
    });

    it('does NOT flag the same read when the field is declared', () => {
      // The control that proves condition 2 is load-bearing rather than
      // decorative: identical shape, declared field, no finding.
      const source = `
        async function report(companyId) {
          const grants = await EquityGrant.find({ companyId });
          let total = 0;
          for (const g of grants) { total += g.numberOfShares || 0; }
          return total;
        }
      `;
      const hits = findUndeclaredFieldReads(source, declaredFieldsByModel());
      expect(hits.map((h) => h.field)).not.toContain('numberOfShares');
    });

    it('does NOT flag an undeclared read that cannot become a zero', () => {
      // Condition 3. An undeclared STRING read renders as `undefined`, which is
      // visible; it is not this family and must not pad the ledger.
      const source = `
        async function report(companyId) {
          const grants = await EquityGrant.find({ companyId });
          return grants.map((g) => ({ label: g.someUndeclaredLabel || 'none' }));
        }
      `;
      const hits = findUndeclaredFieldReads(source, declaredFieldsByModel());
      expect(hits.map((h) => h.field)).not.toContain('someUndeclaredLabel');
    });

    it('excludes a model with no schema file rather than flagging all its reads', () => {
      const source = `
        async function report(companyId) {
          const jobs = await NoSuchModelFileExists.find({ companyId });
          let n = 0;
          for (const j of jobs) { n += j.anything || 0; }
          return n;
        }
      `;
      const hits = findUndeclaredFieldReads(source, declaredFieldsByModel());
      expect(hits).toEqual([]);
    });

    describe('the zero-producing predicate', () => {
      const ctx = (expr) => {
        const ast = parseSource(`const x = ${expr};`);
        let found = null;
        walkAst(ast, (node, ancestors) => {
          if (found || node.type !== 'MemberExpression') return;
          if (node.property && node.property.name === 'f') {
            found = zeroProducingContext(node, ancestors);
          }
        });
        return found;
      };

      it.each([
        ['r.f || 0', 'zero-default'],
        ['r.f ?? 0', 'zero-default'],
        ['r.f + 1', 'arithmetic'],
        ['r.f * 2', 'arithmetic'],
        ['r.f > 0', 'comparison'],
        ['numericField(r.f, 0)', 'coerced-zero-default'],
        ['numericField(r.f)', 'coerced-zero-default'],
      ])('%s is zero-producing', (expr, kind) => {
        expect(ctx(expr)).toBe(kind);
      });

      it.each([
        ['r.f || "none"'],
        ['r.f || null'],
        ['JSON.stringify(r.f)'],
        ['numericField(r.f, null)'],
      ])('%s is not', (expr) => {
        expect(ctx(expr)).toBeNull();
      });
    });
  });

  /**
   * The infrastructure this reuses rather than re-derives, per #1906's own
   * "prior art" section. If the numeric ledger ever disappears, its reasoning
   * about AST-over-regex (and its measured 172 -> 76 filter cost) goes with it,
   * so pin that the sibling still exists.
   */
  it('the sibling numeric ledger it complements still exists', () => {
    expect(fs.existsSync(path.join(repoRoot, 'tests/security/numericAccumulationLedger.test.js'))).toBe(true);
  });

  /**
   * A FIXTURE IS EVIDENCE ABOUT THE CODE, NEVER ABOUT THE DATA.
   *
   * The first version of this ledger classified the five SPV entries as
   * "probably legitimate — stored but never declared", citing a test whose
   * fixtures carry `TotalAssets: '1000000'`. That fixture is hand-built to
   * exercise string coercion; it says nothing about what production stores.
   * #1913 then showed the names are never WRITTEN anywhere in the repo, so
   * they were confirmed defects all along.
   *
   * That is #1906's own hard part 3 ("a fixture for model X carries keys X does
   * not declare") walked into while classifying an entry — in the file that
   * documents it as a known gap.
   *
   * This test makes the distinction mechanical rather than a note somebody has
   * to remember: for each ledger entry, report whether the field has a WRITE
   * SITE in production code. A field with no write site cannot be "stored but
   * undeclared", so that reason is unavailable for it by construction.
   */
  describe('classification is checked against write sites, not fixtures', () => {
    const PRODUCTION_DIRS = ['controllers', 'services', 'models', 'utils', 'middleware', 'jobs'];

    /** Is `field` ever assigned in production code? `field:` or `.field =`. */
    const hasWriteSite = (field) => {
      const objectLiteral = new RegExp(`(^|[^.\\w])${field}\\s*:`, 'm');
      const propAssign = new RegExp(`\\.${field}\\s*=[^=]`, 'm');
      for (const dir of PRODUCTION_DIRS) {
        for (const file of listFiles(repoRoot).filter((f) => f.includes(`/${dir}/`))) {
          let src;
          try { src = fs.readFileSync(file, 'utf8'); } catch (e) { continue; }
          if (objectLiteral.test(src) || propAssign.test(src)) return true;
        }
      }
      return false;
    };

    it('the five SPV fields have NO write site, confirming #1913 over my first reading', () => {
      for (const field of ['TotalAssets', 'CommittedCapital', 'InvestedCapital', 'CurrentValuation', 'ReturnRate']) {
        expect(hasWriteSite(field)).toBe(false);
      }
    });

    it('the camelCase names the SPV write path actually uses DO have write sites', () => {
      // Anti-vacuity: without this, a broken `hasWriteSite` returning false for
      // everything would make the assertion above pass for the wrong reason —
      // which is the same shape of mistake as the fixture misreading.
      for (const field of ['totalRaised', 'valuation', 'spvType']) {
        expect(hasWriteSite(field)).toBe(true);
      }
    });
  });
});
