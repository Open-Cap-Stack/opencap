'use strict';

/**
 * Issue #1973 — caller-level tests for the sites #1973 records as bitten by
 * `numericField(x, N)` returning 0 (not N) for `null` / `''` / `[]`.
 *
 * Option B moved "absent means N" into the helper. These tests drive each
 * real caller — not the helper — with every absent shape, a stored 0, and a
 * genuine value, so that:
 *
 *   - removing a caller's guard where 0 is impossible is proven safe, and
 *   - keeping a caller's guard where a stored 0 is still wrong is proven
 *     load-bearing (the helper deliberately returns 0 for a stored 0).
 *
 * The five sites from #1973's table, plus the two later instances whose code
 * this change touches (#2111's document versions, #2117's vesting cliff).
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

/** The absent shapes option B routes to the fallback. */
const ABSENT = [
  ['null', null],
  ['an empty string', ''],
  ['a whitespace string', '   '],
  ['an empty array', []],
  ['undefined', undefined]
];

/** A ZeroDB base-model stand-in recording writes (see counterThresholdGates). */
function makeBaseMock() {
  const state = { row: null, writes: [] };
  const BOUND = [
    'find', 'findById', 'updateMany', 'findOneAndUpdate', 'findByIdAndUpdate',
    'deleteOne', 'deleteMany', 'findOneAndDelete', 'findByIdAndDelete',
    'countDocuments', 'exists', 'distinct', 'aggregate'
  ];
  const mock = {
    createModel: jest.fn(() => {
      const base = {
        create: jest.fn(async (data) => data),
        findOne: jest.fn(async () => state.row),
        updateOne: jest.fn(async (query, update) => {
          state.writes.push(update && update.$set ? update.$set : update);
          return state.row;
        })
      };
      BOUND.forEach((name) => { base[name] = jest.fn(async () => null); });
      base.find = jest.fn(async () => []);
      return base;
    })
  };
  return { mock, state };
}

// ---------------------------------------------------------------------------
// 1. services/safeDilutionService.js — MFN cap (#1779)
// ---------------------------------------------------------------------------
describe('#1973 site 1: safeDilutionService.calculateMFNTerms', () => {
  const SAFEDilutionService = require('../../services/safeDilutionService');

  it.each(ABSENT)('a SAFE whose cap is %s does not report a $0 MFN cap', (_l, value) => {
    const mfn = SAFEDilutionService.calculateMFNTerms([
      { safeId: 's1', valuationCap: value, discountRate: value }
    ]);
    expect(mfn.valuationCap).toBeNull();
    expect(mfn.discountRate).toBeNull();
    expect(mfn.mfnTriggered).toBe(false);
  });

  it.each(ABSENT)('a %s cap does not out-compete a real one', (_l, value) => {
    const mfn = SAFEDilutionService.calculateMFNTerms([
      { safeId: 's1', valuationCap: '8000000', discountRate: '15' },
      { safeId: 's2', valuationCap: value, discountRate: value }
    ]);
    expect(mfn.valuationCap).toBe(8000000);
    expect(mfn.discountRate).toBe(15);
  });
});

