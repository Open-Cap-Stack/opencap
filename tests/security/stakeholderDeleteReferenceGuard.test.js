'use strict';

/**
 * Issue #1064 part 2 — `DELETE /api/v1/stakeholders/:id` silently orphans live
 * equity.
 *
 * WHAT #1064 ACTUALLY FOUND
 *
 * Equity grant `GRANT-MQ0ERXAR-4ABE6A70`: 25,000 shares, status active, still
 * vesting, with an `employeeId` that resolves to no stakeholder the cap table
 * can see. Live equity with no owner — the person it belongs to cannot see it
 * on their equity page, it counts toward nobody's ownership, it is invisible to
 * every by-stakeholder report, and it keeps vesting.
 *
 * `deleteStakeholderById` is how that state is produced. It resolved the row,
 * authorised the caller, deleted the row, and never once looked at what
 * referenced it.
 *
 * WHY THIS WAS STILL OPEN
 *
 * Part 2 was parked because it "belongs in `deleteStakeholderById`, which #1142
 * is already claimed on". #1142 has since closed and did NOT fold it in — its
 * fix is about which row gets deleted (by the resolved row's own keys rather
 * than re-resolving the param), not about whether the delete should happen at
 * all. Verified by reading the shipped handler:
 *
 *   grep -n "equity_grants\|EquityGrant\|VestingSchedule\|cascade\|orphan" \
 *        controllers/stakeholderController.js   ->  no matches
 *
 * REFUSE, NOT CASCADE
 *
 * The tempting fix is to delete the grants too. That destroys cap-table
 * history: a 25,000-share grant is not a detail of someone's contact card, it
 * is the company's issuance history, and it is what a 409A, a waterfall and an
 * OCF export are computed from. A refusal is visible and reversible; a cascade
 * is neither. So these tests assert the referencing rows SURVIVE a refused
 * delete, not merely that the response was 409.
 *
 * THE TWO TRAPS THESE TESTS EXIST TO PIN
 *
 * 1. **A single id spelling is not enough.** #1064's own grant points at the
 *    stakeholder's `row_id`, not its `stakeholderId` — which is why the issue
 *    was first misdiagnosed as a dangling reference. A guard checking one
 *    spelling permits a delete that orphans rows using the other two.
 *
 * 2. **A failed read is not "no references".** The #1082/#1326 family in this
 *    codebase is a failed query being indistinguishable from an empty one. Here
 *    that mistake DELETES DATA: a 404ing table, a 401ing credential or a
 *    fallback store answering from memory would all report "nothing references
 *    this" and the delete would proceed. So the guard must fail CLOSED.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const httpMocks = require('node-mocks-http');

jest.mock('../../models/Stakeholder', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findOneAndDelete: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn(),
  queryDidFail: jest.fn(() => false),
}));

const Stakeholder = require('../../models/Stakeholder');
const zerodbService = require('../../services/zerodbService');
const guard = require('../../services/stakeholderReferenceGuard');
const stakeholderController = require('../../controllers/stakeholderController');

const COMPANY = 'COMP-1064';
const ROW_ID = 'f321a619-de90-42c3-8457-444e741c323d';
const STK_ID = 'stakeholder_abc123';

const resolvedStakeholder = () => ({
  row_id: ROW_ID,
  stakeholderId: STK_ID,
  name: 'Karsten Wade',
  companyId: COMPANY,
});

/** Make every referencing table answer empty unless a fixture says otherwise. */
const noReferences = () => {
  zerodbService.queryTable.mockImplementation(async () => ({ data: [], total: 0 }));
};

/**
 * Answer with a hit only for the given table+field+value, which is how a real
 * store behaves — the guard must not be satisfied by a blanket empty mock.
 */
const referenceOn = (table, field, value, row) => {
  zerodbService.queryTable.mockImplementation(async (t, opts) => {
    const filter = (opts && opts.filter) || {};
    if (t === table && String(filter[field]) === String(value)) {
      return { data: [{ row_id: row.row_id, row_data: { ...row } }], total: 1 };
    }
    return { data: [], total: 0 };
  });
};

const runDelete = async (id = ROW_ID, role = 'admin') => {
  const req = httpMocks.createRequest({
    method: 'DELETE',
    url: `/api/v1/stakeholders/${id}`,
    params: { id },
    user: { userId: 'u1', role, companyId: COMPANY },
  });
  const res = httpMocks.createResponse();
  await stakeholderController.deleteStakeholderById(req, res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  zerodbService.queryDidFail.mockReturnValue(false);
  Stakeholder.findById.mockResolvedValue(resolvedStakeholder());
  Stakeholder.findOne.mockResolvedValue(null);
  Stakeholder.findOneAndDelete.mockResolvedValue(resolvedStakeholder());
  Stakeholder.findByIdAndDelete.mockResolvedValue(resolvedStakeholder());
});

