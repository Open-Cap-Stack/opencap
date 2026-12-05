/**
 * Issue #1629 — billingService passes `x._id` to `findByIdAndUpdate` on rows it
 * just read back through `databaseAdapter`, where `_id` does not exist.
 *
 * ## Why every one of these throws
 *
 * The adapter's unwrap attaches `row_id`, never `_id` (#1178):
 *
 *     return { ...item.row_data, row_id: item.row_id };
 *
 * And `findByIdAndUpdate` refuses a falsy id BY DESIGN — #818 added that guard
 * after `undefined` reaching the filter let one call update every row in a
 * table, because the post-filter reads an undefined value as "match
 * everything":
 *
 *     if (!id) throw new Error(`findByIdAndUpdate called with no id for ...`);
 *
 * So #818's guard is the reason this is a crash and not a data-destruction
 * event. It converted the catastrophe into a thrown error; the remaining defect
 * is that the caller passes the wrong field.
 *
 * `PaymentMethod` and `Subscription` are both created through
 * `databaseAdapter.create` (billingService:658, :1301, subscriptionService:88),
 * so these rows genuinely have no `_id` to read. This is not a "some rows have
 * it" situation.
 *
 * ## Why the existing billing suites did not catch it
 *
 * They build fixtures by hand, and the fixtures carry `_id` (or only exercise
 * read paths). A row shaped the way `databaseAdapter.findOne` ACTUALLY returns
 * one — `row_id` plus the business id, no `_id` — is what exposes it. Every
 * fixture here is built that way deliberately, and the first test asserts the
 * absence so a later "helpful" edit adding `_id` to the helper cannot quietly
 * make the rest vacuous.
 *
 * ## Why the Stripe ordering makes one of these worse than the rest
 *
 * In `upgradePlan`/`downgradePlan` the Stripe call happens BEFORE the local
 * write. A throw on the local write therefore leaves Stripe and OpenCap
 * disagreeing about what the customer is subscribed to — money moved, record
 * did not. That is asserted separately below rather than folded into the
 * generic cases.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter');
jest.mock('../../services/stripeService', () => ({
  isConfigured: jest.fn(() => false),
  updateSubscription: jest.fn(),
  createSubscription: jest.fn(),
  cancelSubscription: jest.fn(),
  attachPaymentMethod: jest.fn(),
  detachPaymentMethod: jest.fn(),
}));

const BillingService = require('../../services/billingService');
const databaseAdapter = require('../../services/databaseAdapter');

const COMPANY = 'COMP-1629';

/**
 * A row shaped the way `databaseAdapter.findOne`/`find` really returns one:
 * `row_id` and the business id, and NO `_id`.
 */
const adapterRow = (fields) => {
  const row = { row_id: `row_${fields.__n || '1'}`, companyId: COMPANY, ...fields };
  delete row.__n;
  delete row._id;
  return row;
};

const subscriptionRow = (over = {}) => adapterRow({
  subscriptionId: 'SUB-1629',
  planId: 'PLAN-STARTER',
  status: 'active',
  quantity: 1,
  ...over,
});

const planRow = (planId, over = {}) => adapterRow({
  planId,
  name: planId,
  price: 99,
  // upgradePlan/downgradePlan refuse an inactive plan before reaching the write
  // this issue is about, so the fixture has to clear that precondition for the
  // test to exercise anything.
  isActive: true,
  limits: {},
  features: [],
  ...over,
});

const methodRow = (n, over = {}) => adapterRow({
  __n: n,
  methodId: `PM-${n}`,
  paymentMethodId: `PM-${n}`,
  customerId: COMPANY,
  status: 'active',
  isDefault: false,
  ...over,
});

describe('#1629 the premise: adapter-returned billing rows have no _id', () => {
  it('a row shaped like findOne returns has row_id and no _id', () => {
    const sub = subscriptionRow();
    // The bug in one line. Asserted so that adding `_id` to the helper later
    // cannot silently make every test below pass for the wrong reason.
    expect(sub._id).toBeUndefined();
    expect(sub.row_id).toBeTruthy();
    expect(sub.subscriptionId).toBe('SUB-1629');
  });

  it('findByIdAndUpdate refuses a falsy id, which is why these throw (#818)', async () => {
    const real = jest.requireActual('../../services/databaseAdapter');
    await expect(real.findByIdAndUpdate('Subscription', undefined, {}))
      .rejects.toThrow(/no id/i);
  });
});