// ---------------------------------------------------------------------------
// 2. models/ScheduledTrigger.js — maxAttempts (#1892)
// ---------------------------------------------------------------------------
describe('#1973 site 2: ScheduledTrigger.markFailed maxAttempts', () => {
  let ScheduledTrigger;
  let state;

  beforeEach(() => {
    jest.resetModules();
    const built = makeBaseMock();
    state = built.state;
    jest.doMock('../../models/base/ZeroDBModel', () => built.mock);
    ScheduledTrigger = require('../../models/ScheduledTrigger');
  });

  afterEach(() => {
    jest.dontMock('../../models/base/ZeroDBModel');
  });

  it.each(ABSENT)('an absent maxAttempts (%s) means the schema default of 3', async (_l, value) => {
    // attempts 1 -> 2 stays pending; 2 -> 3 fails. A limit of 0 would fail on 1.
    state.row = { scheduleId: 't', status: 'pending', attempts: '1', maxAttempts: value };
    await ScheduledTrigger.markFailed('t', 'boom');
    expect(state.writes[0].status).toBe('pending');

    state.row = { scheduleId: 't', status: 'pending', attempts: '2', maxAttempts: value };
    state.writes = [];
    await ScheduledTrigger.markFailed('t', 'boom');
    expect(state.writes[0].status).toBe('failed');
  });

  it.each([[0], ['0'], [-1]])(
    'a STORED non-positive maxAttempts (%p) still falls back — the > 0 guard is kept',
    async (value) => {
      // The helper returns 0 for a stored 0 by design, so this guard is what
      // stops "never attempt". Kept, not redundant.
      state.row = { scheduleId: 't', status: 'pending', attempts: '0', maxAttempts: value };
      await ScheduledTrigger.markFailed('t', 'boom');
      expect(state.writes[0].status).toBe('pending');
    }
  );

  it('honours a real stored limit', async () => {
    state.row = { scheduleId: 't', status: 'pending', attempts: '4', maxAttempts: '5' };
    await ScheduledTrigger.markFailed('t', 'boom');
    expect(state.writes[0].status).toBe('failed');
  });
});

