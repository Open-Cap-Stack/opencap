/**
 * Regression tests for #1140 and #1145.
 *
 * #1140 IS A GAP IN MY OWN #1102 FIX, and its shape is the inverse of every
 * other finding in this sweep.
 *
 * #1102 added `resolveOwnedTrigger` to all eight by-ID handlers, which correctly
 * closed "read/fire/update/delete a trigger you don't own". But
 * `fireManualTrigger` also takes `recipientIds` from the body and passed them
 * straight into an unscoped `User` lookup. So a caller could fire a trigger
 * they LEGITIMATELY OWN and have its content dispatched to arbitrary users at
 * other companies by naming their ids.
 *
 *   Not "read a record you don't own" — "use a record you DO own as a delivery
 *   mechanism aimed at people you don't."
 *
 * Guarding the SUBJECT of an action is not the same as guarding its OBJECT.
 * #1102's own text named this second vector explicitly; I fixed the one I had
 * reproduced and did not carry the other forward. The lesson I'm taking: an
 * issue that names two vectors needs both closed, or the remainder re-filed —
 * not left implicit in a closing comment.
 *
 * Recipients are confined to the TRIGGER's company rather than the caller's.
 * Those coincide for a non-platform caller after resolveOwnedTrigger, but a
 * platform caller legitimately firing another company's trigger must reach that
 * company's users, not their own — so the distinction is load-bearing and is
 * asserted below.
 *
 * #1145 — THE WRITABLE-companyId SHAPE, FOR THE FOURTH TIME TODAY.
 * `updateStakeholderById` has a CORRECT `assertCompanyOwnership` check and then
 * passed `req.body` through raw, so a caller could take a stakeholder they own
 * and reassign it to another company. The guard answers "may you edit this
 * record", never "may you change which tenant it belongs to".
 *
 * That is exactly why it survives review: the visible guard stops the reader.
 * Same shape as #1021's updateTask, #1102's updateTrigger and #894's
 * updateEquityPlan — four occurrences, every one sitting beside a working
 * ownership check.
 *
 * BOTH update paths needed stripping. The `stakeholderId` fallback is not a
 * duplicate — it runs when `findByIdAndUpdate` misses — so fixing only the
 * first would leave the hole reachable by the same request. Same two-path trap
 * as #1086's investorId/stakeholderId lookups.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn().mockResolvedValue([]),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  findByIdAndDelete: jest.fn().mockResolvedValue({ deletedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  count: jest.fn().mockResolvedValue(0)
}));

// Named with the `mock` prefix because jest HOISTS jest.mock() above these
// declarations, and its factory may only close over variables whose names start
// with "mock" (case-insensitive) — otherwise the suite fails to load entirely
// rather than failing a test, which is a different and more confusing signal.
const mockDispatchMessage = jest.fn().mockResolvedValue({});
const mockLogTriggerExecution = jest.fn().mockResolvedValue({});
const mockResolveRecipients = jest.fn().mockResolvedValue([]);

jest.mock('../../services/triggerEngineService', () =>
  jest.fn().mockImplementation(() => ({
    generateMessage: jest.fn().mockResolvedValue({ subject: 's', body: 'b' }),
    dispatchMessage: mockDispatchMessage,
    logTriggerExecution: mockLogTriggerExecution,
    resolveRecipients: mockResolveRecipients
  }))
);

jest.mock('../../models/Stakeholder', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  find: jest.fn().mockResolvedValue([])
}));

const triggerController = require('../../controllers/messageTriggerController');
const stakeholderController = require('../../controllers/stakeholderController');
const databaseAdapter = require('../../services/databaseAdapter');
const Stakeholder = require('../../models/Stakeholder');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const VICTIM_EMAIL = 'victim-user@victim-co.example';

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

describe("fireManualTrigger cannot aim an owned trigger at foreign users (#1140)", () => {
  // The trigger belongs to the CALLER — resolveOwnedTrigger passes. The attack
  // is entirely in the recipient list.
  const ownTrigger = {
    _id: 'TRG-OWN',
    triggerId: 'TRG-OWN',
    companyId: OWN,
    recipients: null,
    messageTemplate: { subject: 's', body: 'b' }
  };

  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.findById.mockResolvedValue(ownTrigger);
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({ matchedCount: 1 });
  });

  it('refuses a recipient list containing a user from another company', async () => {
    databaseAdapter.find.mockResolvedValue([
      { _id: 'U-OWN', companyId: OWN, email: 'fine@own.example' },
      { _id: 'U-VICTIM', companyId: VICTIM, email: VICTIM_EMAIL }
    ]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-OWN', 'U-VICTIM'] } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockDispatchMessage).not.toHaveBeenCalled();
  });

  it('refuses the WHOLE dispatch rather than silently delivering the valid subset', async () => {
    // A partial send reported as success hides the attempt, and the caller gets
    // no signal that their recipient list was altered. So this must not deliver
    // to U-OWN either.
    databaseAdapter.find.mockResolvedValue([
      { _id: 'U-OWN', companyId: OWN },
      { _id: 'U-VICTIM', companyId: VICTIM }
    ]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-OWN', 'U-VICTIM'] } }),
      res
    );

    expect(mockDispatchMessage).not.toHaveBeenCalled();
    expect(mockLogTriggerExecution).not.toHaveBeenCalled();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('never leaks the foreign recipient back in the response', async () => {
    databaseAdapter.find.mockResolvedValue([
      { _id: 'U-VICTIM', companyId: VICTIM, email: VICTIM_EMAIL }
    ]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-VICTIM'] } }),
      res
    );

    expect(sent(res)).not.toContain(VICTIM_EMAIL);
    expect(sent(res)).not.toContain(VICTIM);
  });

  it('dispatches normally when every recipient is in the trigger\'s company', async () => {
    databaseAdapter.find.mockResolvedValue([
      { _id: 'U-1', companyId: OWN },
      { _id: 'U-2', companyId: OWN }
    ]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-1', 'U-2'] } }),
      res
    );

    expect(mockDispatchMessage).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('refuses a recipient whose own companyId is absent', async () => {
    // #970: tenancy that cannot be established is denied, not assumed. A user
    // row with no company must not be treated as belonging to the trigger's.
    databaseAdapter.find.mockResolvedValue([{ _id: 'U-ORPHAN' }]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-ORPHAN'] } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockDispatchMessage).not.toHaveBeenCalled();
  });

  it('enforces exact equality, not a ZeroDB prefix match', async () => {
    databaseAdapter.find.mockResolvedValue([{ _id: 'U-N', companyId: OWN + '-team' }]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: { recipientIds: ['U-N'] } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("scopes recipients to the TRIGGER's company, not the caller's", async () => {
    // Load-bearing distinction: a platform caller legitimately firing another
    // company's trigger must reach THAT company's users. Scoping to the
    // caller's own company would break platform administration — the #1007
    // trap, where narrowing removed access a role legitimately had.
    databaseAdapter.findById.mockResolvedValue({ ...ownTrigger, companyId: VICTIM });
    databaseAdapter.find.mockResolvedValue([{ _id: 'U-V', companyId: VICTIM }]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('super_admin', {
        params: { id: 'TRG-VICTIM' },
        body: { recipientIds: ['U-V'] },
        companyId: null
      }),
      res
    );

    expect(mockDispatchMessage).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses a platform caller mixing the caller's own users into a foreign trigger", async () => {
    // The mirror of the case above: scoping to the trigger means a platform
    // caller cannot pull their own company's users into another tenant's
    // dispatch either.
    databaseAdapter.findById.mockResolvedValue({ ...ownTrigger, companyId: VICTIM });
    databaseAdapter.find.mockResolvedValue([
      { _id: 'U-V', companyId: VICTIM },
      { _id: 'U-O', companyId: OWN }
    ]);

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('super_admin', {
        params: { id: 'TRG-VICTIM' },
        body: { recipientIds: ['U-V', 'U-O'] },
        companyId: null
      }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockDispatchMessage).not.toHaveBeenCalled();
  });

  it("still uses the trigger's own recipient list when none is supplied", async () => {
    // The unaffected path must keep working — the fix must not break the
    // ordinary case it has no business touching.
    databaseAdapter.findById.mockResolvedValue({ ...ownTrigger, recipients: ['role:manager'] });

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-OWN' }, body: {} }),
      res
    );

    expect(mockResolveRecipients).toHaveBeenCalled();
    expect(databaseAdapter.find).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('still refuses a foreign TRIGGER, so #1102 has not regressed', async () => {
    databaseAdapter.findById.mockResolvedValue({ ...ownTrigger, companyId: VICTIM });

    const res = makeRes();
    await triggerController.fireManualTrigger(
      req('manager', { params: { id: 'TRG-VICTIM' }, body: { recipientIds: ['U-1'] } }),
      res
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
  });
});

describe('updateStakeholderById strips companyId (#1145)', () => {
  const ownStakeholder = {
    _id: 'SH-OWN',
    stakeholderId: 'SH-OWN',
    companyId: OWN,
    name: 'A Person'
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Stakeholder.findById.mockResolvedValue(ownStakeholder);
    Stakeholder.findOne.mockResolvedValue(ownStakeholder);
    Stakeholder.findByIdAndUpdate.mockResolvedValue({ ...ownStakeholder, name: 'Changed' });
    Stakeholder.findOneAndUpdate.mockResolvedValue({ ...ownStakeholder, name: 'Changed' });
  });

  it('strips companyId from the primary update path', async () => {
    await stakeholderController.updateStakeholderById(
      req('manager', {
        params: { id: 'SH-OWN' },
        body: { name: 'Changed', companyId: 'COMP-ELSEWHERE' }
      }),
      makeRes()
    );

    expect(Stakeholder.findByIdAndUpdate).toHaveBeenCalled();
    const [, updates] = Stakeholder.findByIdAndUpdate.mock.calls[0];
    expect(updates).not.toHaveProperty('companyId');
    expect(updates.name).toBe('Changed');
  });

  it('strips companyId from the stakeholderId FALLBACK path too', async () => {
    // The fallback is not a duplicate — it runs when findByIdAndUpdate misses.
    // Stripping only the first would leave the hole reachable by the same
    // request. Same two-path trap as #1086's investorId/stakeholderId lookups.
    Stakeholder.findByIdAndUpdate.mockResolvedValue(null);

    await stakeholderController.updateStakeholderById(
      req('manager', {
        params: { id: 'SH-OWN' },
        body: { name: 'Changed', companyId: 'COMP-ELSEWHERE' }
      }),
      makeRes()
    );

    expect(Stakeholder.findOneAndUpdate).toHaveBeenCalled();
    const [, updates] = Stakeholder.findOneAndUpdate.mock.calls[0];
    expect(updates).not.toHaveProperty('companyId');
  });

  it('strips the internal row keys and the business id', async () => {
    // A writable identity is a way to make one row impersonate another.
    await stakeholderController.updateStakeholderById(
      req('manager', {
        params: { id: 'SH-OWN' },
        body: { name: 'ok', _id: 'OTHER', row_id: 'OTHER', stakeholderId: 'OTHER' }
      }),
      makeRes()
    );

    const [, updates] = Stakeholder.findByIdAndUpdate.mock.calls[0];
    expect(updates).not.toHaveProperty('_id');
    expect(updates).not.toHaveProperty('row_id');
    expect(updates).not.toHaveProperty('stakeholderId');
  });

  it('does not mutate req.body, so later middleware sees the original', async () => {
    // Stripping via a copy rather than deleting off req.body: a handler that
    // edits the request in place can change behaviour for anything downstream.
    const r = req('manager', {
      params: { id: 'SH-OWN' },
      body: { name: 'ok', companyId: 'COMP-ELSEWHERE' }
    });

    await stakeholderController.updateStakeholderById(r, makeRes());

    expect(r.body.companyId).toBe('COMP-ELSEWHERE');
  });

  it("still refuses a FOREIGN stakeholder, so the existing guard is intact", async () => {
    Stakeholder.findById.mockResolvedValue({ ...ownStakeholder, companyId: VICTIM });
    Stakeholder.findOne.mockResolvedValue({ ...ownStakeholder, companyId: VICTIM });

    const res = makeRes();
    await stakeholderController.updateStakeholderById(
      req('manager', { params: { id: 'SH-VICTIM' }, body: { name: 'x' } }),
      res
    );

    expect(Stakeholder.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(sent(res)).not.toContain('Changed');
  });

  it('still applies the enum normalisation it is responsible for', async () => {
    // The fix must not disturb the handler's existing job.
    await stakeholderController.updateStakeholderById(
      req('manager', {
        params: { id: 'SH-OWN' },
        body: { role: 'Board Member', status: 'ACTIVE' }
      }),
      makeRes()
    );

    const [, updates] = Stakeholder.findByIdAndUpdate.mock.calls[0];
    expect(updates.role).toBe('board_member');
    expect(updates.status).toBe('active');
  });
});

describe('the writable-companyId shape is gone from all four files', () => {
  // Four occurrences today — #1021 updateTask, #1102 updateTrigger, #894
  // updateEquityPlan, #1145 updateStakeholderById — EVERY one sitting beside a
  // working ownership check, which is exactly why they survived review: the
  // visible guard stops the reader. Asserted together so the pattern is one
  // check rather than four scattered ones.
  it.each([
    ['taskController', 'controllers/taskController.js', 'findByIdAndUpdate'],
    ['messageTriggerController', 'controllers/messageTriggerController.js', 'findByIdAndUpdate'],
    ['equityPlanController', 'controllers/equityPlanController.js', 'findByIdAndUpdate'],
    ['stakeholderController', 'controllers/stakeholderController.js', 'findByIdAndUpdate']
  ])('%s does not pass req.body straight into an update', (_name, rel) => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

    // Strip comments first — three times today a textual assertion matched my
    // own prose quoting the removed line, reporting the fix as the bug.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // The bug shape: req.body as the update argument, on one line or wrapped.
    expect(code).not.toMatch(/findByIdAndUpdate\(\s*[^)]*?,\s*req\.body\s*,/s);
    expect(code).not.toMatch(/findOneAndUpdate\(\s*[^)]*?,\s*req\.body\s*,/s);

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('exports.');
  });

  it('all touched files stay greppable — no NUL bytes', () => {
    const fs = require('fs');
    const path = require('path');

    for (const rel of [
      'controllers/messageTriggerController.js',
      'controllers/stakeholderController.js'
    ]) {
      expect(fs.readFileSync(path.join(__dirname, '..', '..', rel)).includes(0)).toBe(false);
    }
  });
});
