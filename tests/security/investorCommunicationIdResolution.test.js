'use strict';

/**
 * Issue #1618 — every investor communication recorded `investorId: undefined`.
 *
 * `investors` comes from `investorCommunicationService.segmentInvestors()` →
 * `databaseAdapter.find('Investor', …)`, and the unwrap in
 * services/databaseAdapter.js attaches only `row_id`:
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * ZeroDB rows carry `row_id`, never `_id` (#1178). Six sites read
 * `investor._id` directly, so each got `undefined`.
 *
 * THE SITE THE ISSUE DID NOT FLAG IS THE WORST ONE
 *
 * #1618 reports the delivery-tracking records, which is real but is a
 * reporting problem. `filterByPreferences` (service :215) passed the same
 * undefined id to `getInvestorPreferences`, which looks up
 * `InvestorPreference` by `{ investorId, companyId }`. Undefined matched
 * nothing, so it fell through to its "return default preferences" branch — in
 * which email, portal notifications and every notification type are ENABLED.
 *
 * So an investor who had explicitly unsubscribed still received
 * communications: their preference row existed and was never found. A
 * fail-OPEN outcome on an opt-out, which is a compliance concern rather than a
 * reporting one. That is asserted first below.
 *
 * The fix routes all six through `investorKey`, the service's own resolver for
 * precisely this (added by #1302 and already used by its segmentation
 * filters), rather than inlining `row_id ?? _id` six times.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
  count: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/investorCommunicationService');

const COMPANY = 'ainative-studio';

/**
 * An investor exactly as databaseAdapter hands it back: the business id and
 * `row_id`, and NO `_id`. That absence is the bug, so a fixture carrying `_id`
 * would make every test here vacuous.
 */
const investorRow = (investorId, extra = {}) => ({
  investorId,
  row_id: `row-${investorId}`,
  name: `Investor ${investorId}`,
  email: `${investorId}@example.com`.toLowerCase(),
  companyId: COMPANY,
  ...extra
});

describe('#1618 the fixture itself has no _id, so these cannot pass vacuously', () => {
  it('a ZeroDB-shaped investor row carries row_id and not _id', () => {
    const row = investorRow('INV-1');
    expect(row.row_id).toBe('row-INV-1');
    expect(row._id).toBeUndefined();
    // And the resolver finds an id anyway.
    expect(service.investorKey(row)).toBe('INV-1');
  });
});

describe('#1618 an unsubscribed investor is actually filtered out', () => {
  beforeEach(() => jest.clearAllMocks());

  it('finds the preference row, so unsubscribedAll is honoured', async () => {
    const row = investorRow('INV-OPTOUT');

    // The preference store answers only for the investor's REAL id. Before the
    // fix the lookup arrived as `investorId: undefined`, matched nothing, and
    // the handler used all-enabled defaults.
    databaseAdapter.findOne.mockImplementation(async (model, query) => {
      if (model !== 'InvestorPreference') return null;
      if (query.investorId === 'INV-OPTOUT') return { investorId: 'INV-OPTOUT', unsubscribedAll: true };
      return null;
    });

    const kept = await service.filterByPreferences([row], COMPANY, 'quarterly_update');

    expect(kept).toEqual([]);
  });

  it('queries preferences by a defined id, never undefined', async () => {
    databaseAdapter.findOne.mockResolvedValue(null);

    await service.filterByPreferences([investorRow('INV-1')], COMPANY, 'quarterly_update');

    const prefLookups = databaseAdapter.findOne.mock.calls
      .filter(([model]) => model === 'InvestorPreference')
      .map(([, query]) => query);

    expect(prefLookups.length).toBeGreaterThan(0);
    for (const q of prefLookups) {
      expect(q.investorId).toBeDefined();
      expect(q.investorId).toBe('INV-1');
    }
  });

  it('still keeps an investor who has not unsubscribed', async () => {
    // A fix that filtered everyone out would pass the first test and be far
    // worse than the bug.
    databaseAdapter.findOne.mockResolvedValue(null); // no row -> defaults

    const kept = await service.filterByPreferences(
      [investorRow('INV-KEEP')],
      COMPANY,
      'quarterly_update'
    );

    expect(kept).toHaveLength(1);
    expect(service.investorKey(kept[0])).toBe('INV-KEEP');
  });

  it('honours a per-type opt-out, not just unsubscribedAll', async () => {
    databaseAdapter.findOne.mockImplementation(async (model, query) => {
      if (model !== 'InvestorPreference') return null;
      if (query.investorId !== 'INV-NOQ') return null;
      return {
        investorId: 'INV-NOQ',
        unsubscribedAll: false,
        notificationTypes: { quarterlyUpdates: false, annualReports: true }
      };
    });

    const kept = await service.filterByPreferences(
      [investorRow('INV-NOQ')],
      COMPANY,
      'quarterly_update'
    );

    expect(kept).toEqual([]);
  });
});

