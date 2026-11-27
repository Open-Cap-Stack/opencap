'use strict';

/**
 * Issue #2096: `SPVAsset.getTotalValueBySPVID` summed `asset.Value` with a raw
 * `+`, so ZeroDB's string-typed numerics CONCATENATED. Three assets of
 * $1,500,000 / $500,000 / $250,000 returned the string
 * "01500000500000250000" instead of 2250000, and
 * `controllers/SPVasset.js:197` assigns that straight into the response body
 * of `GET /api/spvassets/valuation/spv/:spvId`.
 *
 * A MISSED SITE, TWICE OVER, which is why this suite is a ratchet and not just
 * a test.
 *
 *   - #1805 fixed this exact expression on this exact field 80 lines later in
 *     the CONSUMING controller (`controllers/SPVasset.js:275`,
 *     `getAssetTypeValuation`). So one sibling endpoint was correct and the
 *     other was not, in the same file.
 *   - #1829 fixed the TWIN model (`models/SPVAssetModel.js:305`) and its
 *     comment names this method explicitly as the confusion risk: "models/
 *     SPVasset.js is a DIFFERENT model (table `spv_assets`, field `SPVID`)
 *     with its own getTotalValueBySPVID ... check the import line, not the
 *     symbol name."
 *
 * WHY THE EXISTING SUITES MISSED IT. Both mock the method away and feed it a
 * clean NUMBER — `SPVAssetController.test.js:19,217`
 * (`mockResolvedValue(300000)`) and `spvAssetValuationScope.test.js:40,90`
 * (`mockResolvedValue(5500000)`). A numeric fixture cannot exercise a
 * string-coercion bug, and a mocked method cannot exercise its own reducer.
 * So this suite mocks only the TRANSPORT and uses DB-SHAPED rows: `Value` as a
 * string, which is what a real `row_data` carries.
 */

jest.mock('../../services/zerodbService');

const fs = require('fs');
const path = require('path');

const zerodbService = require('../../services/zerodbService');
const SPVAsset = require('../../models/SPVasset');

const REPO_ROOT = path.join(__dirname, '..', '..');

/**
 * DB-shaped rows: `Value` is a STRING, as ZeroDB returns it for a real row
 * (#1220). A fixture with numeric values is the thing that hid this bug in two
 * existing suites, so it is the one shape this file must not use.
 */
function installTransport(values, { asString = true } = {}) {
  const rows = values.map((v, i) => ({
    row_id: `r${i}`,
    row_data: {
      AssetID: `ASSET_${i}`,
      SPVID: 'SPV_X',
      Type: 'Real Estate',
      Description: `asset ${i}`,
      Value: asString ? String(v) : v,
    },
  }));
  zerodbService.queryTable = jest.fn(async () => ({ data: rows }));
  return rows;
}

describe('#2096 getTotalValueBySPVID sums rather than concatenates', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns a NUMBER, not a concatenated string', async () => {
    installTransport([1500000, 500000, 250000]);

    const total = await SPVAsset.getTotalValueBySPVID('spv_x');

    // Both halves matter. The value assertion is the bug; the type assertion is
    // what makes a regression unambiguous — "01500000500000250000" is a string,
    // and a loose comparison would let it pass.
    expect(typeof total).toBe('number');
    expect(total).toBe(2250000);
  });

  it('agrees with itself whether the store returns strings or numbers', async () => {
    installTransport([1500000, 500000, 250000], { asString: true });
    const fromStrings = await SPVAsset.getTotalValueBySPVID('spv_x');

    installTransport([1500000, 500000, 250000], { asString: false });
    const fromNumbers = await SPVAsset.getTotalValueBySPVID('spv_x');

    expect(fromStrings).toBe(fromNumbers);
  });

  it('treats an absent Value as contributing nothing, not as NaN', async () => {
    // numericField's 0 fallback is correct for a TOTAL: one unreadable row
    // should cost its own contribution, not turn the whole figure into "$NaN",
    // which is indistinguishable from an outage and strictly less useful than a
    // slightly-low total next to a visible asset count.
    const rows = installTransport([1000000, 2000000]);
    delete rows[1].row_data.Value;

    const total = await SPVAsset.getTotalValueBySPVID('spv_x');

    expect(Number.isNaN(total)).toBe(false);
    expect(total).toBe(1000000);
  });

  it('returns 0 for no assets rather than a string or undefined', async () => {
    installTransport([]);

    const total = await SPVAsset.getTotalValueBySPVID('spv_x');

    expect(total).toBe(0);
    expect(typeof total).toBe('number');
  });
});

