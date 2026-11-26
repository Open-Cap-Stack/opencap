/**
 * Regression tests for #1194 — the THIRD layer of the same gap in my own work.
 * The pattern is the finding, so it is recorded before the behaviour.
 *
 *   #1102  I scoped WHICH TRIGGER could be fired.
 *   #1140  Someone caught that fireManualTrigger's recipientIds were still
 *          unscoped: I had guarded the SUBJECT of the action, not its OBJECT.
 *   #1194  The AUTOMATIC fire path has the identical gap in
 *          triggerEngineService.resolveRecipients, plus createTrigger and
 *          updateTrigger accepted req.body.recipients verbatim.
 *
 * So after being told once that I had guarded the subject and not the object, I
 * fixed exactly the one code path I had been shown and did not ask where else
 * recipients get resolved. Worse: `resolveRecipients` sat in the `else` branch
 * of the very lines I edited for #1140, and I wrote a test asserting that
 * branch still WORKED without asking whether it was SAFE.
 *
 *   Testing that the path you are not fixing still functions is not the same
 *   as checking whether it is guarded.
 *
 * And the automatic path is the one that matters in production: every real
 * business event matching a rule comes through the engine, while the manual
 * endpoint is the rarer case. I fixed the visible path twice and left the
 * common one open.
 *
 * ALL THREE BRANCHES WERE AFFECTED, not the two reported:
 *
 *   roles            — filtered on `recipientConfig.companyId`, which is
 *                      CLIENT-SUPPLIED STORED CONFIG rather than the trigger's
 *                      own company. A trigger configured with another tenant's
 *                      id resolved that tenant's users by role.
 *   specificUsers    — no company term at all.
 *   dynamicRecipient — findById on a value pulled from the EVENT PAYLOAD, with
 *                      no company term. The subtlest of the three, because the
 *                      id never appears in the trigger config at all: it is
 *                      read from the event at fire time, so reviewing the
 *                      stored trigger would not reveal it.
 *
 * STORED CONFIG IS A DEFERRED PARAMETER. create/update accepting `recipients`
 * verbatim means a cross-tenant target is written once and fires repeatedly
 * thereafter — worse than a single unauthorized read, and invisible at fire
 * time because by then it looks like the trigger's own configuration rather
 * than something a request supplied. Hence validation on write as well as on
 * resolve: validating only at resolve leaves misleading rows in the table.
 *
 * VERIFIED BY EXECUTION against a stubbed adapter before these tests were
 * written, because the engine is reached through two different callers and I
 * wanted the behaviour confirmed rather than inferred:
 *
 *   roles, config claims VICTIM, trigger is OWN  -> U-OWN      (config ignored)
 *   specificUsers naming a VICTIM user           -> (none)
 *   dynamicRecipient resolving a VICTIM user     -> (none)
 *   legitimate: roles within OWN                 -> U-OWN
 *   no trigger company (platform trigger)        -> (none)
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn().mockResolvedValue({ matchedCount: 1 }),
  create: jest.fn((m, d) => Promise.resolve(d)),
  findOne: jest.fn()
}));

const TriggerEngineService = require('../../services/triggerEngineService');
const databaseAdapter = require('../../services/databaseAdapter');

const OWN = 'COMP-OWN';
const VICTIM = 'COMP-VICTIM';

const VICTIM_EMAIL = 'victim-user@victim-co.example';

const USERS = [
  { _id: 'U-OWN', companyId: OWN, role: 'manager', email: 'fine@own.example' },
  { _id: 'U-VICTIM', companyId: VICTIM, role: 'manager', email: VICTIM_EMAIL },
  { _id: 'U-ORPHAN', role: 'manager', email: 'orphan@nowhere.example' }
];

// A realistic adapter: honours companyId, _id.$in and role.$in the way the
// real one does, so the test exercises the engine's filtering rather than a
// mock that always returns everything.
const wireAdapter = () => {
  databaseAdapter.find.mockImplementation(async (model, filter) =>
    USERS.filter((u) => {
      if (filter.companyId && String(u.companyId) !== String(filter.companyId)) return false;
      if (filter._id?.$in && !filter._id.$in.includes(u._id)) return false;
      if (filter.role?.$in && !filter.role.$in.includes(u.role)) return false;
      return true;
    })
  );
  databaseAdapter.findById.mockImplementation(async (model, id) =>
    USERS.find((u) => u._id === id) || null
  );
};

let engine;

describe('resolveRecipients scopes every branch to the TRIGGER (#1194)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireAdapter();
    engine = new TriggerEngineService();
  });

  const ids = (recipients) => recipients.map((r) => r._id).sort();

  describe('roles branch', () => {
    it("IGNORES a companyId planted in the stored config", async () => {
      // The sharpest of the three: the old code filtered on
      // recipientConfig.companyId, so a trigger configured with another
      // tenant's id resolved that tenant's users. Stored config is
      // attacker-controlled input that merely happens to be at rest.
      const out = await engine.resolveRecipients(
        { roles: ['manager'], companyId: VICTIM },
        {},
        OWN
      );

      expect(ids(out)).toEqual(['U-OWN']);
      expect(JSON.stringify(out)).not.toContain(VICTIM_EMAIL);
    });

    it("resolves the trigger's own company normally", async () => {
      const out = await engine.resolveRecipients({ roles: ['manager'] }, {}, OWN);

      expect(ids(out)).toEqual(['U-OWN']);
    });

    it('excludes a user whose own companyId is absent', async () => {
      // #970: tenancy that cannot be established is denied, not assumed.
      const out = await engine.resolveRecipients({ roles: ['manager'] }, {}, OWN);

      expect(ids(out)).not.toContain('U-ORPHAN');
    });

    it('enforces exact equality, not a ZeroDB prefix match', async () => {
      // 'COMP-OWN' is a prefix of 'COMP-OWN-team'; the filter alone is not a
      // guarantee because ZeroDB substring-matches string fields (#875).
      databaseAdapter.find.mockResolvedValue([
        { _id: 'U-NEIGHBOUR', companyId: `${OWN}-team`, role: 'manager' }
      ]);

      const out = await engine.resolveRecipients({ roles: ['manager'] }, {}, OWN);

      expect(out).toEqual([]);
    });
  });

  describe('specificUsers branch', () => {
    it("drops a user id belonging to another company", async () => {
      const out = await engine.resolveRecipients(
        { specificUsers: ['U-OWN', 'U-VICTIM'] },
        {},
        OWN
      );

      expect(ids(out)).toEqual(['U-OWN']);
      expect(JSON.stringify(out)).not.toContain(VICTIM_EMAIL);
    });

    it('resolves to nothing when every named user is foreign', async () => {
      const out = await engine.resolveRecipients({ specificUsers: ['U-VICTIM'] }, {}, OWN);

      expect(out).toEqual([]);
    });
  });

  describe('dynamicRecipient branch', () => {
    it('drops a recipient read out of the EVENT PAYLOAD if it is foreign', async () => {
      // The subtlest branch: the id never appears in the trigger config, so
      // reviewing the stored trigger would not reveal it. It arrives with the
      // event at fire time.
      const out = await engine.resolveRecipients(
        { dynamicRecipient: 'actor.id' },
        { actor: { id: 'U-VICTIM' } },
        OWN
      );

      expect(out).toEqual([]);
      expect(JSON.stringify(out)).not.toContain(VICTIM_EMAIL);
    });

    it("resolves a payload recipient in the trigger's own company", async () => {
      const out = await engine.resolveRecipients(
        { dynamicRecipient: 'actor.id' },
        { actor: { id: 'U-OWN' } },
        OWN
      );

      expect(ids(out)).toEqual(['U-OWN']);
    });

    it('drops a payload recipient with no companyId of their own', async () => {
      const out = await engine.resolveRecipients(
        { dynamicRecipient: 'actor.id' },
        { actor: { id: 'U-ORPHAN' } },
        OWN
      );

      expect(out).toEqual([]);
    });
  });

  it('refuses to resolve anything when the trigger has no company', async () => {
    // A platform-level trigger with no tenancy must not resolve UNSCOPED —
    // that would be the worst case, returning every company's users. #970's
    // rule: tenancy that cannot be established is denied.
    const out = await engine.resolveRecipients(
      { roles: ['manager'], specificUsers: ['U-OWN', 'U-VICTIM'], dynamicRecipient: 'actor.id' },
      { actor: { id: 'U-OWN' } },
      null
    );

    expect(out).toEqual([]);
    expect(databaseAdapter.find).not.toHaveBeenCalled();
    expect(databaseAdapter.findById).not.toHaveBeenCalled();
  });

  it('still deduplicates across branches, which it is responsible for', async () => {
    // The fix must not disturb the function's actual job.
    const out = await engine.resolveRecipients(
      { roles: ['manager'], specificUsers: ['U-OWN'], dynamicRecipient: 'actor.id' },
      { actor: { id: 'U-OWN' } },
      OWN
    );

    expect(ids(out)).toEqual(['U-OWN']);
  });
});

describe('the automatic fire path passes the trigger company (#1194)', () => {
  it('executeTrigger forwards trigger.companyId to the engine', () => {
    // Structural: the engine cannot scope what it is not told. Asserting the
    // call site because the bug was that the automatic path — the one that
    // actually runs on every matching business event — never supplied it.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'triggerEngineService.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    // Every internal call must pass a third argument.
    const calls = code.match(/this\.resolveRecipients\([^)]*\)/g) || [];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c).toContain('companyId');
    }

    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('async resolveRecipients');
  });

  it('the controller call site forwards it too', () => {
    // This is the line I asserted still WORKED in #1140's tests without asking
    // whether it was SAFE.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'controllers', 'messageTriggerController.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    const idx = code.indexOf('triggerEngine.resolveRecipients(');
    expect(idx).toBeGreaterThan(-1);
    expect(code.slice(idx, idx + 220)).toContain('trigger.companyId');
  });
});

describe('stored recipient config is sanitized on write (#1194)', () => {
  let controller;
  let svc;

  beforeAll(() => {
    jest.resetModules();
    svc = { findById: jest.fn(), findByIdAndUpdate: jest.fn().mockResolvedValue({}), create: jest.fn((m, d) => Promise.resolve(d)), find: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0), findOne: jest.fn() };
    jest.doMock('../../services/databaseAdapter', () => svc);
    jest.doMock('../../services/triggerEngineService', () =>
      jest.fn().mockImplementation(() => ({
        generateMessage: jest.fn().mockResolvedValue({}),
        dispatchMessage: jest.fn().mockResolvedValue({}),
        logTriggerExecution: jest.fn().mockResolvedValue({}),
        resolveRecipients: jest.fn().mockResolvedValue([])
      }))
    );
    controller = require('../../controllers/messageTriggerController');
  });

  afterAll(() => jest.resetModules());

  const makeRes = () => {
    const json = jest.fn();
    return { json, status: jest.fn().mockReturnValue({ json }) };
  };

  const validBody = (recipients) => ({
    triggerId: 'TRG-1',
    name: 'N',
    eventType: 'vesting',
    triggerType: 'immediate',
    messageTemplate: { subject: 's', body: 'b' },
    recipients
  });

  const req = (body, companyId = OWN) => ({
    params: {},
    body,
    query: {},
    user: { _id: 'u', userId: 'u', id: 'u', role: 'manager', companyId }
  });

  beforeEach(() => jest.clearAllMocks());

  it('createTrigger strips a planted companyId from recipient config', async () => {
    // Deferred parameter: written once, fires repeatedly. Removing the field
    // means a future caller of resolveRecipients cannot pass it through even
    // by accident — defence in depth behind the engine's own fix.
    await controller.createTrigger(
      req(validBody({ roles: ['manager'], companyId: VICTIM })),
      makeRes()
    );

    expect(svc.create).toHaveBeenCalled();
    const written = svc.create.mock.calls[0][1];
    expect(written.recipients).not.toHaveProperty('companyId');
  });

  it('createTrigger KEEPS the legitimate recipient fields', async () => {
    // Only the company is stripped. The engine scopes roles/specificUsers/
    // dynamicRecipient to the trigger's company at resolve time, so a foreign
    // id resolves to nothing rather than needing rejection here — and
    // rejecting a whole trigger because one id looks foreign would break
    // legitimate config against users who do not exist yet.
    await controller.createTrigger(
      req(validBody({ roles: ['manager'], specificUsers: ['U-1'], dynamicRecipient: 'actor.id', companyId: VICTIM })),
      makeRes()
    );

    const written = svc.create.mock.calls[0][1];
    expect(written.recipients.roles).toEqual(['manager']);
    expect(written.recipients.specificUsers).toEqual(['U-1']);
    expect(written.recipients.dynamicRecipient).toBe('actor.id');
  });

  it('updateTrigger strips it on the rewrite path too', async () => {
    svc.findById.mockResolvedValue({ _id: 'TRG-1', triggerId: 'TRG-1', companyId: OWN });

    await controller.updateTrigger(
      {
        params: { id: 'TRG-1' },
        body: { recipients: { roles: ['manager'], companyId: VICTIM } },
        query: {},
        user: { _id: 'u', userId: 'u', id: 'u', role: 'manager', companyId: OWN }
      },
      makeRes()
    );

    expect(svc.findByIdAndUpdate).toHaveBeenCalled();
    const [, , updates] = svc.findByIdAndUpdate.mock.calls[0];
    expect(updates.recipients).not.toHaveProperty('companyId');
    expect(updates.recipients.roles).toEqual(['manager']);
  });

  it('leaves a non-object recipients value alone rather than throwing', async () => {
    // Defensive: the sanitizer must not break on a malformed value that
    // validation elsewhere is responsible for rejecting.
    await controller.createTrigger(req(validBody(['U-1'])), makeRes());

    expect(svc.create).toHaveBeenCalled();
    expect(svc.create.mock.calls[0][1].recipients).toEqual(['U-1']);
  });
});
