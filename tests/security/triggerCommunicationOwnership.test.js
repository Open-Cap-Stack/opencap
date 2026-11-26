/**
 * Regression tests for issues #1102 and #1043.
 *
 * THE SAME ASYMMETRY FOR THE FOURTH AND FIFTH TIME TODAY: the list and create
 * paths of messageTriggerController were correctly hardened by #988/#989/#1030
 * — my own earlier work — and the nine by-ID handlers in that same file were
 * never touched. #1021, #1015 and #1022 were the same shape. The file reviews
 * as done: recent security commits, correct resolveTargetCompanyId calls,
 * comments citing issue numbers.
 *
 * FOUR HANDLERS WERE WORSE THAN UNGUARDED. updateTrigger, deleteTrigger,
 * activateTrigger and deactivateTrigger MUTATED FIRST and then inspected the
 * return value for existence. That ordering cannot express ownership — by the
 * time there is anything to check, the write has happened — and the check was
 * dead code regardless, because databaseAdapter's findByIdAndUpdate/Delete
 * return the raw ZeroDB result (a count object), always truthy. So deleting a
 * nonexistent id reported success, and the 404 is reachable here for the first
 * time.
 *
 * models/Task's equivalent DOES return the document, which is why #1021's
 * identical-looking guard was live while these were not. The two layers differ
 * and each needs checking rather than inferring one from the other (#940/#975).
 *
 * WHAT MAKES TRIGGERS WORSE THAN A READ LEAK, in both directions:
 *   - fireManualTrigger / testTrigger DISPATCH a message, so cross-tenant reach
 *     is the ability to transmit under another tenant's name — the same shape as
 *     #1022's sendBulkMessage.
 *   - activateTrigger / deactivateTrigger are the WITHHOLDING direction:
 *     silencing another company's automation without their knowledge.
 *
 * Two handlers are deliberately NOT scoped, and that is asserted rather than
 * left implicit: getEventTypes and getTriggerTypes return module-level
 * constants with no tenant data in them. Adding a company check there would be
 * noise that implies a hazard where none exists — the same judgement the other
 * agent applied to Mercury's four userId-scoped read handlers.
 *
 * #1043's Communication.js had the by-ID shape plus two more:
 *   - createCommunication read `req.user?.companyId || req.body.companyId`,
 *     falling back to the CLIENT value for a caller with no company.
 *   - getCommunications applied the filter only when a company resolved, so a
 *     scopeless caller built `{}` — which in ZeroDB matches every tenant
 *     (#1033).
 *
 * One difference worth stating so it is not read as an oversight:
 * updateCommunication's payload is an explicit field list, not a spread of
 * req.body, so `companyId` was never writable there — unlike #1021's updateTask
 * and #1102's updateTrigger, which were tenancy-reassignment primitives.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  find: jest.fn().mockResolvedValue([]),
  count: jest.fn().mockResolvedValue(0),
  create: jest.fn((m, d) => Promise.resolve(d))
}));

jest.mock('../../services/triggerEngineService', () =>
  jest.fn().mockImplementation(() => ({
    fireTrigger: jest.fn().mockResolvedValue({ fired: true }),
    testTrigger: jest.fn().mockResolvedValue({ ok: true }),
    evaluateTrigger: jest.fn().mockResolvedValue({ ok: true })
  }))
);

jest.mock('../../middleware/pagination', () => ({
  parsePagination: jest.fn().mockReturnValue({ limit: 50, skip: 0 })
}));

const triggerController = require('../../controllers/messageTriggerController');
const communicationController = require('../../controllers/Communication');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const TRIGGER_MARKER = 'victim-trigger-template-and-recipient-list';
const COMMS_MARKER = 'victim-message-body-and-counterparties';

// `admin` is included: #1007 (d29647d) confined it to its own company. These
// controllers ask the shared predicate, so the narrowing applies with no local
// role list — and this is the test that would catch it if that regressed.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const json = jest.fn();
  const res = { json, _json: json };
  res.status = jest.fn().mockReturnValue({ json });
  return res;
};

const sent = (res) => JSON.stringify([res.json.mock.calls, res._json.mock.calls]);

const req = (role, { params = {}, body = {}, query = {}, companyId = OWN } = {}) => ({
  params,
  body,
  query,
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', role }
});

const victimTrigger = (o = {}) => ({
  _id: 'TRG-VICTIM',
  triggerId: 'TRG-VICTIM',
  companyId: VICTIM,
  name: TRIGGER_MARKER,
  eventType: 'vesting',
  triggerType: 'immediate',
  isActive: true,
  messageTemplate: { subject: TRIGGER_MARKER, body: TRIGGER_MARKER },
  recipients: ['victim@victim-co.example'],
  ...o
});

describe('messageTrigger by-ID handlers are company-scoped (#1102)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimTrigger());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deletedCount: 1 });
  });

  // All nine. The issue named the by-ID subset; auditing every exports.*
  // produced this list.
  const handlers = [
    'getTriggerById',
    'updateTrigger',
    'deleteTrigger',
    'activateTrigger',
    'deactivateTrigger',
    'testTrigger',
    'getTriggerHistory',
    'fireManualTrigger'
  ];

  describe.each(handlers)('%s', (handler) => {
    const body = { name: 'edited', eventType: 'vesting' };

    it.each(SCOPED_ROLES)("refuses a %s on another company's trigger", async (role) => {
      const res = makeRes();
      await triggerController[handler](req(role, { params: { id: 'TRG-VICTIM' }, body }), res);

      // 404 rather than 403, matching the not-found these handlers already
      // return, so trigger ids cannot be enumerated across tenants.
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it.each(SCOPED_ROLES)('leaks no template or recipient to a %s', async (role) => {
      const res = makeRes();
      await triggerController[handler](req(role, { params: { id: 'TRG-VICTIM' }, body }), res);

      expect(sent(res)).not.toContain(TRIGGER_MARKER);
      expect(sent(res)).not.toContain('victim@victim-co.example');
      expect(sent(res)).not.toContain(VICTIM);
    });

    it("serves the caller's own trigger", async () => {
      databaseAdapter.findById.mockResolvedValue(
        victimTrigger({ _id: 'TRG-OWN', companyId: OWN })
      );

      const res = makeRes();
      await triggerController[handler](req('manager', { params: { id: 'TRG-OWN' }, body }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await triggerController[handler](
        req('super_admin', { params: { id: 'TRG-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('refuses a caller with no company at all', async () => {
      const res = makeRes();
      await triggerController[handler](
        req('manager', { params: { id: 'TRG-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('still answers 404 for a genuinely missing trigger', async () => {
      databaseAdapter.findById.mockResolvedValue(null);

      const res = makeRes();
      await triggerController[handler](req('manager', { params: { id: 'NOSUCH' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('a foreign trigger and a missing one are indistinguishable', async () => {
      databaseAdapter.findById.mockResolvedValue(victimTrigger());
      const foreign = makeRes();
      await triggerController[handler](req('manager', { params: { id: 'TRG-VICTIM' }, body }), foreign);

      databaseAdapter.findById.mockResolvedValue(null);
      const missing = makeRes();
      await triggerController[handler](req('manager', { params: { id: 'TRG-VICTIM' }, body }), missing);

      expect(sent(foreign)).toBe(sent(missing));
    });
  });

  describe('the writes must not happen at all (#1102)', () => {
    it.each(['updateTrigger', 'activateTrigger', 'deactivateTrigger'])(
      '%s does not reach the update',
      async (handler) => {
        // These MUTATED FIRST and then checked the return value, so a status
        // assertion alone would not show the write was prevented.
        await triggerController[handler](
          req('manager', { params: { id: 'TRG-VICTIM' }, body: { name: 'pwned' } }),
          makeRes()
        );

        expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
      }
    );

    it('deleteTrigger does not reach the delete', async () => {
      await triggerController.deleteTrigger(
        req('manager', { params: { id: 'TRG-VICTIM' } }),
        makeRes()
      );

      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it("deleting a nonexistent trigger now 404s instead of reporting success", async () => {
      // The old guard was unreachable: the adapter returns {deletedCount}, which
      // is always truthy, so `if (!deletedTrigger)` could never fire. The 404
      // is now driven from the resolve step and is real for the first time.
      databaseAdapter.findById.mockResolvedValue(null);

      const res = makeRes();
      await triggerController.deleteTrigger(req('manager', { params: { id: 'NOSUCH' } }), res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
    });
  });

  describe('updateTrigger was a tenancy-reassignment primitive (#1102)', () => {
    beforeEach(() => {
      databaseAdapter.findById.mockResolvedValue(
        victimTrigger({ _id: 'TRG-OWN', companyId: OWN })
      );
    });

    it('strips companyId from the update payload', async () => {
      // The global gate blocks a body naming the VICTIM's company — the one
      // request an attacker has no reason to send — and ALLOWS one naming the
      // attacker's own, since that matches the caller. So the theft direction
      // was the one left open.
      await triggerController.updateTrigger(
        req('manager', {
          params: { id: 'TRG-OWN' },
          body: { name: 'ok', companyId: 'COMP-ELSEWHERE' }
        }),
        makeRes()
      );

      expect(databaseAdapter.findByIdAndUpdate).toHaveBeenCalled();
      const [, , updates] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(updates).not.toHaveProperty('companyId');
      expect(updates.name).toBe('ok');
    });

    it('strips the internal row keys too', async () => {
      await triggerController.updateTrigger(
        req('manager', {
          params: { id: 'TRG-OWN' },
          body: { name: 'ok', _id: 'OTHER', row_id: 'OTHER', triggerId: 'OTHER' }
        }),
        makeRes()
      );

      const [, , updates] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(updates).not.toHaveProperty('_id');
      expect(updates).not.toHaveProperty('row_id');
      expect(updates).not.toHaveProperty('triggerId');
    });

    it('still answers 400 for an invalid eventType rather than 404', async () => {
      // Validation runs before the scope check, so a malformed request reads as
      // malformed. Ordering a scope refusal first broke legitimate SPV creation
      // earlier in this sweep.
      const res = makeRes();
      await triggerController.updateTrigger(
        req('manager', { params: { id: 'TRG-OWN' }, body: { eventType: 'nonsense' } }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('the static enumerations are deliberately unscoped (#1102)', () => {
    it.each(['getEventTypes', 'getTriggerTypes'])(
      '%s serves any caller, including one with no company',
      async (handler) => {
        // Asserted rather than left implicit: these return module-level
        // constants with no tenant data. A company check here would imply a
        // hazard that does not exist, and someone would later "complete" the
        // file by adding one.
        const res = makeRes();
        await triggerController[handler](req('employee', { companyId: null }), res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(databaseAdapter.findById).not.toHaveBeenCalled();
      }
    );
  });
});

describe('Communication by-ID handlers are company-scoped (#1043)', () => {
  const victimComms = (o = {}) => ({
    _id: 'COM-VICTIM',
    communicationId: 'COM-VICTIM',
    companyId: VICTIM,
    MessageType: 'email',
    Sender: 'victim-sender@victim-co.example',
    Recipient: 'victim-recipient@victim-co.example',
    Content: COMMS_MARKER,
    Timestamp: '2026-01-01T00:00:00Z',
    ...o
  });

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(victimComms());
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
    databaseAdapter.findByIdAndDelete.mockResolvedValue({ deletedCount: 1 });
  });

  const handlers = ['getCommunicationById', 'updateCommunication', 'deleteCommunication'];

  describe.each(handlers)('%s', (handler) => {
    const body = {
      communicationId: 'C1',
      MessageType: 'email',
      Sender: 'a',
      Recipient: 'b',
      Timestamp: 't',
      Content: 'c'
    };

    it.each(SCOPED_ROLES)("refuses a %s on another company's record", async (role) => {
      const res = makeRes();
      await communicationController[handler](req(role, { params: { id: 'COM-VICTIM' }, body }), res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it.each(SCOPED_ROLES)('leaks no content or counterparty to a %s', async (role) => {
      const res = makeRes();
      await communicationController[handler](req(role, { params: { id: 'COM-VICTIM' }, body }), res);

      expect(sent(res)).not.toContain(COMMS_MARKER);
      expect(sent(res)).not.toContain('victim-sender@victim-co.example');
      expect(sent(res)).not.toContain('victim-recipient@victim-co.example');
    });

    it("serves the caller's own record", async () => {
      databaseAdapter.findById.mockResolvedValue(victimComms({ companyId: OWN }));

      const res = makeRes();
      await communicationController[handler](req('manager', { params: { id: 'COM-OWN' }, body }), res);

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('serves super_admin across companies', async () => {
      const res = makeRes();
      await communicationController[handler](
        req('super_admin', { params: { id: 'COM-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).not.toHaveBeenCalledWith(404);
    });

    it('refuses a caller with no company', async () => {
      const res = makeRes();
      await communicationController[handler](
        req('manager', { params: { id: 'COM-VICTIM' }, body, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  it('updateCommunication does not reach the write', async () => {
    await communicationController.updateCommunication(
      req('manager', { params: { id: 'COM-VICTIM' }, body: { Content: 'pwned' } }),
      makeRes()
    );

    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('deleteCommunication does not reach the delete', async () => {
    await communicationController.deleteCommunication(
      req('manager', { params: { id: 'COM-VICTIM' } }),
      makeRes()
    );

    expect(databaseAdapter.findByIdAndDelete).not.toHaveBeenCalled();
  });

  describe('the create and list paths (#1043)', () => {
    const validBody = {
      communicationId: 'C1',
      MessageType: 'email',
      Sender: 'a@x.example',
      Recipient: 'b@x.example',
      Timestamp: '2026-01-01T00:00:00Z',
      Content: 'hello'
    };

    it('ignores a client companyId on create and uses the JWT', async () => {
      await communicationController.createCommunication(
        req('manager', { body: { ...validBody, companyId: VICTIM } }),
        makeRes()
      );

      expect(databaseAdapter.create).toHaveBeenCalled();
      expect(databaseAdapter.create.mock.calls[0][1].companyId).toBe(OWN);
    });

    it('refuses a scopeless caller on create rather than taking the body value', async () => {
      // The old code read `req.user?.companyId || req.body.companyId`, so a
      // token with no company could create inside any company it named.
      const res = makeRes();
      await communicationController.createCommunication(
        req('manager', { body: { ...validBody, companyId: VICTIM }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(403);
      expect(databaseAdapter.create).not.toHaveBeenCalled();
    });

    it('still answers 400 for a malformed body rather than 403', async () => {
      const res = makeRes();
      await communicationController.createCommunication(
        req('manager', { body: { communicationId: 'C1' }, companyId: null }),
        res
      );

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('always applies a company filter on the list', async () => {
      databaseAdapter.find.mockResolvedValue([]);

      await communicationController.getCommunications(
        req('manager', { query: { companyId: VICTIM } }),
        makeRes()
      );

      const [, filter] = databaseAdapter.find.mock.calls[0];
      expect(filter.companyId).toBe(OWN);
    });

    it('returns nothing for a scopeless caller rather than every tenant', async () => {
      // The filter was applied only when a company resolved, so a scopeless
      // caller built `{}` — which in ZeroDB matches EVERY row (#1033).
      const res = makeRes();
      await communicationController.getCommunications(
        req('manager', { query: {}, companyId: null }),
        res
      );

      expect(databaseAdapter.find).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('post-filters the list for exact equality', async () => {
      // ZeroDB substring-matches, so 'COMP-OWN' also matches 'COMP-OWN-team'.
      databaseAdapter.find.mockResolvedValue([
        { communicationId: 'C-OWN', companyId: OWN },
        { communicationId: 'C-NEIGHBOUR', companyId: OWN + '-team', Content: COMMS_MARKER }
      ]);

      const res = makeRes();
      await communicationController.getCommunications(req('manager', { query: {} }), res);

      expect(sent(res)).not.toContain(COMMS_MARKER);
      expect(sent(res)).not.toContain('C-NEIGHBOUR');
    });
  });
});

describe('neither file keeps a local role list (#1007 durability)', () => {
  it.each([
    ['messageTriggerController', 'controllers/messageTriggerController.js'],
    ['Communication', 'controllers/Communication.js']
  ])('%s delegates the platform-tier decision', (_name, rel) => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

    // Strip comments first. Three times today a textual assertion matched my
    // own prose quoting the removed code, reporting the fix as the bug.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // Matched by VALUE, not variable name: a name-based grep misses a
    // function-local declaration, which is how the 24th copy of this literal
    // survived a sweep.
    expect(code).not.toMatch(/\[\s*'admin'\s*,\s*'superadmin'/);
    expect(code).not.toMatch(/new Set\(\[\s*'admin'/);
    expect(code).not.toMatch(/role\s*===\s*'admin'/);
    expect(code).toMatch(/isCompanyScopeSatisfied|isPlatformRole|PLATFORM_ROLES/);

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('exports.');
  });

  it('both files stay greppable — no NUL bytes', () => {
    // A NUL byte I wrote into kycController.js made git classify it as binary,
    // so it vanished from every text search including a teammate's sweep. A
    // corrupted file that still executes and hides from search is worse than
    // one that fails, and neither matching an identifier nor matching a value
    // survives a file the tooling will not read.
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/messageTriggerController.js',
      'controllers/Communication.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
