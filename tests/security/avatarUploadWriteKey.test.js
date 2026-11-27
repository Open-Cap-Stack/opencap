'use strict';

/**
 * Issue #1581: avatar upload reported success without saving.
 *
 * `uploadAvatar` resolves the user with a two-step lookup — business `userId`
 * first, then a `findById` fallback — and then wrote using the RAW JWT value:
 *
 *     const userId = req.user.userId;
 *     ...
 *     let user = await User.findOne({ userId });
 *     if (!user && isValidObjectId(userId)) {
 *       user = await User.findById(userId);        // resolved by ObjectId
 *     }
 *     if (!user) return res.status(404)...
 *
 *     await User.findOneAndUpdate(
 *       { userId },                                // the RAW param again
 *       { avatarUrl: avatarData, updatedAt: new Date() }
 *     );
 *
 *     res.status(200).json({ message: 'Avatar updated', avatarUrl: avatarData });
 *
 * When the user is reached via the fallback, `userId` holds an ObjectId, so the
 * filter is `{ userId: '<an ObjectId>' }` — which matches no row. Nothing is
 * written, and the handler still answers 200, echoing back the image it did not
 * save. The user sees their new avatar until the next reload, then it is gone,
 * with no error anywhere. The result of `findOneAndUpdate` was also discarded,
 * so nothing could notice the no-op — the same false-200 shape as #905/#1452.
 *
 * THE CORRECT PATTERN IS ALREADY IN THIS FILE, ~60 lines above. `changePassword`
 * does the identical resolve and then writes
 * `{ userId: user.userId || user._id }` — the RESOLVED record. uploadAvatar was
 * the outlier, exactly the #1560 shape where `updateStatus` was right and six
 * siblings were not. That handler is asserted here as a control.
 *
 * Scope note: #1562 and #1549 are both open against this file, so this change
 * is confined to `uploadAvatar` — no shared-helper extraction, no touching the
 * email-normalisation sites or the password-reset path.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'shared-test-secret';

jest.mock('../../models/User', () => ({
  findOne: jest.fn(),
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn(),
  updateLastLogin: jest.fn(),
}));
jest.mock('../../services/emailService', () => ({
  sendPasswordReset: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn(async (p) => `hashed:${p}`),
  compare: jest.fn().mockResolvedValue(true),
}));

const User = require('../../models/User');
const authController = require('../../controllers/authController');

// A 24-char hex string, so `isValidObjectId` accepts it and the findById
// fallback is actually taken — the precondition for the bug.
const OBJECT_ID = '507f1f77bcf86cd799439011';
const BUSINESS_ID = 'user_business_42';
const AVATAR = 'data:image/png;base64,iVBORw0KGgo=';

const makeRes = () => {
  const res = { statusCode: null, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

/** A request whose JWT carries `jwtUserId`, uploading an avatar as JSON. */
const makeReq = (jwtUserId) => ({
  user: { userId: jwtUserId, _id: jwtUserId },
  body: { avatar: AVATAR },
  params: {},
  query: {},
});

/** The filter the avatar write used, if any. */
const avatarWriteFilter = () => {
  const call = User.findOneAndUpdate.mock.calls.find(
    (c) => c[1] && 'avatarUrl' in c[1]
  );
  return call ? call[0] : null;
};

beforeEach(() => {
  jest.clearAllMocks();
  User.findOneAndUpdate.mockResolvedValue({ userId: BUSINESS_ID, avatarUrl: AVATAR });
});

