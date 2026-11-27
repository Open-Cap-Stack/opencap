/**
 * Issue #1744 — `sendSAFE` must send the signature request by the id the model
 * resolves by.
 *
 * THE BUG. `controllers/safeController.js` created a SignatureRequest and then
 * called `SignatureRequest.send(signatureRequest._id, …)`. `send` resolves by
 * the BUSINESS id — `findOne({ requestId })`, throwing 'Signature request not
 * found' on a miss — and the two ids are minted by different functions into
 * different formats, so they can never coincide:
 *
 *     requestId   generateRequestId()         `sig_${uuidv4()}`
 *     _id         ZeroDBModel._generateId()   bare uuidv4()
 *
 * Importantly this is NOT the "ZeroDB rows have no `_id`" family
 * (#1700/#1650): `ZeroDBModel.create` genuinely returns an `_id`. The `_id` was
 * present and populated — it simply was not the field the callee looks up. A
 * `row_id`-vs-`_id` sweep cannot find this shape.
 *
 * WHY #1560's OWN SUITE COULD NOT SEE IT, which is the reason this file exists
 * rather than extra cases in `safeWriteKeyParity.test.js`. That suite fixed the
 * SAFE-side key on the line BELOW this call and stubs the collaborator as:
 *
 *     jest.mock('../../../models/SignatureRequest', () => ({
 *       create: jest.fn(), send: jest.fn()
 *     }));
 *
 * A bare `jest.fn()` accepts ANY id and resolves happily, so the mismatch is
 * invisible to it by construction — the same harness failure #1650 records for
 * this whole bug family. The suite was right about what it tested; it just
 * could not reach one line up.
 *
 * So PART 1 drives the REAL `models/SignatureRequest` and `models/base/
 * ZeroDBModel` with only the HTTP transport stubbed, which is the only way an
 * id-FORMAT mismatch can be observed at all. PART 2 drives the controller
 * through a double that enforces the real resolution rule, and asserts the
 * ORDERING consequence — the part that was worse than the 400.
 *
 * NON-VACUITY: reverting `:592` to `signatureRequest._id` turns the defect
 * tests red. Controls that pass on both sides are marked as such.
 */

describe('#1744 PART 1 — the real model: _id and requestId cannot coincide', () => {
  let store;
  let SignatureRequest;

  const newRequest = () => SignatureRequest.create({
    documentType: 'safe',
    documentId: 'safe_real_42',
    documentModel: 'SAFE',
    companyId: 'COMP-1744',
    title: 'SAFE Agreement - Acme Ventures',
    signers: [{ name: 'Acme', email: 'acme@x.com', role: 'investor', order: 1 }],
    createdBy: 'u1',
  });

  beforeEach(() => {
    jest.resetModules();
    store = [];

    const zerodbService = require('../../services/zerodbService');
    zerodbService.initialize = jest.fn().mockResolvedValue(true);
    zerodbService.isEnabled = jest.fn().mockReturnValue(true);
    zerodbService.ensureTable = jest.fn().mockResolvedValue(true);
    zerodbService.createTable = jest.fn().mockResolvedValue(true);
    zerodbService.listTables = jest.fn()
      .mockResolvedValue([{ table_name: 'signature_requests' }]);
    zerodbService.insertRow = jest.fn().mockImplementation(async (table, doc) => {
      const row = { row_id: `zr_${store.length}`, row_data: { ...doc } };
      store.push(row);
      return { data: [row] };
    });
    // Filters applied against `row_data`, exactly as a real column filter
    // would be, so a filter naming the wrong field correctly matches nothing.
    zerodbService.queryTable = jest.fn().mockImplementation(async (table, opts = {}) => {
      const filter = opts.filter || {};
      const rows = store.filter((r) => Object.entries(filter).every(
        ([k, v]) => (k === 'row_id' ? r.row_id === v : r.row_data[k] === v)
      ));
      return { rows };
    });
    zerodbService.queryRows = zerodbService.queryTable;

    SignatureRequest = require('../../models/SignatureRequest');
  });

  // CONTROL — passes on both sides. Pins the premise the whole issue rests on.
  // If these two ever became the same string, this fix would be pointless and
  // somebody should be told rather than left to assume.
  it('CONTROL: a created request carries BOTH ids, in different formats', async () => {
    const created = await newRequest();

    expect(created.requestId).toMatch(/^sig_/);
    expect(created._id).toBeTruthy();
    expect(created._id).not.toMatch(/^sig_/);
    expect(created._id).not.toBe(created.requestId);
    // Not the #1700 family: the `_id` really is populated here.
    expect(typeof created._id).toBe('string');
  });

  // DEFECT TEST — the reproduced failure. Red before the fix, via the
  // controller; asserted directly on the model here so the mechanism is
  // recorded independently of the caller.
  it('send(_id) throws "not found"; send(requestId) resolves the row', async () => {
    const created = await newRequest();

    await expect(SignatureRequest.send(created._id, 'u1'))
      .rejects.toThrow('Signature request not found');

    // The business id gets PAST the lookup. Asserted as "did not throw the
    // not-found error" rather than as a successful write, because completing
    // the write needs more transport surface than this harness stubs — and
    // overstating it would make the test about the harness, not the bug.
    await expect(SignatureRequest.send(created.requestId, 'u1'))
      .rejects.not.toThrow('Signature request not found');
  });

  // CONTROL — passes on both sides. A genuinely unknown id must still miss, so
  // the test above is not passing because `findOne` matches anything.
  it('CONTROL: an unknown requestId still throws not found', async () => {
    await newRequest();
    await expect(SignatureRequest.send('sig_does-not-exist', 'u1'))
      .rejects.toThrow('Signature request not found');
  });
});

