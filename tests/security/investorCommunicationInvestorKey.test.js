/**
 * Issue #1618 — `investor._id` is `undefined` on every ZeroDB-native investor
 * row, and six sites read it directly instead of the service's own resolver.
 *
 * ## Why `investor._id` is undefined
 *
 * `segmentInvestors` gets its rows from `databaseAdapter.find('Investor', ...)`,
 * and the adapter's unwrap attaches only `row_id`:
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * ZeroDB rows carry `row_id`, never `_id` (#1178). The service already knows
 * this — it has an `investorKey()` resolver, written for #1302, with a docblock
 * explaining exactly this hazard — and uses it for segmentation include/exclude
 * filtering while six other sites read `investor._id` raw.
 *
 * ## The two halves, which are NOT equally serious
 *
 * **The audit half** (5 sites): `deliveryTracking[]` entries and the
 * `deliveryStatuses[]` returned from a send all carry `investorId: undefined`.
 * Messages are still delivered — `sendEmail`/`sendSMS` key off
 * `investor.email`/`investor.phone`, which are real fields — so the damage is
 * that nothing can attribute a sent/failed status to a specific investor.
 * "Did investor X get this?" and "retry only the failures" cannot work.
 *
 * **The preference half** (1 site, `filterByPreferences` →
 * `getInvestorPreferences(investor._id, companyId)`): this one decides WHO GETS
 * SENT TO, and it fails in the worst available direction. See below.
 *
 * ## Why the preference site is a compliance bug, measured not inferred
 *
 * `JSON.stringify({ investorId: undefined, companyId: 'COMP-1' })` is
 * `'{"companyId":"COMP-1"}'` — the key evaporates on the wire (#1033). So the
 * lookup degrades from "this investor's preferences" to "any preference row for
 * this company", and `findOne` returns the first match.
 *
 * Two existing protections both legitimately decline to catch it:
 *
 *   - **#1033's detector** covers only TENANCY keys, and says so deliberately:
 *     "An undefined `status` filter widens a query within one tenant, which is
 *     a correctness bug, not a cross-tenant leak." `investorId` is exactly that
 *     case, so it passes with no warning.
 *   - **#979's exact-match post-filter** skips undefined filter values as
 *     "match everything", so it cannot re-narrow what already evaporated.
 *     Verified directly: feeding it two preference rows for one company and a
 *     filter of `{ investorId: undefined, companyId }` returns the FIRST row.
 *
 * So every investor in a segmentation batch is evaluated against the SAME
 * arbitrary investor's preferences. One investor's `unsubscribedAll` suppresses
 * the whole company's segment; one investor's opt-in overrides everyone else's
 * real opt-out and sends communications to people who unsubscribed. That is
 * CAN-SPAM/TCPA-adjacent, not a cosmetic audit defect.
 *
 * ## Six sites, not the four the issue reports
 *
 * `sendPortalNotification` (`:344`) has the same pattern and was not listed.
 * Counted here so the fix is not declared complete with one site live.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn((m, d) => Promise.resolve(d)),
  findByIdAndUpdate: jest.fn((m, id, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const service = require('../../services/investorCommunicationService');

/**
 * An investor row shaped the way the adapter really returns one: `row_id` and
 * the business `investorId`, and NO `_id`. Every assertion here depends on
 * that absence, so it is built explicitly rather than with a spread that might
 * quietly reintroduce the field.
 */
const zerodbInvestor = (investorId, over = {}) => ({
  row_id: `row_${investorId}`,
  investorId,
  companyId: 'COMP-1618',
  name: `Investor ${investorId}`,
  email: `${investorId}@example.com`.toLowerCase(),
  phone: '+15550000000',
  _type: 'investor',
  ...over,
});

describe('#1618 the premise: ZeroDB investor rows have no _id', () => {
  it('investorKey resolves a row the adapter returned, where _id is undefined', () => {
    const inv = zerodbInvestor('INV-AAA');
    // The bug in one line: the field six sites read does not exist.
    expect(inv._id).toBeUndefined();
    expect(service.investorKey(inv)).toBe('INV-AAA');
  });

  it('investorKey falls back to row_id when there is no business id', () => {
    const inv = zerodbInvestor('INV-AAA', { investorId: undefined });
    expect(service.investorKey(inv)).toBe('row_INV-AAA');
  });
});