describe('#1581 avatar upload writes to the user it resolved', () => {
  describe('resolved via the findById fallback (the bug)', () => {
    beforeEach(() => {
      // The JWT carries an ObjectId, so the business-id lookup misses and the
      // fallback supplies the real record — which carries a DIFFERENT userId.
      User.findOne.mockResolvedValue(null);
      User.findById.mockResolvedValue({
        _id: OBJECT_ID,
        userId: BUSINESS_ID,
        email: 'u@example.com',
      });
    });

    it('does not key the write on the raw ObjectId from the JWT', async () => {
      const req = makeReq(OBJECT_ID);
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      const filter = avatarWriteFilter();
      expect(filter).not.toBeNull();
      // The whole bug: `{ userId: '<an ObjectId>' }` matches no row.
      expect(filter.userId).not.toBe(OBJECT_ID);
      expect(filter.userId).toBe(BUSINESS_ID);
    });

    it('does not report success when the write matched no row', async () => {
      // What the store returns for a filter that matched nothing.
      User.findOneAndUpdate.mockResolvedValue(null);
      const req = makeReq(OBJECT_ID);
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      // Must not claim "Avatar updated" and echo back an image it did not save.
      expect(res.statusCode).not.toBe(200);
      expect(res.body).not.toMatchObject({ avatarUrl: AVATAR });
    });
  });

  describe('resolved by business userId (the common path)', () => {
    beforeEach(() => {
      User.findOne.mockResolvedValue({
        _id: OBJECT_ID,
        userId: BUSINESS_ID,
        email: 'u@example.com',
      });
      User.findById.mockResolvedValue(null);
    });

    it('still writes and still answers 200', async () => {
      const req = makeReq(BUSINESS_ID);
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      expect(avatarWriteFilter()).toEqual({ userId: BUSINESS_ID });
      expect(res.statusCode).toBe(200);
      expect(res.body.avatarUrl).toBe(AVATAR);
    });
  });

  describe('unchanged behaviour', () => {
    it('404s when the user cannot be resolved at all, without writing', async () => {
      User.findOne.mockResolvedValue(null);
      User.findById.mockResolvedValue(null);
      const req = makeReq(OBJECT_ID);
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      expect(res.statusCode).toBe(404);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('400s when no avatar is supplied, without resolving or writing', async () => {
      User.findOne.mockResolvedValue({ _id: OBJECT_ID, userId: BUSINESS_ID });
      const req = { user: { userId: BUSINESS_ID }, body: {}, params: {}, query: {} };
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      expect(res.statusCode).toBe(400);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('400s when the avatar exceeds the size cap, without writing', async () => {
      User.findOne.mockResolvedValue({ _id: OBJECT_ID, userId: BUSINESS_ID });
      const req = {
        user: { userId: BUSINESS_ID },
        body: { avatar: 'x'.repeat(8 * 1024 * 1024 + 1) },
        params: {},
        query: {},
      };
      const res = makeRes();

      await authController.uploadAvatar(req, res);

      expect(res.statusCode).toBe(400);
      expect(User.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  /**
   * CONTROL — the adjacent handler that was already correct. It does the same
   * two-step resolve and already keyed its write on the resolved record, which
   * is the pattern uploadAvatar now follows. Passing before and after this fix;
   * here so "the right pattern was already in this file" is a tested claim
   * rather than a comment, and so a future refactor of the shared resolve shape
   * cannot break it silently.
   */
  describe('changePassword (control — already correct)', () => {
    it('keys its write on the resolved user, not the raw ObjectId', async () => {
      User.findOne.mockResolvedValue(null);
      User.findById.mockResolvedValue({
        _id: OBJECT_ID,
        userId: BUSINESS_ID,
        password: 'hashed:old',
      });
      User.findOneAndUpdate.mockResolvedValue({ userId: BUSINESS_ID });

      const req = {
        user: { userId: OBJECT_ID, _id: OBJECT_ID },
        body: { currentPassword: 'OldPass1!', newPassword: 'NewPass1!' },
        params: {},
        query: {},
      };
      const res = makeRes();

      await authController.changePassword(req, res);

      const call = User.findOneAndUpdate.mock.calls.find(
        (c) => c[1] && 'password' in c[1]
      );
      expect(call).toBeDefined();
      expect(call[0].userId).not.toBe(OBJECT_ID);
      expect(call[0].userId).toBe(BUSINESS_ID);
    });
  });
});