describe('#1618 delivery records carry a usable investor id', () => {
  beforeEach(() => jest.clearAllMocks());

  it('sendEmail reports the resolved id, not undefined', async () => {
    // Signature is (communication, investor) — I had these reversed first,
    // which surfaced as "Invalid email address" because the communication
    // object has no `email` field. Worth the note: the error message points at
    // the data, not at the call.
    const result = await service.sendEmail(
      { subject: 's', content: 'c', communicationType: 'quarterly_update' },
      investorRow('INV-7')
    );

    expect(result.investorId).toBe('INV-7');
    expect(result.investorId).not.toBeUndefined();
  });

  it('sendSMS reports the resolved id', async () => {
    const result = await service.sendSMS(
      { subject: 's', content: 'c', communicationType: 'quarterly_update' },
      investorRow('INV-8', { phone: '+15555550123' })
    );

    expect(result.investorId).toBe('INV-8');
  });

  it('falls back to row_id when the business id is absent', async () => {
    // investorKey's ordering is investorId -> row_id -> _id -> id. A row
    // without a business id must still be addressable, or the fix would swap
    // one undefined for another.
    const row = {
      row_id: 'row-only-123',
      name: 'No Business Id',
      email: 'rowonly@example.com',
      companyId: COMPANY
    };

    expect(service.investorKey(row)).toBe('row-only-123');
    const result = await service.sendEmail({ subject: 's', content: 'c' }, row);
    expect(result.investorId).toBe('row-only-123');
  });

  it('returns null rather than undefined for a row with no id at all', () => {
    // An explicit null is a value a caller can test for; undefined silently
    // matches nothing in a ZeroDB filter (#1033), which is how this bug
    // stayed invisible.
    expect(service.investorKey({ name: 'anonymous' })).toBeNull();
    expect(service.investorKey(null)).toBeNull();
    expect(service.investorKey(undefined)).toBeNull();
  });
});

describe('#1618 no site reads investor._id any more', () => {
  const fs = require('fs');
  const path = require('path');
  const REPO_ROOT = path.join(__dirname, '..', '..');

  // Strip comments: both files now explain the old pattern by quoting it, and
  // counting that as live code is a mistake I have made before in this repo.
  const codeOf = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  it.each([
    'services/investorCommunicationService.js',
    'controllers/investorCommunicationController.js'
  ])('%s routes every investor id through investorKey', (rel) => {
    const code = codeOf(rel);

    expect(code).not.toMatch(/investor\._id/);
    expect(code).toMatch(/investorKey\(investor\)/);
  });

  it('the controller uses the service resolver rather than a local copy', () => {
    // Six hand-copied `row_id ?? _id` expressions is the drift #984
    // documents — the next correction would reach five of them.
    const code = codeOf('controllers/investorCommunicationController.js');
    expect(code).toMatch(/investorCommunicationService\.investorKey\(investor\)/);
  });
});
