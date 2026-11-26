/**
 * Issue #1480 — services/dataProcessing.js calls DataFrame.fromArray at nine
 * sites and that static method does not exist on data-forge.
 *
 * Verified directly rather than inferred:
 *
 *     typeof DataFrame.fromArray            -> 'undefined'
 *     new DataFrame([{a:1}]).toArray()      -> works
 *
 * So the constructor is fine; only `fromArray` is imaginary. Every loader in
 * the file therefore throws `TypeError: DataFrame.fromArray is not a function`
 * AFTER doing its I/O — the file reads the CSV, runs the Mongo query, or makes
 * the HTTP request, and only then fails. A caller sees a TypeError rather than
 * a data problem, and the fetch's side effects have already happened.
 *
 * A SECOND DEFECT THE ISSUE DID NOT MENTION, and it is why the suggested
 * mechanical substitution would have left one site broken. `saveAsCSV` does:
 *
 *     const DataFrame = require('data-forge');   // shadows the real import
 *     const df = DataFrame.fromArray(data);
 *
 * `require('data-forge')` returns the MODULE OBJECT, not the class. Verified:
 *
 *     typeof require('data-forge')              -> 'object'
 *     new (require('data-forge'))([{a:1}])      -> "mod is not a constructor"
 *
 * So blanket-replacing `DataFrame.fromArray(x)` with `new DataFrame(x)` would
 * fix eight sites and swap one TypeError for another at the ninth. The local
 * require has to go.
 *
 * NOT CURRENTLY REACHABLE, so this is a landmine rather than an outage:
 * routes/v1/dataProcessingRoutes.js is not mounted in app.js, and
 * dataProcessingController requires etlService / dataQualityService /
 * batchProcessingService / streamProcessingService — not this file. Same
 * reachability note as #1228 and #1444 on this module.
 *
 * KEPT RATHER THAN DELETED, following the precedent #1228 already set in this
 * file's own header: its live siblings are routed, so the module plausibly has
 * a future, and deleting it would be a product decision rather than a fix.
 * #1480 raises deletion as a possible answer; I am deliberately not taking it
 * unilaterally.
 */
process.env.SKIP_DB_SETUP = 'true';

/**
 * Mock shape copied from tests/security/dataProcessingApiSsrf — zerodbService
 * calls `axios.create()` at require time, so a bare `{ get }` makes the whole
 * suite fail to load rather than failing a test. Reusing the known-good shape
 * rather than rediscovering it.
 */
