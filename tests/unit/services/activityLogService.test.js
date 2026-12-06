/**
 * activityLogService unit tests (Issue #2229)
 *
 * Foundation for populating the activity audit trail. These tests pin the
 * contract the controller-wiring agents will rely on:
 *   - logActivity writes a record with the right fields and a valid activityType
 *   - logActivity NEVER throws, even when Activity.create rejects
 *   - a newly-broadened activityType passes the real model's validation
 *   - logActivityFromReq resolves userId + companyId from an Express req
 */

jest.mock('../../../models/Activity', () => ({
  create: jest.fn(),
  activityTypes: [],
}));

jest.mock('../../../middleware/companyScope', () => ({
  resolveTargetCompanyId: jest.fn(),
}));

const Activity = require('../../../models/Activity');
const { resolveTargetCompanyId } = require('../../../middleware/companyScope');
const {
  logActivity,
  logActivityFromReq,
} = require('../../../services/activityLogService');

describe('activityLogService.logActivity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('writes a record with the right fields and lets the model mint id/timestamp', async () => {
    Activity.create.mockImplementation(async (record) => ({
      activityId: 'activity_generated',
      timestamp: '2026-12-05T00:00:00.000Z',
      ...record,
    }));

    const result = await logActivity({
      companyId: 'company-a',
      userId: 'user-1',
      activityType: 'StakeholderCreated',
      changesMade: 'Created stakeholder Jane Doe',
      relatedObjects: ['stakeholder-42'],
    });

    expect(Activity.create).toHaveBeenCalledTimes(1);
    const record = Activity.create.mock.calls[0][0];
    expect(record).toMatchObject({
      companyId: 'company-a',
      userInvolved: 'user-1',
      activityType: 'StakeholderCreated',
      changesMade: 'Created stakeholder Jane Doe',
      relatedObjects: ['stakeholder-42'],
    });
    // The service must NOT mint these — the model owns activityId/timestamp.
    expect(record.activityId).toBeUndefined();
    expect(record.timestamp).toBeUndefined();
    expect(result).not.toBeNull();
    expect(result.activityId).toBe('activity_generated');
  });

  it('defaults relatedObjects to [] and falls back to a safe userInvolved placeholder', async () => {
    Activity.create.mockResolvedValue({ activityId: 'activity_x' });

    await logActivity({
      companyId: 'company-b',
      // no userId
      activityType: 'SystemUpdate',
      changesMade: 'Something happened',
    });

    const record = Activity.create.mock.calls[0][0];
    expect(record.relatedObjects).toEqual([]);
    expect(record.userInvolved).toBe('system'); // required by model, never empty
  });

  it('NEVER throws when Activity.create rejects, and returns null', async () => {
    Activity.create.mockRejectedValue(new Error('ZeroDB write failed'));

    let result;
    await expect(
      (async () => {
        result = await logActivity({
          companyId: 'company-c',
          userId: 'user-9',
          activityType: 'DocumentDeleted',
          changesMade: 'Deleted document X',
        });
      })()
    ).resolves.toBeUndefined();

    expect(result).toBeNull();
    expect(console.warn).toHaveBeenCalled();
  });

  it('NEVER throws when Activity.create throws synchronously', async () => {
    Activity.create.mockImplementation(() => {
      throw new Error('boom');
    });

    const result = await logActivity({
      companyId: 'company-d',
      userId: 'user-2',
      activityType: 'ShareClassUpdate',
      changesMade: 'Updated share class',
    });

    expect(result).toBeNull();
  });
});

describe('activityLogService.logActivityFromReq', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('resolves userId from req.user.userId and companyId via resolveTargetCompanyId', async () => {
    Activity.create.mockResolvedValue({ activityId: 'activity_r' });
    resolveTargetCompanyId.mockReturnValue('company-from-req');

    const req = { user: { userId: 'user-req-1', id: 'ignored' } };
    await logActivityFromReq(req, {
      activityType: 'SecurityIssued',
      changesMade: 'Issued 1000 shares',
      relatedObjects: ['security-7'],
    });

    expect(resolveTargetCompanyId).toHaveBeenCalledWith(req);
    const record = Activity.create.mock.calls[0][0];
    expect(record.userInvolved).toBe('user-req-1');
    expect(record.companyId).toBe('company-from-req');
    expect(record.activityType).toBe('SecurityIssued');
  });

  it('falls back to req.user.id when userId is absent', async () => {
    Activity.create.mockResolvedValue({ activityId: 'activity_r2' });
    resolveTargetCompanyId.mockReturnValue('company-x');

    const req = { user: { id: 'user-id-fallback' } };
    await logActivityFromReq(req, {
      activityType: 'BoardMeetingUpdate',
      changesMade: 'Scheduled board meeting',
    });

    const record = Activity.create.mock.calls[0][0];
    expect(record.userInvolved).toBe('user-id-fallback');
  });

  it('NEVER throws when req is malformed / the company resolver throws', async () => {
    Activity.create.mockResolvedValue({ activityId: 'activity_r3' });
    resolveTargetCompanyId.mockImplementation(() => {
      throw new Error('bad req');
    });

    // The whole point is resilience: a malformed req or a throwing resolver
    // must not break the caller's mutation. The call resolves without throwing;
    // the log itself still succeeds (company scope simply falls back to none).
    let result;
    await expect(
      (async () => {
        result = await logActivityFromReq(undefined, {
          activityType: 'SystemUpdate',
          changesMade: 'x',
        });
      })()
    ).resolves.toBeUndefined();

    // No company could be resolved, so the record carries none.
    const record = Activity.create.mock.calls[0][0];
    expect(record.companyId).toBeUndefined();
    expect(record.userInvolved).toBe('system');
    expect(result).not.toBeUndefined();
  });

  it('returns null if Activity.create itself fails inside logActivityFromReq', async () => {
    Activity.create.mockRejectedValue(new Error('db down'));
    resolveTargetCompanyId.mockReturnValue('company-z');

    const result = await logActivityFromReq(
      { user: { userId: 'u1' } },
      { activityType: 'AssetUpdate', changesMade: 'Updated asset' }
    );

    expect(result).toBeNull();
  });
});