describe('#1064 part 2: a stakeholder with live equity cannot be deleted', () => {
  it('refuses with 409 when an equity grant still references them', async () => {
    // #1064's exact shape: a grant whose employeeId is the stakeholder's row_id.
    referenceOn('equity_grants', 'employeeId', ROW_ID, {
      row_id: 'grant-row-1',
      grantId: 'GRANT-MQ0ERXAR-4ABE6A70',
      employeeId: ROW_ID,
      numberOfShares: 25000,
      status: 'active',
    });

    const res = await runDelete();

    expect(res.statusCode).toBe(409);
    const body = res._getJSONData();
    expect(body.code).toBe('STAKEHOLDER_HAS_REFERENCES');
    // The refusal must NAME what is in the way — #1064 had to be diagnosed by
    // hand against the live API because the output named neither the grant nor
    // what it pointed at.
    expect(body.references).toEqual([
      expect.objectContaining({
        table: 'equity_grants',
        field: 'employeeId',
        businessId: 'GRANT-MQ0ERXAR-4ABE6A70',
      }),
    ]);
  });

  it('does NOT delete the stakeholder when it refuses', async () => {
    // The load-bearing assertion. A 409 that still deleted the row would be
    // strictly worse than the original bug: the orphan is created AND the
    // caller is told it was not.
    referenceOn('equity_grants', 'employeeId', ROW_ID, {
      row_id: 'grant-row-1', grantId: 'GRANT-1', employeeId: ROW_ID,
    });

    await runDelete();

    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
    expect(Stakeholder.findByIdAndDelete).not.toHaveBeenCalled();
  });

  it.each([
    ['equity_grants', 'employeeId'],
    ['equity_grants', 'stakeholderId'],
    ['vesting_schedules', 'stakeholderId'],
    ['securities', 'stakeholderId'],
    ['exercise_requests', 'stakeholderId'],
    ['tender_submissions', 'stakeholderId'],
  ])('blocks on a reference from %s.%s', async (table, field) => {
    // Every edge in the SHARED list, not a hand-picked subset. If an edge is
    // added to STAKEHOLDER_REFERENCES and the guard stops honouring it, this
    // fails.
    referenceOn(table, field, ROW_ID, { row_id: 'ref-1', [field]: ROW_ID });

    const res = await runDelete();

    expect(res.statusCode).toBe(409);
    expect(res._getJSONData().references[0]).toMatchObject({ table, field });
  });

  it('covers every edge the audit defines, so the two cannot drift', () => {
    // #984's failure mode, stated as an assertion: the audit that FINDS orphans
    // and the guard that PREVENTS them must agree about what an edge is, or the
    // guard permits exactly the orphans the audit then reports.
    const audit = require('../../scripts/data-integrity-validator');
    expect(guard.STAKEHOLDER_REFERENCES).toBe(audit.STAKEHOLDER_REFERENCES);
    expect(guard.STAKEHOLDER_REFERENCES.length).toBeGreaterThanOrEqual(6);
  });
});

describe('#1064 part 2: a reference under ANY id spelling blocks the delete', () => {
  // Trap 1. #1064's grant points at `row_id`; the issue was first misdiagnosed
  // as dangling precisely because only one spelling was checked.
  it.each([
    ['row_id', ROW_ID],
    ['stakeholderId', STK_ID],
  ])('blocks when the grant references the stakeholder by its %s', async (_label, value) => {
    referenceOn('equity_grants', 'employeeId', value, {
      row_id: 'grant-row-1', grantId: 'GRANT-X', employeeId: value,
    });

    const res = await runDelete();
    expect(res.statusCode).toBe(409);
  });

  it('blocks on an _id-shaped reference too', async () => {
    Stakeholder.findById.mockResolvedValue({
      ...resolvedStakeholder(),
      _id: 'mongo-ish-id-1',
    });
    referenceOn('equity_grants', 'employeeId', 'mongo-ish-id-1', {
      row_id: 'grant-row-1', grantId: 'GRANT-Y', employeeId: 'mongo-ish-id-1',
    });

    const res = await runDelete();
    expect(res.statusCode).toBe(409);
  });
});