jest.mock('axios', () => {
  const instance = {
    get: jest.fn(), post: jest.fn(), put: jest.fn(),
    patch: jest.fn(), delete: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  return { ...instance, create: jest.fn(() => instance) };
});
jest.mock('../../../services/streamingService', () => ({
  publishEvent: jest.fn(async () => ({})),
}));

const axios = require('axios');
const { DataFrame } = require('data-forge');
const dataProcessing = require('../../../services/dataProcessing');

/** A DataFrame, whatever construction route was used. */
function isDataFrame(value) {
  return !!value && typeof value.toArray === 'function';
}

describe('#1480 the premise: fromArray does not exist, the constructor does', () => {
  it('data-forge exposes no DataFrame.fromArray', () => {
    // If a future data-forge adds this method, this test fails and tells the
    // next reader the workaround is no longer needed — better than silently
    // keeping a substitution nobody can justify.
    expect(typeof DataFrame.fromArray).toBe('undefined');
  });

  it('the constructor accepts an array of rows', () => {
    expect(new DataFrame([{ a: 1 }, { a: 2 }]).toArray()).toHaveLength(2);
  });

  it('requiring the package yields the module, NOT the class', () => {
    // The saveAsCSV shadowing bug in one line. This is why `new DataFrame(x)`
    // alone was not a sufficient fix.
    // eslint-disable-next-line global-require
    const mod = require('data-forge');
    expect(typeof mod).toBe('object');
    expect(typeof mod.DataFrame).toBe('function');
    expect(() => new mod([{ a: 1 }])).toThrow(/not a constructor/);
  });
});

describe('#1480 no site calls the imaginary method any more', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(
    path.join(__dirname, '../../../services/dataProcessing.js'),
    'utf8'
  );
  const codeOnly = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');

  it('strips comments without eating the module', () => {
    // Non-vacuity: the fix's own comments quote `fromArray` to explain it.
    expect(codeOnly).toMatch(/class |module\.exports|async /);
    expect(codeOnly).not.toMatch(/Issue #1480/);
  });

  it('contains zero DataFrame.fromArray calls in live code', () => {
    expect(codeOnly).not.toMatch(/DataFrame\.fromArray/);
  });

  it('does not re-require data-forge inside a method, shadowing the import', () => {
    // The saveAsCSV defect. A local `const DataFrame = require('data-forge')`
    // binds the module object over the correctly destructured top-level import.
    expect(codeOnly).not.toMatch(/const\s+DataFrame\s*=\s*require\(\s*['"]data-forge['"]\s*\)/);
    // ...while the correct top-level destructured import is still present.
    expect(codeOnly).toMatch(/const\s*\{\s*DataFrame\s*\}\s*=\s*require\(\s*['"]data-forge['"]\s*\)/);
  });
});

describe('#1480 each loader returns a usable DataFrame instead of throwing', () => {
  beforeEach(() => jest.clearAllMocks());

  it('loadFromAPI returns a DataFrame for an array payload', async () => {
    axios.get.mockResolvedValue({ data: [{ id: 1 }, { id: 2 }] });

    const df = await dataProcessing.loadFromAPI('https://example.com/data');

    expect(isDataFrame(df)).toBe(true);
    expect(df.toArray()).toHaveLength(2);
  });

  it('loadFromAPI normalises a NON-array payload rather than throwing', async () => {
    /**
     * #1480's own point: `loadFromAPI` receives whatever shape the remote
     * returned, so this is the one site where a blanket `new DataFrame(x)`
     * would just move the error. A remote answering an object, a string or
     * null must not crash the loader.
     */
    for (const payload of [{ id: 1 }, 'nope', null, undefined, 42]) {
      axios.get.mockResolvedValue({ data: payload });
      // eslint-disable-next-line no-await-in-loop
      const df = await dataProcessing.loadFromAPI('https://example.com/data');
      expect(isDataFrame(df)).toBe(true);
      expect(Array.isArray(df.toArray())).toBe(true);
    }
  });

  it('loadFromAPI wraps a single returned object as one row', async () => {
    // Discarding it would silently lose data; a lone record is the common
    // shape for a detail endpoint.
    axios.get.mockResolvedValue({ data: { id: 7, name: 'one' } });

    const df = await dataProcessing.loadFromAPI('https://example.com/data');

    expect(df.toArray()).toHaveLength(1);
    expect(df.toArray()[0]).toMatchObject({ id: 7 });
  });

  it('processFinancialData gets past the DataFrame construction', async () => {
    /**
     * Scoped deliberately to THIS issue's defect, and worth explaining because
     * the method still does not work end to end.
     *
     * Fixing the construction made THREE further defects visible that the
     * fromArray TypeError had been masking — it fired first, so nothing
     * downstream had ever executed:
     *
     *   1. `.parseFloats(['revenue', ...])` requires every value to be a
     *      STRING, and financial data arrives as numbers. Verified:
     *        new DataFrame([{revenue:'100'}]).parseFloats(['revenue']) -> works
     *        new DataFrame([{revenue:100}]).parseFloats(['revenue'])   -> throws
     *   2. `aggregateByMonth` returns `data.groupBy(...).select(...)`, which is
     *      a SERIES, not a DataFrame — so the `processedData.getSeries('date')`
     *      and `.count()` calls that follow it fail on a Series.
     *   3. (the same shape in `aggregateByQuarter`.)
     *
     * None of those is the nine-site class #1480 is about, and each needs its
     * own judgement call about the intended data contract. Filed separately
     * rather than folded in — the same reasoning #1480 itself gives for not
     * bundling into #1444's security fix, and the reason this test asserts the
     * BOUNDARY of this fix rather than a working method.
     *
     * So: assert the construction no longer throws, which is what was fixed.
     */
    await expect(
      dataProcessing.processFinancialData([
        { revenue: '100', expenses: '50', date: '2026-01-01' },
      ])
    ).rejects.toThrow(/getSeries is not a function/);
  });

  it('processFinancialData no longer fails with a fromArray TypeError', async () => {
    // Whatever else it does, the error must no longer be the one #1480 is
    // about. Pins the boundary of this fix without asserting the method is
    // wholly healthy, which it is not.
    await expect(
      dataProcessing.processFinancialData([{ revenue: 100, date: '2026-01-01' }])
    ).rejects.not.toThrow(/fromArray is not a function/);
  });

  it('processComplianceData no longer throws a TypeError', async () => {
    const result = await dataProcessing.processComplianceData(
      [{ amount: 100, status: 'ok' }],
      []
    );
    expect(result).toBeDefined();
  });

  it('generateQualityReport no longer throws a TypeError', async () => {
    const result = await dataProcessing.generateQualityReport([{ a: 1 }, { a: 2 }]);
    expect(result).toBeDefined();
  });

  it('processDataChunk no longer throws a TypeError', async () => {
    const result = await dataProcessing.processDataChunk([{ a: 1 }], [], 'chunk-1');
    expect(result).toBeDefined();
  });

  it('tolerates an empty array everywhere rather than special-casing it', async () => {
    axios.get.mockResolvedValue({ data: [] });
    const df = await dataProcessing.loadFromAPI('https://example.com/data');
    expect(df.toArray()).toEqual([]);

    await expect(dataProcessing.generateQualityReport([])).resolves.toBeDefined();
  });
});

describe('#1480 the #1444 SSRF guard still runs BEFORE the fetch', () => {
  /**
   * #1480 notes that `dataProcessingApiSsrf.test.js` was written so a fix here
   * cannot make its SSRF cases pass for the wrong reason — its safe-URL cases
   * assert `axios.get` was called with the validated URL rather than asserting
   * a successful return.
   *
   * Re-asserted here from the other direction: now that the loader can
   * actually SUCCEED, a blocked URL must still be refused before any request
   * goes out. Previously the TypeError masked the ordering; it no longer does,
   * which makes this the first point at which a guard-after-fetch bug would be
   * observable.
   */
  beforeEach(() => jest.clearAllMocks());

  it('refuses an internal address without calling axios', async () => {
    for (const bad of [
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:5000/admin',
      'http://127.0.0.1/',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(dataProcessing.loadFromAPI(bad)).rejects.toThrow();
      expect(axios.get).not.toHaveBeenCalled();
    }
  });
});