describe('#1618 the preference lookup must be keyed on a real id', () => {
  beforeEach(() => jest.clearAllMocks());

  it('passes a defined investor id to the preference lookup', async () => {
    // THE CORE ASSERTION. With `investor._id` the first argument is undefined,
    // the key evaporates from the serialised filter, and the lookup returns
    // whichever preference row the company happens to match first.
    databaseAdapter.findOne.mockResolvedValue(null);

    await service.filterByPreferences(
      [zerodbInvestor('INV-AAA')], 'COMP-1618', 'quarterly_update'
    );

    expect(databaseAdapter.findOne).toHaveBeenCalledWith(
      'InvestorPreference',
      { investorId: 'INV-AAA', companyId: 'COMP-1618' }
    );
    // Spelled out separately, because `toHaveBeenCalledWith` on an object with
    // an undefined value is deceptively forgiving about the key's presence.
    const filter = databaseAdapter.findOne.mock.calls[0][1];
    expect(filter.investorId).toBeDefined();
  });

  it('looks each investor up under their OWN id, never a shared one', async () => {
    databaseAdapter.findOne.mockResolvedValue(null);

    await service.filterByPreferences(
      [zerodbInvestor('INV-AAA'), zerodbInvestor('INV-BBB'), zerodbInvestor('INV-CCC')],
      'COMP-1618',
      'quarterly_update'
    );

    const ids = databaseAdapter.findOne.mock.calls.map((c) => c[1].investorId);
    expect(ids).toEqual(['INV-AAA', 'INV-BBB', 'INV-CCC']);
    // Pre-fix this was [undefined, undefined, undefined] — three distinct
    // investors evaluated against one arbitrary preference row.
    expect(new Set(ids).size).toBe(3);
  });

  it('does NOT let one investor\'s unsubscribe suppress the whole segment', async () => {
    // The compliance failure in the suppressing direction. Only INV-AAA has
    // unsubscribed; BBB and CCC must still be sent to.
    databaseAdapter.findOne.mockImplementation(async (model, filter) => (
      filter.investorId === 'INV-AAA'
        ? { investorId: 'INV-AAA', companyId: 'COMP-1618', unsubscribedAll: true }
        : null
    ));

    const kept = await service.filterByPreferences(
      [zerodbInvestor('INV-AAA'), zerodbInvestor('INV-BBB'), zerodbInvestor('INV-CCC')],
      'COMP-1618',
      'quarterly_update'
    );

    expect(kept.map((i) => i.investorId)).toEqual(['INV-BBB', 'INV-CCC']);
  });

  it('does NOT let one investor\'s opt-in override another\'s real opt-out', async () => {
    // The worse direction, and the reason this is a compliance bug rather than
    // a correctness one: an investor who opted OUT receiving the send anyway.
    databaseAdapter.findOne.mockImplementation(async (model, filter) => (
      filter.investorId === 'INV-OPTOUT'
        ? {
          investorId: 'INV-OPTOUT',
          companyId: 'COMP-1618',
          notificationTypes: { quarterlyUpdates: false },
        }
        : {
          investorId: filter.investorId,
          companyId: 'COMP-1618',
          notificationTypes: { quarterlyUpdates: true },
        }
    ));

    const kept = await service.filterByPreferences(
      [zerodbInvestor('INV-OPTIN'), zerodbInvestor('INV-OPTOUT')],
      'COMP-1618',
      'quarterly_update'
    );

    expect(kept.map((i) => i.investorId)).toEqual(['INV-OPTIN']);
    expect(kept.map((i) => i.investorId)).not.toContain('INV-OPTOUT');
  });
});

describe('#1618 the delivery/audit trail must name a specific investor', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['sendEmail', 'email'],
    ['sendSMS', 'sms'],
    ['sendPortalNotification', 'portal'],
  ])('%s reports a defined investorId', async (method, channel) => {
    // sendPortalNotification is the 6th site, which the issue did not list.
    const result = await service[method](
      { communicationId: 'COMM-1', subject: 's', content: 'c' },
      zerodbInvestor('INV-AAA')
    );

    expect(result.channel).toBe(channel);
    expect(result.investorId).toBe('INV-AAA');
    expect(result.investorId).toBeDefined();
  });
});

describe('#1618 the ratchet: no site may read investor._id raw again', () => {
  const fs = require('fs');
  const path = require('path');

  const FILES = [
    'services/investorCommunicationService.js',
    'controllers/investorCommunicationController.js',
  ];

  it.each(FILES)('%s does not read investor._id directly', (rel) => {
    // The whole defect is that a resolver existed, was documented, was used in
    // one place, and was skipped in six others. A behavioural test per site
    // would not stop a seventh being added; this does.
    const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    expect(code).not.toMatch(/investor\s*\.\s*_id/);
  });

  it('the ratchet is not vacuous — it reads real files that use investorKey', () => {
    for (const rel of FILES) {
      const src = fs.readFileSync(path.join(__dirname, '../..', rel), 'utf8');
      expect(src.length).toBeGreaterThan(1000);
    }
    const svc = fs.readFileSync(
      path.join(__dirname, '../..', 'services/investorCommunicationService.js'), 'utf8'
    );
    expect(svc).toMatch(/investorKey\s*\(/);
  });
});
