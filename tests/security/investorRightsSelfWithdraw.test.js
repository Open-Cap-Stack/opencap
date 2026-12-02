'use strict';

/**
 * `createRight` must not withdraw a single, NON-racing grant.
 *
 * The #1717 write-then-verify step re-runs `checkConflicts(newRight)` after the
 * write. By then the new row is committed, so the re-read returns it too and
 * the check compares the grant against ITSELF:
 *
 *   VETO_RIGHTS  `r.terms.vetoScope === terms.vetoScope` matches its own row,
 *                so EVERY scoped veto grant reports VETO_OVERLAP post-write.
 *   BOARD_SEAT   its own `assignedSeats` is summed in, so a grant that fills
 *                the last seat reports BOARD_SEAT_LIMIT post-write.
 *
 * That phantom conflict then goes to `_resolveConflictWinner`, which picks the
 * lowest `rightId` among ALL active rows of the type — including long-standing
 * rows that do not conflict with anything. When such a row sorts below the new
 * one, the new grant "loses" to it, deletes itself and throws, although nothing
 * was racing. With generated ids (`RIGHT-` + 8 random hex chars) that is about
 * half of all such grants for a company that already has one.
 *
 * The existing race suite cannot see this: its fixtures carry no `rightId`, so
 * they are filtered out of the winner computation. The fixtures below carry
 * `rightId`, `status` and `effectiveDate` as `createRight` writes them.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';
process.env.AINATIVE_API_TOKEN = 'test-token';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  delete: jest.fn(),
  initialize: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const InvestorRightsService = require('../../services/investorRightsService');

const service = InvestorRightsService.createRight
  ? InvestorRightsService
  : new InvestorRightsService();

const COMPANY = 'COMP-SELF';
// Generated ids are `RIGHT-` + 8 uppercase hex chars, so these two bracket
// every id `createRight` can generate: LOW always sorts first, HIGH always last.
const LOW_ID = 'RIGHT-00000000';
const HIGH_ID = 'RIGHT-ZZZZZZZZ';

function installStore({ rows = [], latencyMs = 0 } = {}) {
  const store = rows.map((r) => ({ ...r }));
  const hop = () => (latencyMs > 0
    ? new Promise((res) => setTimeout(res, Math.random() * latencyMs))
    : Promise.resolve());

  databaseAdapter.find.mockImplementation(async (_model, query = {}) => {
    await hop();
    return store.filter((row) =>
      Object.entries(query).every(([k, v]) => row[k] === v)).map((r) => ({ ...r }));
  });
  databaseAdapter.create.mockImplementation(async (_model, doc) => {
    await hop();
    const row = { ...doc, row_id: `row-${store.length + 1}` };
    store.push(row);
    return { ...row };
  });
  databaseAdapter.delete.mockImplementation(async (_model, query = {}) => {
    await hop();
    const before = store.length;
    for (let i = store.length - 1; i >= 0; i--) {
      if (Object.entries(query).every(([k, v]) => store[i][k] === v)) store.splice(i, 1);
    }
    return { deleted_count: before - store.length };
  });
  return store;
}

/** A row as `createRight` stores it. */
const existingRow = (rightId, rightType, terms, effectiveDate = new Date('2024-03-01')) => ({
  rightId,
  companyId: COMPANY,
  investorId: `inv-${rightId}`,
  rightType,
  status: 'ACTIVE',
  effectiveDate,
  terms,
  description: 'pre-existing',
  auditLog: [{ action: 'CREATED', userId: 'user-0', timestamp: effectiveDate }],
});

const vetoGrant = (investorId, vetoScope) => ({
  companyId: COMPANY,
  investorId,
  rightType: 'VETO_RIGHTS',
  terms: { vetoScope },
  description: `veto ${vetoScope}`,
});

const seatGrant = (investorId, assignedSeats, totalSeats) => ({
  companyId: COMPANY,
  investorId,
  rightType: 'BOARD_SEAT',
  terms: { assignedSeats, totalSeats },
  description: 'board seat',
});

const active = (store, type) => store.filter((r) => r.rightType === type && r.status === 'ACTIVE');
const seatsIn = (store) => active(store, 'BOARD_SEAT')
  .reduce((s, r) => s + (r.terms?.assignedSeats || 0), 0);

