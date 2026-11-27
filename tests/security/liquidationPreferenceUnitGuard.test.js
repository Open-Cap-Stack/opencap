/**
 * Issue #1518 — pin `liquidationPreference`'s unit so the convention cannot
 * silently drift back.
 *
 * ## Why a guard and not just a comment
 *
 * This field has now been misread as a dollar amount **twice**, in two
 * unrelated places, by two different authors:
 *
 *   - `services/valuation409APdfService.js` rendered it through `fmt$`, so a
 *     standard 1x preference printed as "$1" under a column headed
 *     "Liq. Preference" in an auditor-facing document (fixed, PR #1524).
 *   - `controllers/waterfallAnalysisController.js` fed it into
 *     `originalInvestment`, which the waterfall service spends as dollars, so a
 *     2x preference became a $2 investment and **$2.4M was paid to common that
 *     was not theirs** (fixed, PR #1610).
 *
 * Two independent regressions of the same confusion is the signature of a
 * missing invariant, not of two careless authors. A doc comment did not prevent
 * either one — `models/ShareClass.js:43` has said "Multiple (e.g., 1x, 2x)"
 * the whole time.
 *
 * ## The convention, and why it is settled
 *
 * `models/ShareClass.js` is the authoritative computation and only type-checks
 * one way:
 *
 *     const preferenceAmount = pricePerShare * liquidationPreference * totalShares;
 *
 * Multiplying by invested capital means the field is a multiplier. Six
 * independent sites agree: that computation, `ShareClass.js`'s own doc comment,
 * `FundraisingModel`'s `default: 1`, `PreferredTerms.liquidationPreferenceMultiple`,
 * `ocfExportService` emitting it as `liquidation_preference_multiple`,
 * `dilutionCalculationService.js` assigning it straight to `liquidationMultiple`,
 * and the MCP `create_share_class` tool describing it to the model as
 * "Liquidation preference multiplier (e.g. 1 for 1x)".
 *
 * ## What this guard does and does not do
 *
 * It is a source-text guard, which is a weaker instrument than a behavioural
 * test and is used here deliberately: the thing being protected is a *unit
 * convention across files*, which no single runtime assertion can observe.
 * The behavioural coverage lives in
 * `tests/unit/controllers/waterfallLiquidationPreferenceMultiple.test.js` (the
 * waterfall money) and `tests/unit/services/valuation409APdfLiqPrefUnits.test.js`
 * (the 409A rendering); this file guards the two currency-formatting shapes
 * that those two regressions actually took, so a third instance of either is
 * caught at the diff rather than in a founder's exit model.
 *
 * It deliberately does NOT try to detect "any arithmetic involving the field",
 * which would flag the correct `pricePerShare * liquidationPreference *
 * totalShares` computation and every legitimate multiplier use. A guard that
 * cries wolf on correct code gets an allowlist entry and then gets ignored —
 * see #1235 for what happens to a ratchet nobody can keep green.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '../..');

/** Read a repo file as text. */
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

/**
 * Strip comments so a fix's own explanatory comment — which necessarily quotes
 * the broken code it replaced — cannot satisfy or trip a match.
 *
 * #1544: an over-eager stripper silently ate real code here. This one removes
 * only whole-line `//` comments and `/* *\/` blocks, and the callers below
 * assert on a known-present line afterwards so a stripper that ate too much
 * fails loudly instead of passing vacuously.
 */
const stripComments = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');

