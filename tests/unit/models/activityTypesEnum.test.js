/**
 * Activity.activityTypes enum broadening (Issue #2229)
 *
 * Uses the REAL model (base create mocked away) to assert that:
 *   - the broadened activityTypes are present on the enum
 *   - Activity.create accepts a broadened activityType (does NOT throw)
 *   - Activity.create still throws on an unknown activityType
 *   - the model still mints activityId + timestamp
 */

// Mock the ZeroDB-backed base model so no network/db is touched; keep the real
// Activity wrapper (validation + activityId/timestamp minting) under test.
jest.mock('../../../models/base/ZeroDBModel', () => ({
  createModel: () => ({
    create: jest.fn(async (data) => ({ ...data })),
    find: jest.fn(),
    findOne: jest.fn(),
    findById: jest.fn(),
    updateOne: jest.fn(),
    updateMany: jest.fn(),
    deleteOne: jest.fn(),
    deleteMany: jest.fn(),
    findOneAndUpdate: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    findOneAndDelete: jest.fn(),
    findByIdAndDelete: jest.fn(),
    exists: jest.fn(),
    distinct: jest.fn(),
    aggregate: jest.fn(),
    count: jest.fn(),
  }),
}));

const Activity = require('../../../models/Activity');

const BROADENED_TYPES = [
  'StakeholderCreated',
  'StakeholderDeleted',
  'ShareClassUpdate',
  'SecurityIssued',
  'FundraisingRoundUpdate',
  'BoardMeetingUpdate',
  'BoardMemberUpdate',
  'ResolutionUpdate',
  'ValuationRequested',
  'SAFEUpdate',
  'DataRoomUpdate',
  'AssetUpdate',
  'DocumentDeleted',
];

const ORIGINAL_TYPES = [
  'DocumentUpload',
  'StakeholderUpdate',
  'FinancialReportCreated',
  'UserLogin',
  'SystemUpdate',
];

describe('Activity.activityTypes enum (Issue #2229)', () => {
  it('retains the original 5 activity types', () => {
    ORIGINAL_TYPES.forEach((t) => expect(Activity.activityTypes).toContain(t));
  });

  it('includes every broadened activity type', () => {
    BROADENED_TYPES.forEach((t) => expect(Activity.activityTypes).toContain(t));
  });

  it('accepts a broadened activityType and mints activityId + timestamp', async () => {
    const created = await Activity.create({
      activityType: 'SecurityIssued',
      userInvolved: 'user-1',
      changesMade: 'Issued security',
    });

    expect(created.activityType).toBe('SecurityIssued');
    expect(created.activityId).toMatch(/^activity_/);
    expect(created.timestamp).toBeTruthy();
  });

  it('still throws on an unknown activityType', async () => {
    await expect(
      Activity.create({
        activityType: 'DefinitelyNotAType',
        userInvolved: 'user-1',
      })
    ).rejects.toThrow(/Invalid activity type/);
  });
});