// ---------------------------------------------------------------------------
// 3. models/WebhookDelivery.js — retry ceiling (#1892)
// ---------------------------------------------------------------------------
describe('#1973 site 3: WebhookDelivery.calculateNextRetry maxRetries', () => {
  let WebhookDelivery;

  beforeEach(() => {
    jest.resetModules();
    const built = makeBaseMock();
    jest.doMock('../../models/base/ZeroDBModel', () => built.mock);
    WebhookDelivery = require('../../models/WebhookDelivery');
  });

  afterEach(() => {
    jest.dontMock('../../models/base/ZeroDBModel');
  });

  it.each(ABSENT.filter(([l]) => l !== 'undefined'))(
    'an absent maxRetries (%s) means the default ceiling of 3',
    (_l, value) => {
      expect(WebhookDelivery.calculateNextRetry({ attempts: '2' }, 60000, value)).not.toBeNull();
      expect(WebhookDelivery.calculateNextRetry({ attempts: '3' }, 60000, value)).toBeNull();
    }
  );

  it.each([[0], ['0'], [-1]])(
    'a stored non-positive maxRetries (%p) still falls back — the > 0 guard is kept',
    (value) => {
      expect(WebhookDelivery.calculateNextRetry({ attempts: '0' }, 60000, value)).not.toBeNull();
    }
  );

  it('honours a real limit', () => {
    expect(WebhookDelivery.calculateNextRetry({ attempts: '1' }, 60000, '1')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. services/reportLibraryService.js — template version (sweep agent)
// ---------------------------------------------------------------------------
describe('#1973 site 4: reportLibraryService.updateTemplate version', () => {
  let databaseAdapter;
  let reportLibraryService;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      updateOne: jest.fn(),
      findByIdAndUpdate: jest.fn().mockResolvedValue({}),
      findByIdAndDelete: jest.fn()
    }));
    databaseAdapter = require('../../services/databaseAdapter');
    reportLibraryService = require('../../services/reportLibraryService');
  });

  afterEach(() => {
    jest.dontMock('../../services/databaseAdapter');
  });

  const editedVersion = async (stored) => {
    databaseAdapter.findOne.mockResolvedValue({
      row_id: 't1', templateId: 'TPL-1', version: stored, name: 'q'
    });
    await reportLibraryService.updateTemplate('TPL-1', { name: 'renamed' });
    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    return update.version;
  };

  it.each(ABSENT)('an absent stored version (%s) advances to 2, not 1', async (_l, value) => {
    expect(await editedVersion(value)).toBe(2);
  });

  it('a stored string version advances numerically', async () => {
    expect(await editedVersion('3')).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 5. models/WaterfallAllocation.js — conversionRatio (#1962)
// ---------------------------------------------------------------------------
describe('#1973 site 5: WaterfallAllocation conversionRatio', () => {
  jest.doMock('../../services/zerodbService', () => ({
    initialize: jest.fn().mockResolvedValue(true),
    insertRow: jest.fn(),
    queryTable: jest.fn().mockResolvedValue({ data: [] }),
    updateRows: jest.fn(),
    deleteRows: jest.fn(),
    createTable: jest.fn()
  }));
  const WaterfallAllocation = require('../../models/WaterfallAllocation');

  /** Series A conversion threshold; 3.5 at 1:1 for this fixture (see #1962). */
  const seriesAThreshold = (ratio) => {
    const breakpoints = WaterfallAllocation.findConversionBreakpoints({
      shareClasses: [
        { shareClassId: 'common', name: 'Common', securityType: 'COMMON', shares: '4000000' },
        {
          shareClassId: 'seriesA', name: 'Series A', securityType: 'PREFERRED',
          shares: '2000000', liquidationPreference: 1, participatingPreferred: false,
          conversionRatio: ratio
        },
        {
          shareClassId: 'seriesB', name: 'Series B', securityType: 'PREFERRED',
          shares: '1000000', liquidationPreference: 1, participatingPreferred: false,
          conversionRatio: '1'
        }
      ]
    });
    return breakpoints.find(
      (b) => b.shareClassId === 'seriesA' && b.breakpointType === 'CONVERSION_THRESHOLD'
    ).enterpriseValueThreshold;
  };

  it.each(ABSENT)('an absent ratio (%s) is 1:1', (_l, value) => {
    expect(seriesAThreshold(value)).toBeCloseTo(3.5, 6);
  });

  it.each([[0], ['0'], [-2]])(
    'a stored non-positive ratio (%p) is still 1:1 — the > 0 guard is kept',
    (value) => {
      expect(seriesAThreshold(value)).toBeCloseTo(3.5, 6);
    }
  );

  it('honours a real 2:1 ratio', () => {
    expect(seriesAThreshold('2')).toBeCloseTo(2.25, 6);
  });
});

// ---------------------------------------------------------------------------
// 6. services/documentVersionService.js — versionNumber / majorVersion (#2111)
// ---------------------------------------------------------------------------
describe('#1973 site 6: documentVersionService version allocation', () => {
  let databaseAdapter;
  let documentVersionService;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('../../services/databaseAdapter', () => ({
      find: jest.fn(),
      findOne: jest.fn(),
      findById: jest.fn(),
      findByIdAndUpdate: jest.fn().mockResolvedValue({}),
      create: jest.fn((_m, payload) => Promise.resolve(payload)),
      count: jest.fn().mockResolvedValue(0)
    }));
    jest.doMock('../../services/fileStorageService', () => ({
      uploadFile: jest.fn().mockResolvedValue({}),
      downloadFile: jest.fn().mockResolvedValue({ data: Buffer.from('body') })
    }));
    databaseAdapter = require('../../services/databaseAdapter');
    documentVersionService = require('../../services/documentVersionService');
  });

  afterEach(() => {
    jest.dontMock('../../services/databaseAdapter');
    jest.dontMock('../../services/fileStorageService');
  });

  const created = () => databaseAdapter.create.mock.calls
    .map((c) => c[1])
    .find((p) => p && p.versionNumber !== undefined);

  const createWithLatest = async (latest, versionData = {}) => {
    databaseAdapter.find.mockResolvedValue([{ row_id: 'row_latest', documentId: 'DOC-1', ...latest }]);
    await documentVersionService.createVersion('DOC-1', Buffer.from('new body'), {
      author: 'u1', originalFilename: 'spa.pdf', mimeType: 'application/pdf', ...versionData
    });
    return created();
  };

  it.each(ABSENT)('createVersion: an absent latest versionNumber (%s) allocates 2', async (_l, value) => {
    const v = await createWithLatest({ versionNumber: value, majorVersion: 1, minorVersion: 0 });
    expect(v.versionNumber).toBe(2);
  });

  it.each(ABSENT)('createVersion: an absent majorVersion (%s) is read as 1', async (_l, value) => {
    const minor = await createWithLatest({ versionNumber: 3, majorVersion: value, minorVersion: 0 });
    expect(minor.majorVersion).toBe(1);

    databaseAdapter.create.mockClear();
    const major = await createWithLatest(
      { versionNumber: 3, majorVersion: value, minorVersion: 0 }, { majorVersionBump: true }
    );
    expect(major.majorVersion).toBe(2);
  });

  it('createVersion: a genuine string versionNumber advances numerically', async () => {
    const v = await createWithLatest({ versionNumber: '5', majorVersion: '2', minorVersion: '1' });
    expect(v.versionNumber).toBe(6);
    expect(v.majorVersion).toBe(2);
  });

  it.each(ABSENT)('restoreVersion: an absent latest versionNumber (%s) allocates 2', async (_l, value) => {
    databaseAdapter.find.mockResolvedValue([
      { row_id: 'row_latest', documentId: 'DOC-1', versionNumber: value, majorVersion: value }
    ]);
    databaseAdapter.findById.mockResolvedValue({
      row_id: 'row_v1', documentId: 'DOC-1', versionNumber: 1,
      originalFilename: 'spa.pdf', mimeType: 'application/pdf',
      storageReference: { fileKey: 'opencap/documents/DOC-1/v1/spa.pdf' }, metadata: {}
    });
    await documentVersionService.restoreVersion('row_v1', { author: 'u1' });
    const v = created();
    expect(v.versionNumber).toBe(2);
    expect(v.majorVersion).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. services/vestingCalculatorService.js — cliff and period (#2117)
// ---------------------------------------------------------------------------
describe('#1973 site 7: vestingCalculatorService period defaults', () => {
  const vestingCalculatorService = require('../../services/vestingCalculatorService');

  const schedule = (overrides = {}) => ({
    scheduleId: 'VS-1',
    totalShares: '100000',
    vestingStartDate: '2026-01-01T00:00:00.000Z',
    vestingFrequency: 'monthly',
    cliffPeriodMonths: '12',
    vestingPeriodMonths: '48',
    ...overrides
  });

  it.each(ABSENT.filter(([l]) => l !== 'undefined'))(
    'a %s cliff keeps its pre-#1973 reading of "no cliff" — matching the write side',
    (_l, value) => {
      // DELIBERATE: models/VestingSchedule.js stores cliffDate = vestingStart
      // for these values, so the calculator must not invent a 12-month cliff
      // on read. Option B in the helper would have; this caller opts out.
      const oneMonthIn = vestingCalculatorService.calculateVestedShares(
        schedule({ cliffPeriodMonths: value }), new Date('2026-02-01T00:00:00.000Z')
      );
      expect(oneMonthIn.cliffReached).toBe(true);
      expect(oneMonthIn.vestedShares).toBeGreaterThan(0);
    }
  );

  it('an undefined cliff is still the 12-month default', () => {
    const s = schedule();
    delete s.cliffPeriodMonths;
    const atMonth7 = vestingCalculatorService.calculateVestedShares(
      s, new Date('2026-08-01T00:00:00.000Z')
    );
    expect(atMonth7.cliffReached).toBe(false);
    expect(atMonth7.vestedShares).toBe(0);
  });

  it('a STORED 0 cliff still means "no cliff" — no floor', () => {
    const oneMonthIn = vestingCalculatorService.calculateVestedShares(
      schedule({ cliffPeriodMonths: 0 }), new Date('2026-02-01T00:00:00.000Z')
    );
    expect(oneMonthIn.cliffReached).toBe(true);
    expect(oneMonthIn.vestedShares).toBeGreaterThan(0);
  });

  it.each(ABSENT.concat([['a stored 0', 0], ["a stored '0'", '0']]))(
    'a %s vesting period is 48 months — the || 48 floor stays for the stored 0',
    (_l, value) => {
      const halfway = vestingCalculatorService.calculateVestedShares(
        schedule({ vestingPeriodMonths: value }), new Date('2028-01-01T00:00:00.000Z')
      );
      expect(halfway.vestedShares).toBe(50000);
    }
  );
});