describe('Issue #1518 — liquidationPreference is a multiple, repo-wide', () => {
  describe('the authoritative computation is intact', () => {
    it('ShareClass still derives a dollar preference by multiplying by invested capital', () => {
      const code = stripComments(read('models/ShareClass.js'));

      // This single line is what makes the unit a fact rather than a
      // convention. If it ever changes shape, every claim in this file and in
      // both fix commits needs re-deriving, so it is asserted directly.
      expect(code).toMatch(
        /preferenceAmount\s*=\s*pricePerShare\s*\*\s*liquidationPreference\s*\*\s*totalShares/
      );
    });

    it('ShareClass declares the unit at the field', () => {
      // The doc comment, asserted so it cannot be dropped in a refactor. It did
      // not prevent either regression on its own, which is why the rest of this
      // file exists — but removing it would make the next reader's job harder.
      expect(read('models/ShareClass.js')).toMatch(
        /liquidationPreference:[^\n]*\n?[^\n]*Multiple/i
      );
    });
  });

  describe('no site formats the field as currency', () => {
    // The exact shape of the 409A regression: the field passed to a
    // dollar-formatting helper. Checked across every file that mentions the
    // field rather than only the known one, since the point is to catch the
    // THIRD instance, not to re-assert the second.
    const CURRENCY_FORMATTERS = /\b(fmt\$|formatCurrency|toCurrency|toLocaleString\(\s*['"]en-US['"]\s*,\s*\{\s*style:\s*['"]currency['"])/;

    const filesMentioningField = () => {
      const roots = ['controllers', 'services', 'models', 'routes', 'utils'];
      const out = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
          const rel = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(rel);
          else if (entry.name.endsWith('.js')) {
            const src = read(rel);
            if (src.includes('liquidationPreference')) out.push(rel);
          }
        }
      };
      for (const r of roots) walk(r);
      return out;
    };

    it('finds the files it means to check (guard against a vacuous pass)', () => {
      const files = filesMentioningField();
      // If this ever drops to 0 the sweep below would pass trivially.
      expect(files.length).toBeGreaterThanOrEqual(5);
      expect(files).toContain(path.join('models', 'ShareClass.js'));
      expect(files).toContain(path.join('services', 'valuation409APdfService.js'));
    });

    it('never passes liquidationPreference to a currency formatter', () => {
      const offenders = [];

      for (const rel of filesMentioningField()) {
        const code = stripComments(read(rel));
        for (const [i, line] of code.split('\n').entries()) {
          if (!line.includes('liquidationPreference')) continue;
          if (CURRENCY_FORMATTERS.test(line)) {
            offenders.push(`${rel}:${i + 1}  ${line.trim()}`);
          }
        }
      }

      expect(offenders).toEqual([]);
    });
  });

  describe('no site treats the field as an investment amount', () => {
    // The exact shape of the waterfall regression: the multiple used as a
    // fallback for a dollar-denominated field. These three names are the
    // dollar-denominated fields the waterfall service and the 409A service
    // actually spend.
    const DOLLAR_FIELDS = ['originalInvestment', 'investmentAmount', 'preferenceAmount'];

    it('never assigns liquidationPreference into a dollar-denominated field', () => {
      const offenders = [];
      const roots = ['controllers', 'services'];

      const walk = (dir) => {
        for (const entry of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
          const rel = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(rel);
            continue;
          }
          if (!entry.name.endsWith('.js')) continue;

          const code = stripComments(read(rel));
          for (const [i, line] of code.split('\n').entries()) {
            if (!line.includes('liquidationPreference')) continue;

            for (const field of DOLLAR_FIELDS) {
              // `<dollarField>: ... liquidationPreference` on one line — an
              // assignment or a `||` fallback chain, which is precisely how the
              // waterfall bug was written.
              //
              // `preferenceAmount = pricePerShare * liquidationPreference *
              // totalShares` is the deliberate exception: there the multiple is
              // multiplied by a price and a share count, which is the CORRECT
              // derivation and the one ShareClass.js is authoritative for.
              const assigns = new RegExp(`\\b${field}\\s*[:=][^;]*liquidationPreference`);
              if (!assigns.test(line)) continue;
              if (/pricePerShare\s*\*\s*liquidationPreference\s*\*\s*totalShares/.test(line)) {
                continue;
              }
              offenders.push(`${rel}:${i + 1}  ${line.trim()}`);
            }
          }
        }
      };
      for (const r of roots) walk(r);

      expect(offenders).toEqual([]);
    });

    it('detects the waterfall regression shape if it is reintroduced', () => {
      // Proves the matcher above is not vacuous, by running it against the
      // exact line that was live in production before PR #1610.
      const regressed = '      originalInvestment: sc.originalInvestment || sc.preferenceAmount || sc.liquidationPreference || 0,';
      const assigns = /\boriginalInvestment\s*[:=][^;]*liquidationPreference/;

      expect(assigns.test(regressed)).toBe(true);
      // And the authoritative computation is correctly NOT flagged.
      const correct = '        const preferenceAmount = pricePerShare * liquidationPreference * totalShares;';
      expect(
        /pricePerShare\s*\*\s*liquidationPreference\s*\*\s*totalShares/.test(correct)
      ).toBe(true);
    });
  });

  describe('every schema declaring the field annotates its unit', () => {
    // The ambiguity that caused both regressions lives here: a bare
    // `{ type: 'number', min: 0 }` tells the next author nothing, and two of
    // these declarations had exactly that.
    const SCHEMA_FILES = [
      'models/ShareClass.js',
      'models/ModelScenario.js',
      'models/FundraisingModel.js',
      'models/WaterfallAllocation.js'
    ];

    it.each(SCHEMA_FILES)('%s says what the unit is near the declaration', (rel) => {
      const src = read(rel);
      const lines = src.split('\n');
      const idx = lines.findIndex((l) => /liquidationPreference/.test(l));

      expect(idx).toBeGreaterThanOrEqual(0);

      // A symmetric window: an annotation may sit as a trailing comment on the
      // line, in a block just above it, or — where the field is named inside a
      // shape comment rather than declared as its own key, as in
      // WaterfallAllocation — in the paragraph just below. All three are
      // equally readable at the point of use, which is what this asserts; the
      // guard should not dictate comment placement.
      const window = lines
        .slice(Math.max(0, idx - 4), Math.min(lines.length, idx + 12))
        .join('\n');
      expect(window).toMatch(/multiple|multiplier|\bdollar|\bUSD\b|amount in/i);
    });
  });
});