describe('#1629 payment-method writes must address a real row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, update) => {
      // Reproduce #818's guard, so a site still passing `_id` fails here the
      // way it fails in production rather than silently resolving.
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${model}`);
      return { ...update, row_id: id };
    });
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, row_id: 'row_new' }));
    databaseAdapter.findOne.mockResolvedValue(null);
  });

  it('setDefaultPaymentMethod unsets the previous default without throwing', async () => {
    databaseAdapter.findOne.mockImplementation(async (model, filter) => (
      model === 'PaymentMethod' ? methodRow(2) : null
    ));
    // Reachable on a routine action: the customer has two cards and picks the
    // other one. Pre-fix BOTH writes threw.
    databaseAdapter.find.mockResolvedValue([
      methodRow(1, { isDefault: true }),
      methodRow(2),
    ]);

    await expect(
      BillingService.setDefaultPaymentMethod(COMPANY, 'PM-2')
    ).resolves.toBeDefined();

    const ids = databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[1]);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(id).toBeTruthy();
  });

  it('addPaymentMethod demotes an existing default without throwing', async () => {
    // The "unset other defaults" loop at the top of addPaymentMethod.
    databaseAdapter.find.mockResolvedValue([methodRow(1, { isDefault: true })]);

    await expect(
      BillingService.addPaymentMethod(COMPANY, {
        type: 'card', last4: '4242', brand: 'visa', isDefault: true,
      })
    ).resolves.toBeDefined();

    for (const call of databaseAdapter.findByIdAndUpdate.mock.calls) {
      expect(call[1]).toBeTruthy();
    }
  });
});

describe('#1629 subscription writes must address a real row', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findByIdAndUpdate.mockImplementation(async (model, id, update) => {
      if (!id) throw new Error(`findByIdAndUpdate called with no id for model ${model}`);
      return { ...update, row_id: id };
    });
    databaseAdapter.find.mockResolvedValue([]);
    databaseAdapter.create.mockImplementation(async (m, d) => ({ ...d, row_id: 'row_new' }));
  });

  it.each([
    ['upgradePlan', 'PLAN-PRO'],
    ['downgradePlan', 'PLAN-FREE'],
  ])('%s records the change locally without throwing', async (method, targetPlan) => {
    // THE WORST CASE IN THIS ISSUE. Stripe is called before this local write,
    // so a throw here leaves Stripe and OpenCap disagreeing about what the
    // customer is subscribed to — the record does not reflect the money.
    // The current plan must sit BELOW the target for an upgrade and ABOVE it
    // for a downgrade, or the service refuses on price before reaching the
    // write this issue is about. Keyed off the filter's planId so both the
    // current and the target plan resolve correctly in one mock.
    const CURRENT = method === 'upgradePlan' ? 99 : 299;
    const TARGET = method === 'upgradePlan' ? 299 : 0;
    // Issue #1991: the subscription is resolved through an ORDERED `find` now
    // — `companyId` is not unique on `subscriptions`, so the old unordered
    // `findOne` could upgrade, downgrade or CANCEL an arbitrary one of the
    // company's rows. The `beforeEach` above sets `find` to `[]`, so this
    // override is required or the service bails before reaching the write
    // #1629 is about.
    databaseAdapter.find.mockImplementation(async (model) =>
      (model === 'Subscription' ? [subscriptionRow()] : []));
    databaseAdapter.findOne.mockImplementation(async (model, filter) => {
      if (model === 'SubscriptionPlan') {
        return filter?.planId === targetPlan
          ? planRow(targetPlan, { price: TARGET })
          : planRow('PLAN-STARTER', { price: CURRENT });
      }
      return null;
    });

    await expect(BillingService[method](COMPANY, targetPlan)).resolves.toBeDefined();

    expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
    for (const call of databaseAdapter.findByIdAndUpdate.mock.calls) {
      expect(call[1]).toBeTruthy();
    }
  });

  it('updateInvoice addresses the invoice it just read', async () => {
    databaseAdapter.findOne.mockResolvedValue(adapterRow({
      invoiceId: 'INV-1629',
      status: 'sent',
      amount: 99,
    }));

    await expect(
      BillingService.updateInvoice('INV-1629', COMPANY, { status: 'paid' })
    ).resolves.toBeDefined();

    const id = databaseAdapter.findByIdAndUpdate.mock.calls[0][1];
    expect(id).toBeTruthy();
    expect(id).not.toBeUndefined();
  });
});

describe('#1629 the ratchet: no billing write may address a row by _id', () => {
  const fs = require('fs');
  const path = require('path');

  const src = fs.readFileSync(
    path.join(__dirname, '../..', 'services/billingService.js'), 'utf8'
  );
  // Strip comments so the rationale prose (which necessarily names the old
  // pattern) cannot trip this check.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  it('is not vacuous — it reads a real file that still performs these writes', () => {
    expect(code.length).toBeGreaterThan(5000);
    expect(code).toMatch(/findByIdAndUpdate/);
  });

  it('no findByIdAndUpdate call passes a bare x._id', () => {
    // A behavioural test per site would not stop a 12th being added, which is
    // exactly how this file accumulated twelve: the correct pattern was already
    // present at one site and skipped at the rest.
    //
    // The row expression is matched loosely — an identifier, a member access,
    // or an INDEXED expression — because the 12th site found while fixing this
    // was `remaining[0]._id`, which an identifier-only pattern misses. The
    // narrow version of this regex is how a sweep reports "all clear" with a
    // site still live.
    const offenders = [...code.matchAll(
      /findByIdAndUpdate\(\s*'[A-Za-z]+'\s*,\s*[A-Za-z_$][\w$]*(?:\[[^\]]*\]|\.[\w$]+)*\._id\b/g
    )].map((m) => m[0]);
    expect(offenders).toEqual([]);
  });

  it('the ratchet regex actually matches the shape it is meant to catch', () => {
    // Proving the pattern is not inert, since a non-matching regex would make
    // the assertion above pass forever. Both the bare and the indexed forms
    // must be caught.
    const probe = `
      await databaseAdapter.findByIdAndUpdate('PaymentMethod', method._id, {});
      await databaseAdapter.findByIdAndUpdate('PaymentMethod', remaining[0]._id, {});
    `;
    const hits = [...probe.matchAll(
      /findByIdAndUpdate\(\s*'[A-Za-z]+'\s*,\s*[A-Za-z_$][\w$]*(?:\[[^\]]*\]|\.[\w$]+)*\._id\b/g
    )];
    expect(hits).toHaveLength(2);
  });

  it('no findByIdAndDelete call passes a bare x._id either', () => {
    // Same hazard, destructive direction. Checked now rather than after it
    // appears.
    const offenders = [...code.matchAll(/findByIdAndDelete\(\s*'[A-Za-z]+'\s*,\s*([A-Za-z_$][\w$]*)\._id/g)]
      .map((m) => m[0]);
    expect(offenders).toEqual([]);
  });
});
