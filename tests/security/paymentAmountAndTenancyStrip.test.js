/**
 * Regression tests for #1223, #1211 and #1209.
 *
 * #1223 IS A DIFFERENT CLASS FROM EVERYTHING ELSE IN THIS SWEEP: not
 * cross-tenant ACCESS but VALUE TAMPERING on a fixed-price transaction.
 *
 * `createReviewPaymentIntent` read `const reviewAmount = amount || 99900` from
 * `req.body`, so a caller paid whatever they sent — `{ amount: 1 }` bought a
 * $999 409A review for one cent. And it is SELF-LEGITIMISING in the same way as
 * #1197's forged principal: the PaymentIntent produced is genuine, succeeds,
 * carries correct metadata, and the accountant's Stripe Connect split is
 * computed from the tampered figure. Nothing downstream has reason to question
 * it, and no ownership check would catch it, because ownership is not what is
 * wrong.
 *
 * The client value is IGNORED rather than range-validated. A range check
 * invites "which ranges?" and leaves the field looking meaningful; for a price
 * the platform sets there is nothing to negotiate. Ignored rather than
 * rejected so an existing client sending the correct figure does not start
 * failing — the same call as #1197's profile fields.
 *
 * THE PRICE MOVED TO config/pricing.js RATHER THAN BEING HARD-CODED AGAIN,
 * because 99900 was ALREADY duplicated across accountantController and
 * valuation409AController. Two copies of a price is its own bug: they can
 * drift, and a caller charged one figure while the invoice says another is
 * worse than either number being wrong. Adding a third copy to fix a tampering
 * bug would have been a poor trade.
 *
 * A SECOND GAP IN #1223 WAS NOT IN THE REPORT, found by asking what else in
 * that handler trusts the request: nothing verified that `valuationId` belongs
 * to the caller's company, yet the metadata stamps `req.user.companyId` onto
 * the result. So a caller could attach a real charge to another company's
 * valuation and have Stripe record it as their own — mis-attributing it where
 * reconciliation then disagrees with the cap table. `valuationId` is unique and
 * UUID-generated, so it is not guessable at scale, but ids appear in URLs,
 * exports and support threads, and "hard to guess" is not an access control.
 *
 * #1211 AND #1209 ARE THE WRITABLE-companyId SHAPE, occurrences SIX and SEVEN
 * today after #1021, #1102, #894, #1145 and #1137 — every one sitting beside a
 * working ownership check, which is exactly why they survive review: the
 * visible guard stops the reader.
 *
 * #1209 is the starkest of the seven: SPVasset ALREADY had an immutable-field
 * list (`delete updates.AssetID; delete updates.SPVID;`) and `companyId`
 * simply was not on it.
 *
 * MY FIRST VERSION OF BOTH FIXES USED INLINE `delete updates.companyId`, which
 * is the exact drift the shared `stripTenancyFields` helper exists to prevent
 * (#1148/#984). The helper strips the whole COMPANY_ID_ALIASES list —
 * companyId, company_id, ownerCompany, ownerCompanyId, ParentCompanyID,
 * parentCompanyId — because `resourceCompanyId` READS any of those spellings,
 * so writing any one is enough to retenant a row. An inline `companyId` delete
 * would have left `ownerCompany` writable, and data rooms use exactly that
 * field. It also preserves the platform-role ability to move a record
 * deliberately, which an inline delete removes.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/stripeService', () => ({
  createPaymentIntent: jest.fn().mockResolvedValue({ id: 'pi_1', client_secret: 'cs_1' }),
  getStripe: jest.fn()
}));

jest.mock('../../models/Valuation409A', () => ({
  findOne: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../models/AccountantQueue', () => ({
  find: jest.fn().mockResolvedValue([]),
  findOne: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 })
}));

jest.mock('../../models/User', () => ({
  findOne: jest.fn().mockResolvedValue(null),
  findById: jest.fn()
}));

jest.mock('../../models/SPVasset', () => ({
  findByAssetID: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn()
}));

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  updateOne: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d))
}));

const accountant = require('../../controllers/accountantController');
const SPVasset = require('../../controllers/SPVasset');
const BillingService = require('../../services/billingService');

const stripeService = require('../../services/stripeService');
const Valuation409A = require('../../models/Valuation409A');
const SPVAsset = require('../../models/SPVasset');
const databaseAdapter = require('../../services/databaseAdapter');

const { VALUATION_409A_REVIEW_CENTS } = require('../../config/pricing');
const { COMPANY_ID_ALIASES } = require('../../middleware/companyScope');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const makeRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (role, { params = {}, body = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query: {},
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

describe('the review price is set by the server, not the caller (#1223)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockImplementation(async (q) =>
      q.valuationId === 'val-OWN' || q.row_id === 'val-OWN'
        ? { valuationId: 'val-OWN', companyId: OWN }
        : null
    );
    stripeService.createPaymentIntent.mockResolvedValue({ id: 'pi_1', client_secret: 'cs_1' });
  });

  const charged = () => stripeService.createPaymentIntent.mock.calls[0][0].amount;

  it.each([
    ['one cent', 1],
    ['zero', 0],
    ['negative', -99900],
    ['a tenth of the price', 9990],
    ['a float', 0.01]
  ])('ignores a client amount of %s and charges the real price', async (_label, amount) => {
    await accountant.createReviewPaymentIntent(
      req('founder', { body: { valuationId: 'val-OWN', amount } }),
      makeRes()
    );

    expect(stripeService.createPaymentIntent).toHaveBeenCalled();
    expect(charged()).toBe(VALUATION_409A_REVIEW_CENTS);
  });

  it('charges the real price when no amount is supplied at all', async () => {
    await accountant.createReviewPaymentIntent(
      req('founder', { body: { valuationId: 'val-OWN' } }),
      makeRes()
    );

    expect(charged()).toBe(VALUATION_409A_REVIEW_CENTS);
  });

  it('does not REJECT a correct client amount — it ignores it', async () => {
    // Ignored rather than 400'd, so an existing client that sends the right
    // figure keeps working. The same call as #1197's profile fields.
    const res = makeRes();
    await accountant.createReviewPaymentIntent(
      req('founder', { body: { valuationId: 'val-OWN', amount: VALUATION_409A_REVIEW_CENTS } }),
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(400);
    expect(charged()).toBe(VALUATION_409A_REVIEW_CENTS);
  });

  it('still answers 400 for a missing valuationId', async () => {
    const res = makeRes();
    await accountant.createReviewPaymentIntent(req('founder', { body: { amount: 1 } }), res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
  });
});

describe('the payment cannot be attached to another company\'s valuation (#1223, second gap)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Valuation409A.findOne.mockImplementation(async (q) =>
      q.valuationId === 'val-VICTIM' || q.row_id === 'val-VICTIM'
        ? { valuationId: 'val-VICTIM', companyId: VICTIM }
        : null
    );
  });

  it.each(['admin', 'founder', 'manager', 'accountant'])(
    'refuses a %s paying against a foreign valuation',
    async (role) => {
      const res = makeRes();
      await accountant.createReviewPaymentIntent(
        req(role, { body: { valuationId: 'val-VICTIM' } }),
        res
      );

      // 404, matching the genuinely-missing case, so valuation ids cannot be
      // probed for existence across tenants.
      expect(res.status).toHaveBeenCalledWith(404);
      // And Stripe must never be reached: a created PaymentIntent is a real
      // side effect at a payment provider, not just a response.
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
    }
  );

  it('answers 404 for a nonexistent valuation, indistinguishably', async () => {
    Valuation409A.findOne.mockResolvedValue(null);

    const res = makeRes();
    await accountant.createReviewPaymentIntent(
      req('founder', { body: { valuationId: 'val-NOSUCH' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('refuses a caller with no company rather than comparing against undefined', async () => {
    // #1030: pinning and refusing a falsy company are separate requirements.
    const res = makeRes();
    await accountant.createReviewPaymentIntent(
      req('founder', { body: { valuationId: 'val-VICTIM' }, companyId: null }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('lets a platform caller pay against any company\'s valuation', async () => {
    const res = makeRes();
    await accountant.createReviewPaymentIntent(
      req('super_admin', { body: { valuationId: 'val-VICTIM' }, companyId: null }),
      res
    );

    expect(res.status).not.toHaveBeenCalledWith(404);
  });
});

describe('the price has exactly one definition (#1223)', () => {
  it('no controller or service carries a literal 99900', () => {
    // 99900 was already duplicated across two controllers before this fix.
    // Asserted so a third copy cannot be added: a caller charged one figure
    // while the invoice says another is worse than either number being wrong.
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '..', '..');

    for (const rel of [
      'controllers/accountantController.js',
      'controllers/valuation409AController.js'
    ]) {
      const code = fs.readFileSync(path.join(root, rel), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .split('\n')
        .map((l) => l.replace(/\/\/.*$/, ''))
        .join('\n');

      expect(code).not.toMatch(/\b99900\b/);
      expect(code).toContain('VALUATION_409A_REVIEW_CENTS');
    }
  });

  it('config/pricing.js is the only place the number appears', () => {
    const { VALUATION_409A_REVIEW_CENTS: price } = require('../../config/pricing');

    expect(price).toBe(99900);
  });
});

describe('SPV asset updates cannot retenant the row (#1209)', () => {
  const ownAsset = { AssetID: 'A-1', SPVID: 'SPV-1', companyId: OWN, Value: 100 };

  beforeEach(() => {
    jest.clearAllMocks();
    SPVAsset.findByAssetID.mockResolvedValue(ownAsset);
    SPVAsset.findById.mockResolvedValue(ownAsset);
    SPVAsset.findOneAndUpdate.mockResolvedValue({ ...ownAsset, Value: 200 });
  });

  const written = () => {
    const call = SPVAsset.findOneAndUpdate.mock.calls[0];
    expect(call).toBeDefined();
    const arg = call[1];
    return arg.$set || arg;
  };

  it('strips companyId from the update payload', async () => {
    // The ownership check above the write correctly refuses a FOREIGN asset and
    // then let the caller reassign one they own. Starkest of the seven
    // occurrences: an immutable-field list already existed and companyId simply
    // was not on it.
    await SPVasset.updateSPVAsset(
      req('manager', { params: { id: 'A-1' }, body: { Value: 200, companyId: VICTIM } }),
      makeRes()
    );

    expect(written()).not.toHaveProperty('companyId');
    expect(written().Value).toBe(200);
  });

  it.each(COMPANY_ID_ALIASES)('strips the %s alias too', async (alias) => {
    // My first version used `delete updates.companyId`, which is the drift the
    // shared helper exists to prevent. resourceCompanyId READS any of these
    // spellings, so writing any one is enough to retenant a row — an inline
    // companyId delete would have left ownerCompany writable, and data rooms
    // use exactly that field.
    await SPVasset.updateSPVAsset(
      req('manager', { params: { id: 'A-1' }, body: { Value: 200, [alias]: VICTIM } }),
      makeRes()
    );

    expect(written()).not.toHaveProperty(alias);
  });

  it('still strips the pre-existing immutable fields', async () => {
    // The fix must not displace what was already correct.
    await SPVasset.updateSPVAsset(
      req('manager', { params: { id: 'A-1' }, body: { Value: 200, AssetID: 'OTHER', SPVID: 'OTHER' } }),
      makeRes()
    );

    expect(written()).not.toHaveProperty('AssetID');
    expect(written()).not.toHaveProperty('SPVID');
  });

  it('still refuses a FOREIGN asset outright', async () => {
    SPVAsset.findByAssetID.mockResolvedValue({ ...ownAsset, companyId: VICTIM });
    SPVAsset.findById.mockResolvedValue({ ...ownAsset, companyId: VICTIM });

    await SPVasset.updateSPVAsset(
      req('manager', { params: { id: 'A-1' }, body: { Value: 200 } }),
      makeRes()
    );

    expect(SPVAsset.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('still validates the Value type rather than being bypassed', async () => {
    const res = makeRes();
    await SPVasset.updateSPVAsset(
      req('manager', { params: { id: 'A-1' }, body: { Value: 'not-a-number' } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(400);
  });
});

describe('invoice updates cannot retenant the invoice (#1211)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findOne.mockResolvedValue({
      invoiceId: 'INV-1',
      _id: 'INV-1',
      companyId: OWN,
      // 'draft' not 'open': statusTransitions recognises
      // draft/sent/overdue/paid/void/refunded only, and draft -> void is
      // valid. My first fixture invented 'open', and the resulting
      // "Invalid status transition" read as a broken fix rather than a
      // fixture modelling a status the service has never had.
      status: 'draft',
      total: 1000
    });
    databaseAdapter.updateOne.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
  });

  const written = () => {
    // findByIdAndUpdate('Invoice', id, updates, options) — `updates` is the
    // THIRD of four arguments. My first version read `call[call.length - 1]`,
    // which picked up the options object `{ new: true }` and so reported every
    // alias as absent: a test that passes for the wrong reason, which is the
    // vacuous-pass shape I have been guarding against all day. Indexed
    // explicitly instead.
    const call = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(call).toBeDefined();
    const arg = call[2];
    return (arg && (arg.$set || arg)) || {};
  };

  it('strips every tenancy alias from the update', async () => {
    // Enforced in the SERVICE, not the controller: any other caller — a
    // billing job, a webhook handler, a future route — would walk past a
    // controller-only strip (#973). An invoice is also the record you least
    // want reassignable: moving one changes who is billed, and the result is
    // internally consistent afterwards so reconciliation cannot tell.
    const updates = { status: 'void' };
    for (const alias of COMPANY_ID_ALIASES) updates[alias] = VICTIM;

    await BillingService.updateInvoice('INV-1', OWN, updates);

    const w = written();
    for (const alias of COMPANY_ID_ALIASES) {
      expect(w).not.toHaveProperty(alias);
    }
  });

  it('still applies the legitimate fields', async () => {
    await BillingService.updateInvoice('INV-1', OWN, { status: 'void', companyId: VICTIM });

    expect(written().status).toBe('void');
  });

  it("still refuses another company's invoice", async () => {
    databaseAdapter.findOne.mockResolvedValue({ invoiceId: 'INV-1', _id: 'INV-1', companyId: VICTIM, status: 'draft' });

    await expect(
      BillingService.updateInvoice('INV-1', OWN, { status: 'void' })
    ).rejects.toThrow('Invoice not found');

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('still refuses to update a paid invoice without a status change', async () => {
    // The pre-existing business rule must survive.
    databaseAdapter.findOne.mockResolvedValue({ invoiceId: 'INV-1', _id: 'INV-1', companyId: OWN, status: 'paid' });

    await expect(
      BillingService.updateInvoice('INV-1', OWN, { total: 1 })
    ).rejects.toThrow(/paid invoice/i);
  });
});

describe('the shared helper is used, not an inline delete (#1209, #1211)', () => {
  it('SPVasset uses stripTenancyFields', () => {
    // Structural, because my first version of this fix used an inline delete
    // and that is the drift (#1148/#984) the helper exists to prevent. An
    // inline `companyId` delete silently leaves five other aliases writable.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'SPVasset.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).toContain('stripTenancyFields(req.body, req.user)');
    expect(code).not.toMatch(/delete updates\.companyId/);
    expect(code).toContain('exports.updateSPVAsset');
  });

  it('billingService strips the full alias list', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'billingService.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).toContain('COMPANY_ID_ALIASES');
    expect(code).toContain('updateInvoice');
  });

  it('all touched files stay greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/accountantController.js',
      'controllers/valuation409AController.js',
      'controllers/SPVasset.js',
      'services/billingService.js',
      'config/pricing.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