describe('#1744 PART 2 — sendSAFE sends the request it created', () => {
  let ctrl;
  let SAFE;
  let SignatureRequest;
  let store;

  const ROW_ID = 'row-7f3a-abcd';
  const BUSINESS_ID = 'safe_real_42';

  const res = () => {
    const r = {};
    r.status = jest.fn(() => r);
    r.json = jest.fn(() => r);
    return r;
  };

  beforeEach(() => {
    jest.resetModules();
    store = [];

    jest.doMock('../../models/SAFE', () => ({
      findOne: jest.fn(async (q = {}) => (
        q.safeId === BUSINESS_ID
          ? { row_id: ROW_ID, safeId: BUSINESS_ID, companyId: 'COMP-1744', status: 'draft', investorName: 'Acme', investorEmail: 'acme@x.com' }
          : null
      )),
      findById: jest.fn(async () => null),
      canTransitionTo: jest.fn(() => true),
      transitionTo: jest.fn(async () => ({ safeId: BUSINESS_ID, status: 'sent' })),
      updateOne: jest.fn(),
      addInvestorSignature: jest.fn(),
      addCompanySignature: jest.fn(),
    }));

    // The collaborator double that #1560's suite could not have: `send`
    // enforces the REAL resolution rule — it resolves by `requestId` only, and
    // throws exactly what the model throws on a miss. A bare `jest.fn()` here
    // is what made this bug invisible.
    jest.doMock('../../models/SignatureRequest', () => ({
      create: jest.fn(async (data) => {
        const row = {
          ...data,
          requestId: `sig_created-${store.length}`,
          _id: `uuid-created-${store.length}`,
          row_id: `zr_${store.length}`,
          status: 'draft',
        };
        store.push(row);
        return row;
      }),
      send: jest.fn(async (requestId) => {
        const found = store.find((r) => r.requestId === requestId);
        if (!found) throw new Error('Signature request not found');
        found.status = 'sent';
        found.sentAt = new Date().toISOString();
        return found;
      }),
    }));

    jest.doMock('../../models/SAFEConversion', () => ({}));
    jest.doMock('../../services/safeConversionService', () => ({}));

    SAFE = require('../../models/SAFE');
    SignatureRequest = require('../../models/SignatureRequest');
    ctrl = require('../../controllers/safeController');
  });

  const req = () => ({
    params: { safeId: BUSINESS_ID },
    body: { message: 'please sign' },
    user: { _id: 'u1', userId: 'u1', role: 'founder', companyId: 'COMP-1744' },
    get: jest.fn(),
  });

  // DEFECT TEST — red before the fix: `send` was handed the `_id` and threw.
  it('sends by requestId, never by _id', async () => {
    await ctrl.sendSAFE(req(), res());

    expect(SignatureRequest.send).toHaveBeenCalledTimes(1);
    const sentId = SignatureRequest.send.mock.calls[0][0];
    expect(sentId).toBe('sig_created-0');
    expect(sentId).toMatch(/^sig_/);
    expect(sentId).not.toBe('uuid-created-0');
  });

  // DEFECT TEST — red before the fix: the catch rendered 400 with the message.
  it('answers 200, not a 400 about a request it just created', async () => {
    const r = res();
    await ctrl.sendSAFE(req(), r);

    expect(r.status).not.toHaveBeenCalledWith(400);
    const body = r.json.mock.calls[0][0];
    expect(body.success).toBe(true);
  });

  // DEFECT TEST — the ordering consequence, and the part worse than the 400.
  // `create` succeeded before `send` threw, so the row was written and stranded
  // in 'draft' with no signer emailed. Asserted on stored STATE rather than on
  // call shape, so a future reordering that reintroduces the orphan is caught
  // even if `send` is still called with the right id.
  it('leaves no signature request stranded in draft', async () => {
    await ctrl.sendSAFE(req(), res());

    expect(store).toHaveLength(1);
    expect(store[0].status).toBe('sent');
    expect(store[0].sentAt).toBeTruthy();
    expect(store.filter((r) => r.status === 'draft')).toHaveLength(0);
  });

  // DEFECT TEST — each retry used to append another dead draft, because the
  // throw happened after a successful create. Three attempts, three orphans.
  it('does not accumulate one orphaned draft per attempt', async () => {
    await ctrl.sendSAFE(req(), res());
    await ctrl.sendSAFE(req(), res());
    await ctrl.sendSAFE(req(), res());

    expect(store.filter((r) => r.status === 'draft')).toHaveLength(0);
    expect(store.every((r) => r.status === 'sent')).toBe(true);
  });

  // DEFECT TEST — `SAFE.transitionTo` sits on the line AFTER the failing send,
  // so it never ran: the SAFE stayed in its prior status while the caller was
  // told the send failed.
  it('still transitions the SAFE to sent', async () => {
    await ctrl.sendSAFE(req(), res());

    expect(SAFE.transitionTo).toHaveBeenCalledTimes(1);
    const [key, nextStatus] = SAFE.transitionTo.mock.calls[0];
    expect(nextStatus).toBe('sent');
    // #1560's property, re-asserted here because this handler is where both
    // fixes meet: the write is keyed on the resolved record's business id.
    expect(key).toBe(BUSINESS_ID);
  });

  // CONTROL — passes on both sides. A SAFE that cannot transition must be
  // refused BEFORE anything is created, so the tests above are not passing by
  // the handler having stopped guarding.
  it('CONTROL: a non-transitionable SAFE is refused with no request created', async () => {
    SAFE.canTransitionTo.mockReturnValue(false);
    const r = res();

    await ctrl.sendSAFE(req(), r);

    expect(r.status).toHaveBeenCalledWith(400);
    expect(SignatureRequest.create).not.toHaveBeenCalled();
    expect(store).toHaveLength(0);
  });

  // CONTROL — passes on both sides. An absent SAFE still 404s.
  it('CONTROL: an unknown SAFE 404s and creates nothing', async () => {
    const r = res();
    const bad = req();
    bad.params.safeId = 'safe_nope';

    await ctrl.sendSAFE(bad, r);

    expect(r.status).toHaveBeenCalledWith(404);
    expect(SignatureRequest.create).not.toHaveBeenCalled();
  });

  // RATCHET — this exact line has now been the subject of two separate
  // id-mismatch fixes (#1560 on the line below, #1744 on this one), so a
  // grep-level guard is cheaper than a third rediscovery.
  it('RATCHET: no SignatureRequest call in safeController is keyed on _id', () => {
    const fs = require('fs');
    const path = require('path');
    const source = fs.readFileSync(
      path.join(__dirname, '../../controllers/safeController.js'),
      'utf8'
    );
    // Strip comments: the docblock legitimately discusses `._id`, and a
    // ratchet that forbids explaining the bug it guards gets deleted by the
    // next person who needs to explain it.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');

    expect(code).not.toMatch(/SignatureRequest\.\w+\(\s*\w+\._id/);
  });
});
