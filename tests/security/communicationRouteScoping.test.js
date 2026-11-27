/**
 * Issue #1043: routes/v1/communicationRoutes.js had NO company-ownership check
 * on any of its seven routes, and models/Communication.js carried no tenancy
 * field at all — so there was nothing a check could have compared against.
 *
 * Any founder/manager/service_provider could:
 *   GET    /                      -> `Communication.find({})`, no filter at all
 *   GET    /thread/:threadId      -> any company's conversation
 *   GET    /user/:userId          -> any user's sent+received messages
 *   GET    /:id                   -> any message body
 *   PUT    /:id                   -> rewrite any message
 *   DELETE /:id                   -> destroy any message
 *   POST   /thread                -> inject into any company's thread
 *
 * This issue was closed twice against a fix applied to
 * controllers/Communication.js, which is dead code — nothing live requires it,
 * and the handlers that actually serve /api/v1/communications are defined
 * inline in the route file. These tests therefore exercise the ROUTE FILE
 * through a real express app, which is the only thing that proves the mounted
 * code path is fixed. A test against the controller would pass while the live
 * endpoint stayed wide open, which is exactly what happened twice.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../models/Communication');
jest.mock('../../middleware/authMiddleware', () => ({
  authenticateToken: (req, res, next) => {
    req.user = req.testUser;
    next();
  }
}));

const express = require('express');
const request = require('supertest');
const Communication = require('../../models/Communication');

const OWN = 'COMP-OWN';
const VICTIM = 'spacetime-industries';

const ownMsg = (over = {}) => ({
  communicationId: 'COM-own001',
  companyId: OWN,
  MessageType: 'email',
  Sender: 'own-sender',
  Recipient: 'own-recipient',
  Content: 'Our internal note',
  ThreadId: 'THREAD-own',
  ...over
});

const victimMsg = (over = {}) => ({
  communicationId: 'COM-vic001',
  companyId: VICTIM,
  MessageType: 'email',
  Sender: 'victim-sender',
  Recipient: 'victim-recipient',
  Content: 'SECRET term sheet at a 10M cap',
  ThreadId: 'THREAD-victim',
  ...over
});

// A row written before companyId existed on this model: no tenancy at all.
const legacyMsg = (over = {}) => ({
  communicationId: 'COM-legacy1',
  MessageType: 'email',
  Sender: 'old-sender',
  Recipient: 'old-recipient',
  Content: 'Pre-tenancy legacy row',
  ThreadId: 'THREAD-legacy',
  ...over
});

const buildApp = (user) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.testUser = user;
    next();
  });
  // Required AFTER the mocks above so the route file picks them up.
  // eslint-disable-next-line global-require
  app.use('/api/v1/communications', require('../../routes/v1/communicationRoutes'));
  return app;
};

const SCOPED_ROLES = ['founder', 'manager', 'service_provider', 'admin'];
const attacker = (role = 'founder') => ({ userId: 'u-att', companyId: OWN, role });
const platform = () => ({ userId: 'u-plat', role: 'super_admin' });

describe('Issue #1043: communication routes must be company-scoped', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Communication.find.mockResolvedValue([ownMsg(), victimMsg(), legacyMsg()]);
    Communication.findByThread.mockResolvedValue([]);
    Communication.findBySender.mockResolvedValue([]);
    Communication.findByRecipient.mockResolvedValue([]);
    Communication.findOne.mockResolvedValue(null);
    Communication.findOneAndUpdate.mockResolvedValue(null);
    Communication.findOneAndDelete.mockResolvedValue(null);
    Communication.create.mockImplementation(async (doc) => ({ ...doc }));
  });

  describe('GET / (list)', () => {
    it.each(SCOPED_ROLES)('returns only the caller company rows for role %s', async (role) => {
      const res = await request(buildApp(attacker(role))).get('/api/v1/communications');

      expect(res.status).toBe(200);
      expect(res.body.communications).toHaveLength(1);
      expect(res.body.communications[0].companyId).toBe(OWN);
      expect(JSON.stringify(res.body)).not.toContain('SECRET term sheet');
    });

    it('excludes untenanted legacy rows from a company-scoped caller', async () => {
      const res = await request(buildApp(attacker())).get('/api/v1/communications');

      expect(JSON.stringify(res.body)).not.toContain('Pre-tenancy legacy row');
    });

    it('lets a platform super_admin see every row', async () => {
      const res = await request(buildApp(platform())).get('/api/v1/communications');

      expect(res.body.communications).toHaveLength(3);
    });
  });

  describe('GET /thread/:threadId', () => {
    it("returns nothing for another company's thread", async () => {
      Communication.findByThread.mockResolvedValue([victimMsg(), victimMsg({ communicationId: 'COM-vic002' })]);

      const res = await request(buildApp(attacker())).get('/api/v1/communications/thread/THREAD-victim');

      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain('SECRET term sheet');
    });

    it("returns the caller's own thread", async () => {
      Communication.findByThread.mockResolvedValue([ownMsg()]);

      const res = await request(buildApp(attacker())).get('/api/v1/communications/thread/THREAD-own');

      expect(res.body.messages).toHaveLength(1);
    });
  });

  describe('GET /user/:userId', () => {
    it("returns nothing for another company's user", async () => {
      Communication.findBySender.mockResolvedValue([victimMsg()]);
      Communication.findByRecipient.mockResolvedValue([victimMsg({ communicationId: 'COM-vic003' })]);

      const res = await request(buildApp(attacker())).get('/api/v1/communications/user/victim-sender');

      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain('SECRET term sheet');
    });

    it("returns the caller's own user activity", async () => {
      Communication.findBySender.mockResolvedValue([ownMsg()]);
      Communication.findByRecipient.mockResolvedValue([]);

      const res = await request(buildApp(attacker())).get('/api/v1/communications/user/own-sender');

      expect(res.body.messages).toHaveLength(1);
    });
  });

  describe('GET /:id', () => {
    it.each(SCOPED_ROLES)('404s another company message for role %s', async (role) => {
      Communication.findOne.mockResolvedValue(victimMsg());

      const res = await request(buildApp(attacker(role))).get('/api/v1/communications/COM-vic001');

      // 404 not 403: existence is itself a disclosure for message records.
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain('SECRET term sheet');
    });

    it('404s an untenanted legacy row for a company-scoped caller', async () => {
      Communication.findOne.mockResolvedValue(legacyMsg());

      const res = await request(buildApp(attacker())).get('/api/v1/communications/COM-legacy1');

      expect(res.status).toBe(404);
    });

    it("returns the caller's own message", async () => {
      Communication.findOne.mockResolvedValue(ownMsg());

      const res = await request(buildApp(attacker())).get('/api/v1/communications/COM-own001');

      expect(res.status).toBe(200);
      expect(res.body.Content).toBe('Our internal note');
    });

    it('lets a platform super_admin read across tenants', async () => {
      Communication.findOne.mockResolvedValue(victimMsg());

      const res = await request(buildApp(platform())).get('/api/v1/communications/COM-vic001');

      expect(res.status).toBe(200);
    });
  });

  describe('PUT /:id', () => {
    it.each(SCOPED_ROLES)('refuses to update another company message for role %s', async (role) => {
      Communication.findOne.mockResolvedValue(victimMsg());

      const res = await request(buildApp(attacker(role)))
        .put('/api/v1/communications/COM-vic001')
        .send({ Content: 'tampered' });

      expect(res.status).toBe(404);
      expect(Communication.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it("updates the caller's own message", async () => {
      Communication.findOne.mockResolvedValue(ownMsg());
      Communication.findOneAndUpdate.mockResolvedValue(ownMsg({ Content: 'edited' }));

      const res = await request(buildApp(attacker()))
        .put('/api/v1/communications/COM-own001')
        .send({ Content: 'edited' });

      expect(res.status).toBe(200);
      expect(Communication.findOneAndUpdate).toHaveBeenCalledTimes(1);
    });

    it('cannot reassign a message to another company', async () => {
      Communication.findOne.mockResolvedValue(ownMsg());
      Communication.findOneAndUpdate.mockResolvedValue(ownMsg());

      await request(buildApp(attacker()))
        .put('/api/v1/communications/COM-own001')
        .send({ Content: 'edited', companyId: VICTIM });

      const [, updatePayload] = Communication.findOneAndUpdate.mock.calls[0];
      expect(updatePayload).not.toHaveProperty('companyId');
    });
  });

  describe('DELETE /:id', () => {
    it.each(SCOPED_ROLES)('refuses to delete another company message for role %s', async (role) => {
      Communication.findOne.mockResolvedValue(victimMsg());

      const res = await request(buildApp(attacker(role))).delete('/api/v1/communications/COM-vic001');

      expect(res.status).toBe(404);
      expect(Communication.findOneAndDelete).not.toHaveBeenCalled();
    });

    it("deletes the caller's own message", async () => {
      Communication.findOne.mockResolvedValue(ownMsg());
      Communication.findOneAndDelete.mockResolvedValue(ownMsg());

      const res = await request(buildApp(attacker())).delete('/api/v1/communications/COM-own001');

      expect(res.status).toBe(200);
      expect(Communication.findOneAndDelete).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST / (create)', () => {
    const body = {
      communicationId: 'COM-new001',
      MessageType: 'email',
      Sender: 's',
      Recipient: 'r',
      Content: 'hello'
    };

    it('stamps the caller company on the new record', async () => {
      const res = await request(buildApp(attacker())).post('/api/v1/communications').send(body);

      expect(res.status).toBe(201);
      expect(Communication.create.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('ignores a client-supplied companyId from a non-platform role', async () => {
      await request(buildApp(attacker())).post('/api/v1/communications')
        .send({ ...body, companyId: VICTIM });

      expect(Communication.create.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('refuses a caller with no company scope', async () => {
      const res = await request(buildApp({ userId: 'u-nc', role: 'founder' }))
        .post('/api/v1/communications').send(body);

      expect(res.status).toBe(403);
      expect(Communication.create).not.toHaveBeenCalled();
    });

    it('still answers 400 on a malformed body, before any authorization verdict', async () => {
      const res = await request(buildApp(attacker())).post('/api/v1/communications').send({});

      expect(res.status).toBe(400);
      expect(Communication.create).not.toHaveBeenCalled();
    });

    /**
     * Issue #1753: this route accepts a `ThreadId` just as POST /thread does,
     * so it appends to an existing conversation just as effectively. #1043
     * guarded only the sibling, and the four cases above exercise `companyId`
     * stamping without ever naming a thread — so the field was tested on one
     * route and untested on the other. Measured before the fix:
     *
     *     POST /thread  -> 404 Thread not found
     *     POST /        -> 201, create() called with ThreadId: THREAD-victim
     *
     * These mirror the four /thread cases, so the two routes can no longer
     * disagree about the same field without a test saying so.
     *
     * What these do NOT assert, deliberately: that the other tenant could READ
     * the injected row. They could not — every read here goes through
     * scopeToCompany, which filters on the reader's company, and #1043 stamps
     * companyId server-side, so the row was correctly tenanted to its author
     * and dropped from the victim's reads. Asserting a consequence that does
     * not occur would be a vacuous test dressed as a security regression guard.
     * The honest property is that the write is refused.
     */
    describe('ThreadId (#1753 — the same guard as POST /thread)', () => {
      it("refuses to append to another company's existing thread, and WRITES NOTHING", async () => {
        Communication.findByThread.mockResolvedValue([victimMsg()]);

        const res = await request(buildApp(attacker())).post('/api/v1/communications')
          .send({ ...body, ThreadId: 'THREAD-victim' });

        expect(res.status).toBe(404);
        // The status alone is not the property that matters: a 404 with the row
        // still written would be the #1550/#1603 shape.
        expect(Communication.create).not.toHaveBeenCalled();
      });

      it('refuses for every company-scoped role, not just founder', async () => {
        for (const role of SCOPED_ROLES) {
          jest.clearAllMocks();
          Communication.create.mockImplementation(async (doc) => ({ ...doc }));
          Communication.findByThread.mockResolvedValue([victimMsg()]);

          const res = await request(buildApp(attacker(role))).post('/api/v1/communications')
            .send({ ...body, ThreadId: 'THREAD-victim' });

          expect(res.status).toBe(404);
          expect(Communication.create).not.toHaveBeenCalled();
        }
      });

      it("appends to the caller's own existing thread", async () => {
        Communication.findByThread.mockResolvedValue([ownMsg()]);

        const res = await request(buildApp(attacker())).post('/api/v1/communications')
          .send({ ...body, ThreadId: 'THREAD-own' });

        expect(res.status).toBe(201);
        expect(Communication.create.mock.calls[0][0].ThreadId).toBe('THREAD-own');
      });

      it('allows STARTING a brand-new thread with no stored messages', async () => {
        // The `existingRows.length === 0` escape is load-bearing: without it
        // this fix would refuse every legitimate new-thread creation through
        // POST /, which is a worse outcome than the gap it closes.
        Communication.findByThread.mockResolvedValue([]);

        const res = await request(buildApp(attacker())).post('/api/v1/communications')
          .send({ ...body, ThreadId: 'THREAD-brand-new' });

        expect(res.status).toBe(201);
        expect(Communication.create.mock.calls[0][0].ThreadId).toBe('THREAD-brand-new');
      });

      it('does not look up a thread when no ThreadId is supplied', async () => {
        const res = await request(buildApp(attacker())).post('/api/v1/communications').send(body);

        expect(res.status).toBe(201);
        expect(Communication.findByThread).not.toHaveBeenCalled();
      });

      it('lets a platform role append to any thread, as on the sibling route', async () => {
        Communication.findByThread.mockResolvedValue([victimMsg()]);

        // The `platform()` fixture deliberately carries no companyId, and
        // `resolveTargetCompanyId` then answers 403 BEFORE this guard runs —
        // pre-existing #1043 behaviour, not something this fix introduces. So
        // the companyId has to be supplied for the request to reach the thread
        // check at all, which a platform role is permitted to do.
        const res = await request(buildApp(platform())).post('/api/v1/communications')
          .send({ ...body, ThreadId: 'THREAD-victim', companyId: VICTIM });

        // scopeToCompany returns every row unfiltered for a platform role, so
        // the shared guard permits this by the same rule #1043 chose. Pinned so
        // the fix cannot quietly become a platform-wide refusal.
        expect(res.status).toBe(201);
        expect(Communication.create.mock.calls[0][0].companyId).toBe(VICTIM);
      });

      it('403s a platform role with no resolvable company BEFORE consulting the thread', async () => {
        // The ordering above, pinned explicitly rather than left as an
        // incidental observation inside another test — and it also proves the
        // 403 is not my guard misreporting a refusal as a scope failure.
        Communication.findByThread.mockResolvedValue([victimMsg()]);

        const res = await request(buildApp(platform())).post('/api/v1/communications')
          .send({ ...body, ThreadId: 'THREAD-victim' });

        expect(res.status).toBe(403);
        expect(Communication.findByThread).not.toHaveBeenCalled();
        expect(Communication.create).not.toHaveBeenCalled();
      });
    });
  });

  describe('POST /thread', () => {
    const body = { MessageType: 'email', Sender: 's', Recipient: 'r', Content: 'hi' };

    it("refuses to append to another company's existing thread", async () => {
      Communication.findByThread.mockResolvedValue([victimMsg()]);

      const res = await request(buildApp(attacker())).post('/api/v1/communications/thread')
        .send({ ...body, ThreadId: 'THREAD-victim' });

      expect(res.status).toBe(404);
      expect(Communication.create).not.toHaveBeenCalled();
    });

    it("appends to the caller's own existing thread", async () => {
      Communication.findByThread.mockResolvedValue([ownMsg()]);

      const res = await request(buildApp(attacker())).post('/api/v1/communications/thread')
        .send({ ...body, ThreadId: 'THREAD-own' });

      expect(res.status).toBe(201);
      expect(Communication.create.mock.calls[0][0].companyId).toBe(OWN);
    });

    it('allows starting a brand-new thread with no stored messages', async () => {
      Communication.findByThread.mockResolvedValue([]);

      const res = await request(buildApp(attacker())).post('/api/v1/communications/thread')
        .send({ ...body, ThreadId: 'THREAD-brand-new' });

      expect(res.status).toBe(201);
    });

    it('allows a thread with no ThreadId supplied at all', async () => {
      const res = await request(buildApp(attacker())).post('/api/v1/communications/thread').send(body);

      expect(res.status).toBe(201);
      expect(Communication.findByThread).not.toHaveBeenCalled();
      expect(Communication.create.mock.calls[0][0].companyId).toBe(OWN);
    });
  });
});