describe('#2096 ratchet: no model sums a money field with a bare +', () => {
  /**
   * Three near-identical misses on one field across two issues (#1805, #1829)
   * is a class, not three accidents — and the twin-model pair that caused it is
   * still there. So the sweep is static, over `models/`, looking for a `reduce`
   * accumulator that adds a money-ish field without coercing it.
   *
   * Deliberately narrow: it matches `total + x.Field` / `sum + x.Field` shapes
   * where Field is a known money/share name, and passes anything wrapped in
   * `numericField(...)` or `Number(...)`. A broader regex would fire on honest
   * integer counters and get deleted by the next person it annoyed, which is
   * how a ratchet stops ratcheting.
   */
  const MONEY_FIELDS = [
    'Value',
    'currentValue',
    'investmentAmount',
    'equityPercentage',
    'committedAmount',
    'wiredAmount',
    'totalProceeds',
    'amount',
  ];

  function modelFiles() {
    const dir = path.join(REPO_ROOT, 'models');
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.js')) out.push(full);
      }
    };
    walk(dir);
    return out;
  }

  /**
   * Strip comments before sweeping.
   *
   * Not optional: the fix for this very issue QUOTES the broken expression in
   * its explanatory docblock, so a sweep over raw source flags the file it just
   * fixed. A ratchet that cannot survive being documented is a ratchet someone
   * deletes. (Cost me one red run to notice.)
   *
   * Deliberately simple — block comments then line comments. It can mangle a
   * `//` inside a string literal, which would only ever make the sweep MISS a
   * violation on such a line, never invent one; and the anti-vacuity test below
   * keeps a sweep that misses everything from passing silently.
   */
  function stripComments(source) {
    return source
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  }

  /** `(total|sum|acc) + <expr>.<MoneyField>` with no coercion around it. */
  function bareMoneyAdds(source) {
    const re = new RegExp(
      String.raw`\b(?:total|sum|acc|accumulator)\s*\+\s*(?!numericField\s*\()(?!Number\s*\()(?!parseFloat\s*\()` +
      String.raw`[A-Za-z_$][\w$]*(?:\?\.|\.)(?:${MONEY_FIELDS.join('|')})\b`,
      'g'
    );
    return stripComments(source).match(re) || [];
  }

  it('the sweep can actually find a violation, so a pass is not vacuous', () => {
    // Anti-vacuity against a synthetic sample, since the real tree should be
    // clean once this issue is fixed. Without this, a broken regex would make
    // the assertion below trivially true forever.
    const bad = 'return assets.reduce((total, asset) => total + asset.Value, 0);';
    const good = 'return assets.reduce((total, asset) => total + numericField(asset.Value), 0);';

    expect(bareMoneyAdds(bad)).toHaveLength(1);
    expect(bareMoneyAdds(good)).toHaveLength(0);
  });

  it('no model adds a money field into an accumulator uncoerced', () => {
    const offenders = [];
    for (const file of modelFiles()) {
      const hits = bareMoneyAdds(fs.readFileSync(file, 'utf8'));
      for (const hit of hits) {
        offenders.push(`${path.relative(REPO_ROOT, file)}: ${hit.trim()}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