describe('createRight does not withdraw a non-racing grant', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('VETO_RIGHTS', () => {
    it('keeps a non-overlapping veto when an older veto has a LOWER rightId', async () => {
      const store = installStore({ rows: [existingRow(LOW_ID, 'VETO_RIGHTS', { vetoScope: 'NEW_DEBT' })] });

      const created = await service.createRight(vetoGrant('inv-new', 'EQUITY_ISSUANCE'), 'user-1');

      expect(created.rightId).toBeDefined();
      expect(active(store, 'VETO_RIGHTS').map((r) => r.rightId).sort())
        .toEqual([LOW_ID, created.rightId].sort());
      expect(databaseAdapter.delete).not.toHaveBeenCalled();
    });

    it('keeps a non-overlapping veto when an older veto has a HIGHER rightId (control)', async () => {
      const store = installStore({ rows: [existingRow(HIGH_ID, 'VETO_RIGHTS', { vetoScope: 'NEW_DEBT' })] });

      const created = await service.createRight(vetoGrant('inv-new', 'EQUITY_ISSUANCE'), 'user-1');

      expect(active(store, 'VETO_RIGHTS')).toHaveLength(2);
      expect(created.rightId).toBeDefined();
    });

    it('never withdraws a pre-existing veto, even one with a later effectiveDate', async () => {
      // effectiveDate is caller-supplied; a right agreed today but effective
      // next year is a normal pre-existing row, not a racer.
      const future = existingRow(HIGH_ID, 'VETO_RIGHTS', { vetoScope: 'NEW_DEBT' }, new Date('2030-01-01'));
      const store = installStore({ rows: [future] });

      await service.createRight(vetoGrant('inv-new', 'EQUITY_ISSUANCE'), 'user-1');

      expect(store.find((r) => r.rightId === HIGH_ID)).toBeTruthy();
      expect(active(store, 'VETO_RIGHTS')).toHaveLength(2);
    });

    it('still refuses a genuinely overlapping veto, and stores nothing', async () => {
      const store = installStore({ rows: [existingRow(LOW_ID, 'VETO_RIGHTS', { vetoScope: 'NEW_DEBT' })] });

      await expect(service.createRight(vetoGrant('inv-new', 'NEW_DEBT'), 'user-1'))
        .rejects.toThrow(/Right conflict detected/);
      expect(active(store, 'VETO_RIGHTS').map((r) => r.rightId)).toEqual([LOW_ID]);
    });
  });

  describe('BOARD_SEAT', () => {
    it('keeps a grant that fills the LAST seat when an older seat has a lower rightId', async () => {
      // 3-seat board, 1 assigned: 2 more seats is exactly full, not over.
      const store = installStore({ rows: [existingRow(LOW_ID, 'BOARD_SEAT', { assignedSeats: 1, totalSeats: 3 })] });

      const created = await service.createRight(seatGrant('inv-new', 2, 3), 'user-1');

      expect(created.rightId).toBeDefined();
      expect(seatsIn(store)).toBe(3);
      expect(databaseAdapter.delete).not.toHaveBeenCalled();
    });

    it('keeps a grant that leaves seats free (control)', async () => {
      const store = installStore({ rows: [existingRow(LOW_ID, 'BOARD_SEAT', { assignedSeats: 1, totalSeats: 3 })] });

      await service.createRight(seatGrant('inv-new', 1, 3), 'user-1');

      expect(seatsIn(store)).toBe(2);
    });

    it.each([
      ['lower', LOW_ID],
      ['higher', HIGH_ID],
    ])('refuses a grant that would over-assign seats, whatever the older row\'s id (%s)', async (_l, id) => {
      // 2 of 3 assigned, asking for 2 more. Whether this was refused used to
      // depend on which rightId sorted first.
      const store = installStore({ rows: [existingRow(id, 'BOARD_SEAT', { assignedSeats: 2, totalSeats: 3 })] });

      await expect(service.createRight(seatGrant('inv-new', 2, 3), 'user-1'))
        .rejects.toThrow(/Right conflict detected/);
      expect(active(store, 'BOARD_SEAT').map((r) => r.rightId)).toEqual([id]);
    });
  });

  describe('racers are judged against each other, not against unrelated older rows', () => {
    it('one of two concurrent overlapping vetoes survives despite a lower-id unrelated veto', async () => {
      // Both racers ask for NEW_DEBT; the pre-existing row is EQUITY_ISSUANCE,
      // so it conflicts with neither and must not be able to "win" the race
      // and make both racers withdraw.
      let noneAccepted = 0;
      let bothStored = 0;
      for (let i = 0; i < 40; i++) {
        const store = installStore({
          latencyMs: 4,
          rows: [existingRow(LOW_ID, 'VETO_RIGHTS', { vetoScope: 'EQUITY_ISSUANCE' })],
        });
        const results = await Promise.allSettled([
          service.createRight(vetoGrant('inv-a', 'NEW_DEBT'), 'user-a'),
          service.createRight(vetoGrant('inv-b', 'NEW_DEBT'), 'user-b'),
        ]);
        if (results.every((r) => r.status === 'rejected')) noneAccepted++;
        const debt = active(store, 'VETO_RIGHTS').filter((r) => r.terms.vetoScope === 'NEW_DEBT');
        if (debt.length > 1) bothStored++;
        expect(store.find((r) => r.rightId === LOW_ID)).toBeTruthy();
      }
      expect(bothStored).toBe(0);
      expect(noneAccepted).toBe(0);
    });
  });
});
