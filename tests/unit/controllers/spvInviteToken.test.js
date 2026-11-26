/**
 * SPV shareable invite link — token persistence and validation (#755)
 *
 * getInviteLink() minted a token, built a URL from it, and returned both
 * without ever writing a row. Nothing could later look the token up to say
 * which SPV it belonged to, so every shareable link was dead on arrival.
 * There was also no endpoint serving /spv/join/:token at all — the 401 that
 * path returned came from the catch-all GET /:id matching the literal string
 * "join" as an SPV id, not from a real handler.
 *
 * Note inviteInvestors() (the email path) was never affected: it persists a
 * row per invited address via SPVInvestor.create, which is why this looked
 * like it worked.
 */

const SPVInvestor = require('../../../models/SPVInvestor');
const SPV = require('../../../models/SPV');

jest.mock('../../../models/SPVInvestor');
jest.mock('../../../models/SPV');

const controller = require('../../../controllers/SPVInvestor');

describe('SPV invite link token (#755)', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();

    req = {
      params: {},
      query: {},
      body: {},
      user: { id: 'u1', userId: 'u1', role: 'founder', companyId: 'company-1' },
    };
    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    SPVInvestor.generateInviteToken = jest.fn(() => 'a'.repeat(64));
    SPVInvestor.create = jest.fn(async (d) => d);
    SPVInvestor.findByInviteToken = jest.fn();
    SPV.findBySPVID = jest.fn();
    SPV.findById = jest.fn();
  });

  describe('getInviteLink persists the token', () => {
    beforeEach(() => {
      req.params.id = 'SPV-1';
      // verifySPVOwnership resolves the SPV by its business id.
      SPV.findBySPVID.mockResolvedValue({
        SPVID: 'SPV-1',
        Name: 'Acme SPV',
        ParentCompanyID: 'company-1',
      });
    });

    it('writes a row carrying the token it returns', async () => {
      await controller.getInviteLink(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(SPVInvestor.create).toHaveBeenCalledTimes(1);

      const written = SPVInvestor.create.mock.calls[0][0];
      const returned = res.json.mock.calls[0][0];

      // The token in the URL has to be the token in the database, or the
      // link cannot be validated later — that was the bug.
      expect(written.inviteToken).toBe(returned.token);
      expect(returned.url).toContain(returned.token);
      expect(written.spvId).toBe('SPV-1');
      expect(written.status).toBe('invited');
    });

    it('sets an expiry roughly seven days out and reports it to the caller', async () => {
      const before = Date.now();

      await controller.getInviteLink(req, res);

      const written = SPVInvestor.create.mock.calls[0][0];
      const returned = res.json.mock.calls[0][0];

      expect(written.inviteTokenExpiry).toBe(returned.expiresAt);

      const ttl = new Date(written.inviteTokenExpiry).getTime() - before;
      const sevenDays = 7 * 24 * 60 * 60 * 1000;
      expect(ttl).toBeGreaterThan(sevenDays - 60_000);
      expect(ttl).toBeLessThanOrEqual(sevenDays + 60_000);
    });

    it('marks the placeholder row so it is not mistaken for a real LP', async () => {
      await controller.getInviteLink(req, res);

      const written = SPVInvestor.create.mock.calls[0][0];
      // The model requires a valid email, but nobody has claimed this link
      // yet. The address must be identifiable rather than plausible.
      expect(written.email).toMatch(/@invite\.invalid$/);
      expect(written.name).toMatch(/unclaimed/i);
    });

    it('does not write anything when the SPV is not found', async () => {
      SPV.findBySPVID.mockResolvedValue(null);
      SPV.findById.mockResolvedValue(null);

      await controller.getInviteLink(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(SPVInvestor.create).not.toHaveBeenCalled();
    });

    it('rejects a blank SPV id without writing', async () => {
      req.params.id = '   ';

      await controller.getInviteLink(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(SPVInvestor.create).not.toHaveBeenCalled();
    });
  });

  describe('validateInviteToken', () => {
    const futureExpiry = () => new Date(Date.now() + 86_400_000).toISOString();
    const pastExpiry = () => new Date(Date.now() - 86_400_000).toISOString();

    it('returns the SPV headline fields for a valid token', async () => {
      req.params.token = 'tok-valid';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'SPV-1',
        email: 'invite-link-abcd1234@invite.invalid',
        status: 'invited',
        invitedAt: '2026-11-01T00:00:00.000Z',
        inviteTokenExpiry: futureExpiry(),
      });
      SPV.findBySPVID.mockResolvedValue({
        SPVID: 'SPV-1',
        Name: 'Acme SPV',
        Purpose: 'Series A',
        Status: 'Active',
        targetSize: 5_000_000,
        lpMinimumInvestment: 25_000,
      });

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      const body = res.json.mock.calls[0][0];
      expect(body.valid).toBe(true);
      expect(body.spv).toEqual(
        expect.objectContaining({
          spvId: 'SPV-1',
          name: 'Acme SPV',
          minimumCommitment: 25_000,
        })
      );
      expect(body.invite.status).toBe('invited');
    });

    it('never leaks the investor list or the placeholder address', async () => {
      req.params.token = 'tok-valid';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'SPV-1',
        email: 'invite-link-abcd1234@invite.invalid',
        status: 'invited',
        inviteTokenExpiry: futureExpiry(),
      });
      SPV.findBySPVID.mockResolvedValue({ SPVID: 'SPV-1', Name: 'Acme SPV' });

      await controller.validateInviteToken(req, res);

      // This endpoint is unauthenticated, so the response is the whole
      // attack surface: headline SPV terms only.
      const body = JSON.stringify(res.json.mock.calls[0][0]);
      expect(body).not.toContain('invite.invalid');
      expect(body).not.toContain('investors');
      expect(body).not.toContain('inviteToken');
    });

    it('404s an unknown token', async () => {
      req.params.token = 'nope';
      SPVInvestor.findByInviteToken.mockResolvedValue(null);

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('answers an unknown token identically to a revoked one', async () => {
      // Both must look the same, or the endpoint becomes a token oracle.
      req.params.token = 'nope';
      SPVInvestor.findByInviteToken.mockResolvedValue(null);
      await controller.validateInviteToken(req, res);
      const unknown = res.json.mock.calls[0][0];

      jest.clearAllMocks();
      res.status.mockReturnThis();
      res.json.mockReturnThis();
      req.params.token = 'revoked';
      SPVInvestor.findByInviteToken.mockResolvedValue(null);
      await controller.validateInviteToken(req, res);
      const revoked = res.json.mock.calls[0][0];

      expect(unknown).toEqual(revoked);
    });

    it('410s an expired token', async () => {
      req.params.token = 'tok-old';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'SPV-1',
        status: 'invited',
        inviteTokenExpiry: pastExpiry(),
      });

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(410);
      // Must not fall through and disclose the SPV anyway.
      expect(SPV.findBySPVID).not.toHaveBeenCalled();
    });

    it('treats a missing expiry as no expiry, not as already expired', async () => {
      // Email invites and rows predating inviteTokenExpiry have no value set.
      req.params.token = 'tok-legacy';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'SPV-1',
        status: 'invited',
      });
      SPV.findBySPVID.mockResolvedValue({ SPVID: 'SPV-1', Name: 'Acme SPV' });

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('404s when the token is valid but its SPV is gone', async () => {
      req.params.token = 'tok-orphan';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'SPV-deleted',
        status: 'invited',
        inviteTokenExpiry: futureExpiry(),
      });
      SPV.findBySPVID.mockResolvedValue(null);
      SPV.findById.mockResolvedValue(null);

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('resolves an SPV addressable only by row_id', async () => {
      req.params.token = 'tok-rowid';
      SPVInvestor.findByInviteToken.mockResolvedValue({
        spvId: 'row-abc',
        status: 'invited',
        inviteTokenExpiry: futureExpiry(),
      });
      SPV.findBySPVID.mockResolvedValue(null);
      SPV.findById.mockResolvedValue({ spvId: 'row-abc', name: 'Row SPV' });

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].spv.name).toBe('Row SPV');
    });

    it('400s a blank token without hitting the database', async () => {
      req.params.token = '  ';

      await controller.validateInviteToken(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(SPVInvestor.findByInviteToken).not.toHaveBeenCalled();
    });
  });
});
