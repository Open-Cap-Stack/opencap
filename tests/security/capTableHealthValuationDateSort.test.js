/**
 * Issue #2015: `gatherCompanyData` picked the latest approved 409A with a bare
 * lexicographic `.sort()` on date strings.
 *
 * `Array.prototype.sort()` with no comparator stringifies and compares code-unit
 * order, which agrees with chronology only for a SINGLE zero-padded format. The
 * format here is not single: `models/Valuation409A.js:141` declares
 * `effectiveDate: { type: 'date' }`, but `models/base/ZeroDBModel.js:151-157`
 * VALIDATES WITHOUT COERCING — it returns a boolean, so anything `new Date()`
 * can parse is stored verbatim. All three write paths
 * (valuation409AController:403, :694, Valuation409A.submitDraft:547) pass the
 * client value straight through, and two formats are already generated in-repo
 * (`.toISOString()` and `.toISOString().split('T')[0]`).
 *
 * THE FAILURE IS SYSTEMATIC, NOT RANDOM. Any alphabetic month name sorts after
 * every ISO date because 'M' > '2' in code-unit order, so one
 * "March 15, 2026" row wins the `.pop()` over every correctly-formatted date in
 * the table regardless of year.
 *
 * WHY THIS ASSERTS AN INVARIANT RATHER THAN A FIXTURE
 *
 * A test pinned to specific strings proves only that those strings work. The
 * actual contract is "the chronologically latest approved row wins", so each
 * case states the expected winner independently and one case shuffles the input
 * order to prove the answer does not depend on storage order.
 *
 * `score409ACurrency` is deliberately NOT changed by #2015 — it already parses
 * with `new Date(...).getTime()` and is format-tolerant. That is what made this
 * bug quiet: the scorer faithfully scores whichever row the bad sort handed it,
 * and asserts `reason: 'Valuation is current'` about a stale one.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({ find: jest.fn() }));

const databaseAdapter = require('../../services/databaseAdapter');
const capTableHealth = require('../../services/capTableHealthService');

describe('Issue #2015: latest-409A selection is chronological, not lexicographic', () => {
  const mountValuations = (rows) => {
    databaseAdapter.find.mockImplementation(async (model) => (
      model === 'Valuation409A' ? rows : []
    ));
  };

  const approved = (effectiveDate) => ({
    companyId: 'c1', status: 'approved', effectiveDate,
    fairMarketValue: 1.25, valuationId: `val_${String(effectiveDate)}`,
  });

  beforeEach(() => jest.clearAllMocks());

  const latestOf = async () => (await capTableHealth.gatherCompanyData('c1')).lastValuationDate;

  describe('mixed formats the schema accepts', () => {
    it.each([
      // [label, rows, the chronologically-latest value]
      [
        'a human-readable month name against a newer ISO date',
        ['2026-11-20', 'March 15, 2026'],
        '2026-11-20',
      ],
      [
        'an abbreviated month name against a newer ISO date',
        ['2026-11-20', 'Mar 15, 2026'],
        '2026-11-20',
      ],
      [
        'a US-format date that IS the newest',
        ['2026-03-15', '11/20/2026'],
        '11/20/2026',
      ],
      [
        'full ISO against ISO date-only, both generated in-repo',
        ['2026-03-15', '2026-11-01T00:00:00.000Z'],
        '2026-11-01T00:00:00.000Z',
      ],
      [
        'a year boundary, where lexicographic happens to agree',
        ['2025-12-31T23:00:00.000Z', '2026-01-05'],
        '2026-01-05',
      ],
      [
        'three formats at once',
        ['2026-01-10', 'February 2, 2026', '2026-03-01T12:00:00.000Z'],
        '2026-03-01T12:00:00.000Z',
      ],
    ])('picks the chronologically latest with %s', async (_label, dates, expected) => {
      mountValuations(dates.map(approved));

      expect(await latestOf()).toBe(expected);
    });

    it('does not depend on the order storage happened to return', async () => {
      const dates = ['2026-11-20', 'March 15, 2026', '2026-01-02'];

      for (const rotation of [0, 1, 2]) {
        jest.clearAllMocks();
        const rotated = [...dates.slice(rotation), ...dates.slice(0, rotation)];
        mountValuations(rotated.map(approved));

        expect(await latestOf()).toBe('2026-11-20');
      }
    });
  });

  describe('a value that cannot be parsed is dropped, never selected', () => {
    it('an unparseable date does not win the sort', async () => {
      // Pre-fix 'tomorrow' would sort after every ISO date ('t' > '2') and be
      // handed to score409ACurrency, which turns it into NaN months.
      mountValuations([approved('2026-11-20'), approved('tomorrow')]);

      expect(await latestOf()).toBe('2026-11-20');
    });

    it('all-unparseable yields null rather than a garbage date', async () => {
      mountValuations([approved('tomorrow'), approved('n/a')]);

      expect(await latestOf()).toBeNull();
    });

    it('a Date object sorts by its time, not its toString', async () => {
      // `new Date(...).toString()` begins with a weekday name, so under a
      // lexicographic sort a Date's order is decided by the day of the week.
      mountValuations([approved(new Date('2026-03-15')), approved(new Date('2026-11-20'))]);

      expect(new Date(await latestOf()).getTime())
        .toBe(new Date('2026-11-20').getTime());
    });
  });

  describe('the pre-existing contract is unchanged', () => {
    it('only approved valuations count', async () => {
      mountValuations([
        approved('2026-01-01'),
        { companyId: 'c1', status: 'requested', effectiveDate: '2026-11-20' },
        { companyId: 'c1', status: 'draft', effectiveDate: '2026-12-31' },
      ]);

      expect(await latestOf()).toBe('2026-01-01');
    });

    it('an approved row with no effectiveDate is skipped', async () => {
      mountValuations([
        approved('2026-01-01'),
        { companyId: 'c1', status: 'approved' },
      ]);

      expect(await latestOf()).toBe('2026-01-01');
    });

    it('no valuations at all yields null', async () => {
      mountValuations([]);

      expect(await latestOf()).toBeNull();
    });

    it('the selected value is returned RAW, so score409ACurrency still reads it', async () => {
      // The fix must not hand downstream a timestamp or a normalised string:
      // score409ACurrency's input contract is the stored value.
      mountValuations([approved('2026-11-01T00:00:00.000Z'), approved('2026-03-15')]);

      const raw = await latestOf();
      expect(raw).toBe('2026-11-01T00:00:00.000Z');
      expect(typeof raw).toBe('string');

      const scored = capTableHealth.score409ACurrency({ lastValuationDate: raw });
      expect(Number.isFinite(scored.score)).toBe(true);
      expect(Number.isFinite(scored.monthsOld)).toBe(true);
    });
  });

  describe('the consequence the bad sort produced', () => {
    it('a current valuation is no longer scored as if it were the stale one', async () => {
      // Pre-fix: 'March 15, 2026' won, scoring 53/100 at 8.4 months old while
      // asserting reason 'Valuation is current' — 15% of the health score
      // (DIMENSION_WEIGHTS.valuation409ACurrency) computed from the wrong row.
      const recent = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); // a week ago
      const recentIso = recent.toISOString().split('T')[0];
      mountValuations([approved(recentIso), approved('March 15, 2020')]);

      const picked = await latestOf();
      expect(picked).toBe(recentIso);

      const scored = capTableHealth.score409ACurrency({ lastValuationDate: picked });
      expect(scored.monthsOld).toBeLessThan(1);
      expect(scored.score).toBeGreaterThan(95);
    });
  });
});