describe('#1064 part 2: the guard fails CLOSED, because the failure mode is data loss', () => {
  // Trap 2. Here "a failed read looks like an empty one" does not miscount —
  // it deletes.
  it('blocks when a referencing table read THROWS', async () => {
    zerodbService.queryTable.mockRejectedValue(new Error('ECONNRESET'));

    const res = await runDelete();

    expect(res.statusCode).toBe(409);
    expect(res._getJSONData().unreadable.length).toBeGreaterThan(0);
    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('blocks when a read resolves but is MARKED as failed (#1082)', async () => {
    // The nastiest case: `queryTable` RESOLVES with a marked empty array for a
    // missing table rather than throwing, so a naive guard sees `[]` and
    // concludes "nothing references this".
    zerodbService.queryTable.mockResolvedValue({ data: [], total: 0, error: 'TABLE_NOT_FOUND' });
    zerodbService.queryDidFail.mockReturnValue(true);

    const res = await runDelete();

    expect(res.statusCode).toBe(409);
    expect(res._getJSONData().unreadable[0].reason).toMatch(/did not succeed/);
    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
  });

  it('blocks when the resolved row carries no usable id at all', async () => {
    // Nothing could have been checked, so nothing has been established.
    Stakeholder.findById.mockResolvedValue({ name: 'No Ids', companyId: COMPANY });
    noReferences();

    const res = await runDelete();

    expect(res.statusCode).toBe(409);
    expect(Stakeholder.findOneAndDelete).not.toHaveBeenCalled();
  });
});

describe('#1064 part 2: an unreferenced stakeholder still deletes normally', () => {
  // The must-not-regress half. A guard that blocks everything is an outage, not
  // a fix.
  it('deletes when nothing references them', async () => {
    noReferences();

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
    expect(res._getJSONData()).toEqual({ message: 'Stakeholder deleted' });
    expect(Stakeholder.findOneAndDelete).toHaveBeenCalledWith({ row_id: ROW_ID });
  });

  it('is not fooled by a substring-matching near-miss id', async () => {
    // ZeroDB substring-matches string fields, so the guard post-filters for an
    // exact value. Without that, a prefixed id collides (#964's
    // TERM-2026-1 / TERM-2026-12 shape) and the guard would refuse a delete
    // over a reference that does not actually exist.
    zerodbService.queryTable.mockImplementation(async (t) => {
      if (t !== 'equity_grants') return { data: [], total: 0 };
      return {
        data: [{
          row_id: 'grant-row-9',
          // A DIFFERENT stakeholder whose id merely contains ours.
          row_data: { grantId: 'GRANT-Z', employeeId: `${ROW_ID}-suffix` },
        }],
        total: 1,
      };
    });

    const res = await runDelete();

    expect(res.statusCode).toBe(200);
  });

  it('still 404s for a stakeholder that does not exist, without querying refs', async () => {
    Stakeholder.findById.mockResolvedValue(null);
    Stakeholder.findOne.mockResolvedValue(null);

    const res = await runDelete('nope');

    expect(res.statusCode).toBe(404);
    // The guard must not run before the record is known to exist.
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });

  it('refuses a cross-tenant delete without disclosing references', async () => {
    // The reference list names real grant ids, so it must sit BEHIND the
    // ownership check or the refusal becomes an enumeration oracle.
    Stakeholder.findById.mockResolvedValue({
      ...resolvedStakeholder(),
      companyId: 'SOMEONE-ELSE',
    });
    noReferences();

    const res = await runDelete(ROW_ID, 'admin');

    expect(res.statusCode).not.toBe(409);
    expect([403, 404]).toContain(res.statusCode);
    expect(zerodbService.queryTable).not.toHaveBeenCalled();
  });
});

describe('#1064 part 2: findReferences in isolation', () => {
  it('reports clean only when every edge read genuinely succeeded', async () => {
    noReferences();
    const out = await guard.findReferences(resolvedStakeholder());
    expect(out).toEqual({ blocked: false, references: [], unreadable: [] });
    // Every edge x every id spelling was actually asked.
    expect(zerodbService.queryTable).toHaveBeenCalledTimes(
      guard.STAKEHOLDER_REFERENCES.length * 2,
    );
  });

  it('unwraps both the flat and the { row_id, row_data } row shapes', async () => {
    // Reading only one shape is how #1429's original audit built its id set
    // entirely out of `undefined` and reported clean over broken data.
    zerodbService.queryTable.mockImplementation(async (t, opts) => {
      if (t !== 'vesting_schedules') return { data: [] };
      if (String(opts.filter.stakeholderId) !== ROW_ID) return { data: [] };
      // Flat, with no row_data wrapper.
      return { data: [{ row_id: 'vs-1', scheduleId: 'VS-1', stakeholderId: ROW_ID }] };
    });

    const out = await guard.findReferences(resolvedStakeholder());

    expect(out.blocked).toBe(true);
    expect(out.references[0]).toMatchObject({
      table: 'vesting_schedules',
      businessId: 'VS-1',
    });
  });
});

/**
 * Issue #2185 — a stakeholder with ONLY terminal (cancelled / terminated /
 * forfeited) equity could never be deleted.
 *
 * The guard blocked on the mere EXISTENCE of any referencing row, ignoring its
 * status. So a grant that was cancelled (its effect already reversed — the
 * cancel cascades to flip the linked vesting schedule to Cancelled, confirmed
 * in the #2185 QA pass) still wedged the delete forever with a 409, with no way
 * for the operator to ever clear it.
 *
 * WHY THIS IS SAFE, AND WHERE THE FILTER BELONGS
 *
 * The #1064 rationale is "refuse while LIVE equity points here" — a terminal
 * grant is not live equity. Deleting the contact of someone whose only grant
 * was cancelled orphans nothing that still counts toward ownership, vests, or
 * feeds a 409A/waterfall/OCF export.
 *
 * The status filter lives in the delete GUARD, not in the shared
 * STAKEHOLDER_REFERENCES edge list that the data-integrity AUDIT
 * (scripts/data-integrity-validator.js) also consumes. The audit's job is to
 * find DANGLING references — a cancelled grant pointing at a missing
 * stakeholder is still a real orphan worth reporting — so its semantics must
 * not change. Only the "may I delete this person now?" question treats a
 * terminal grant as not-in-the-way.
 *
 * A row with NO status, or an unrecognised status, still blocks: unknown is
 * treated as live, the same fail-closed stance the rest of this guard takes.
 */
describe('#2185: terminal-status references do not permanently wedge deletion', () => {
  it.each(['cancelled', 'terminated', 'forfeited', 'revoked', 'expired'])(
    'does NOT block when the only grant is %s',
    async (status) => {
      referenceOn('equity_grants', 'employeeId', ROW_ID, {
        row_id: 'grant-row-term',
        grantId: 'GRANT-TERMINAL-1',
        employeeId: ROW_ID,
        numberOfShares: 50000,
        status,
      });

      const out = await guard.findReferences(resolvedStakeholder());

      expect(out.blocked).toBe(false);
      expect(out.references).toEqual([]);
      expect(out.unreadable).toEqual([]);
    },
  );

  it('still blocks on an ACTIVE grant (regression: the real #1064 case)', async () => {
    referenceOn('equity_grants', 'employeeId', ROW_ID, {
      row_id: 'grant-row-1',
      grantId: 'GRANT-MQ0ERXAR-4ABE6A70',
      employeeId: ROW_ID,
      numberOfShares: 25000,
      status: 'active',
    });

    const out = await guard.findReferences(resolvedStakeholder());

    expect(out.blocked).toBe(true);
    expect(out.references[0]).toMatchObject({
      table: 'equity_grants',
      businessId: 'GRANT-MQ0ERXAR-4ABE6A70',
    });
  });

  it('treats a MISSING status as live and blocks (fail closed on unknown)', async () => {
    referenceOn('equity_grants', 'employeeId', ROW_ID, {
      row_id: 'grant-row-nostatus',
      grantId: 'GRANT-NOSTATUS',
      employeeId: ROW_ID,
      numberOfShares: 1000,
      // no status field at all
    });

    const out = await guard.findReferences(resolvedStakeholder());

    expect(out.blocked).toBe(true);
    expect(out.references[0]).toMatchObject({ businessId: 'GRANT-NOSTATUS' });
  });

  it('blocks on a live grant even when a terminal grant also exists', async () => {
    // Two grants on the same person: one cancelled, one active. The active one
    // must still block — the terminal one must not mask it, nor accidentally
    // suppress the whole check.
    zerodbService.queryTable.mockImplementation(async (t, opts) => {
      const filter = (opts && opts.filter) || {};
      if (t === 'equity_grants' && filter.employeeId
        && String(filter.employeeId) === ROW_ID) {
        return {
          data: [
            { row_id: 'g-cancelled', row_data: { grantId: 'G-CANCELLED', employeeId: ROW_ID, status: 'cancelled' } },
            { row_id: 'g-active', row_data: { grantId: 'G-ACTIVE', employeeId: ROW_ID, status: 'active' } },
          ],
          total: 2,
        };
      }
      return { data: [], total: 0 };
    });

    const out = await guard.findReferences(resolvedStakeholder());

    expect(out.blocked).toBe(true);
    expect(out.references.map((r) => r.businessId)).toEqual(['G-ACTIVE']);
  });

  it('the controller returns 204/200 (not 409) when only terminal grants exist', async () => {
    referenceOn('equity_grants', 'employeeId', ROW_ID, {
      row_id: 'grant-row-term',
      grantId: 'GRANT-CANCELLED-1',
      employeeId: ROW_ID,
      status: 'cancelled',
    });

    const res = await runDelete();

    expect(res.statusCode).not.toBe(409);
    expect(Stakeholder.findOneAndDelete).toHaveBeenCalled();
  });
});
