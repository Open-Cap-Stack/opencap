'use strict';

/**
 * Issue #1875 — the cap-table and stakeholder exports must read the field names
 * a Stakeholder row ACTUALLY carries, and must add rather than concatenate.
 *
 * THE BUG
 *
 * `controllers/exportController.js` read `sharesHeld`, `currentSharesHeld`,
 * `fullyDilutedShares`, `vestedShares`, `unvestedShares` and `equityValue`.
 * `models/Stakeholder.js` declares NONE of them. Its 41 declared keys carry
 * `totalGrantedShares`, `totalVestedShares`, `totalUnvestedShares` and
 * `totalEquityValue`.
 *
 * The aliases are real, but only for the duration of one HTTP response:
 * `normalizeForDisplay` (controllers/stakeholderController.js:47-56) assigns
 * `sharesHeld`/`sharesOwned`/`shares`/`issuedShares` onto a `{ ...stakeholder }`
 * COPY, which is never persisted. It is the only assignment to `sharesHeld`
 * anywhere in controllers/, services/, models/ or utils/.
 *
 * These exporters query the adapter directly and never pass rows through that
 * transform, so a real row matched none of the names. Measured before the fix,
 * on rows using only declared names:
 *
 *   TRUE totals: 1000000 shares
 *   totalShares = 0, fullyDilutedTotal = 0
 *   Alice: shares=0 ownership%=0.00 fd%=0.00
 *   Bob:   shares=0 ownership%=0.00 fd%=0.00
 *
 * Six of /exports/cap-table's eight columns and five of
 * /exports/stakeholders' ten were structurally zero for every row of every
 * tenant — while `name`, `email`, `role` and `status` populated correctly,
 * which is exactly what let a zeroed cap table pass a glance. Same
 * information-loss class as #1533 (OCF export reporting a super-voting class
 * as 1 vote/share).
 *
 * AND THE SECOND HALF, WHICH IS WHY THE NAME FIX ALONE WOULD BE WORSE
 *
 * `totalGrantedShares` is declared `type: 'number'`, and per #1784/#1220
 * ZeroDB returns declared-numeric fields as STRINGS. So
 * `sum + row.totalGrantedShares` CONCATENATES:
 *
 *   0 + "600000" + "400000"  ->  "0600000400000"
 *
 * Correcting the names without routing through `utils/numericField` would turn
 * a zeroed export into a garbage-number export — strictly worse, because a
 * zero at least reads as an absence. Both halves are asserted here, and the
 * string case is asserted on its own so a future revert of the coercion alone
 * cannot pass.
 *
 * THE SHARE CLASS COLUMN
 *
 * Separately always empty, for an unrelated reason: the lookup joined
 * `stakeholder.shareClassId` (a field Stakeholder does not declare) against a
 * map keyed by ZeroDB row id. Two identifier spaces, neither of which the
 * other side held. The real relationship is on
 * `models/SecurityIssuance.js:91-92`, which carries both `shareClassId` and
 * `stakeholderId`, and the map is now keyed on `ShareClass.shareClassId` —
 * the same business id `services/ocfExportService.js:101` emits.
 */

const databaseAdapter = require('../../services/databaseAdapter');

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
}));

const { exportCapTable, exportStakeholders } = require('../../controllers/exportController');

function mockRes() {
  return {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    setHeader: jest.fn(),
  };
}

function mockReq(overrides = {}) {
  return { user: { companyId: 'COMP-X' }, query: { format: 'csv' }, ...overrides };
}

/** Rows carrying ONLY names models/Stakeholder.js declares. */
function declaredNameStakeholders() {
  return [
    {
      row_id: 'row-a', stakeholderId: 'sh-alice', companyId: 'COMP-X',
      name: 'Alice', email: 'alice@x.com', role: 'founder', type: 'individual', status: 'active',
      totalGrantedShares: 600000, totalVestedShares: 300000,
      totalUnvestedShares: 300000, totalEquityValue: 750000,
    },
    {
      row_id: 'row-b', stakeholderId: 'sh-bob', companyId: 'COMP-X',
      name: 'Bob', email: 'bob@x.com', role: 'employee', type: 'individual', status: 'active',
      totalGrantedShares: 400000, totalVestedShares: 100000,
      totalUnvestedShares: 300000, totalEquityValue: 500000,
    },
  ];
}

/** The same rows as ZeroDB really returns them: numerics as strings (#1784). */
function stringNumericStakeholders() {
  return declaredNameStakeholders().map((s) => ({
    ...s,
    totalGrantedShares: String(s.totalGrantedShares),
    totalVestedShares: String(s.totalVestedShares),
    totalUnvestedShares: String(s.totalUnvestedShares),
    totalEquityValue: String(s.totalEquityValue),
  }));
}

function shareClassRows() {
  return [
    { row_id: 'row-sc-common', shareClassId: 'sc_common', name: 'Class A Common' },
    { row_id: 'row-sc-pref', shareClassId: 'sc_pref', name: 'Series A Preferred' },
  ];
}

function issuanceRows() {
  return [
    { issuanceId: 'i1', companyId: 'COMP-X', stakeholderId: 'sh-alice', shareClassId: 'sc_common', numberOfShares: 600000 },
    { issuanceId: 'i2', companyId: 'COMP-X', stakeholderId: 'sh-bob', shareClassId: 'sc_pref', numberOfShares: 400000 },
  ];
}

/** CSV body rows (header dropped), split into cells. */
function csvCells(res) {
  const csv = res.send.mock.calls[0][0];
  return csv.split('\n').slice(1).filter(Boolean).map((line) => line.split(','));
}

beforeEach(() => jest.clearAllMocks());

describe('#1875 exportCapTable — declared field names', () => {
  it('exports the real share count from totalGrantedShares, not 0', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce(declaredNameStakeholders())
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce(issuanceRows());

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    const cells = csvCells(res);
    // Stakeholder,Email,Role,Type,Share Class,Shares Held,Ownership %,Fully Diluted %
    expect(cells[0][5]).toBe('600000');
    expect(cells[1][5]).toBe('400000');
    // Stated explicitly: '0' is what this exported before the fix, for every
    // row of every tenant.
    expect(cells[0][5]).not.toBe('0');
    expect(cells[1][5]).not.toBe('0');
  });

  it('computes ownership percentages against a real denominator', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce(declaredNameStakeholders())
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce(issuanceRows());

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    const cells = csvCells(res);
    expect(cells[0][6]).toBe('60.00');
    expect(cells[1][6]).toBe('40.00');
    expect(cells[0][7]).toBe('60.00');
    expect(cells[1][7]).toBe('40.00');
  });

  it('ADDS string numerics rather than concatenating them (#1784)', async () => {
    // The case that makes the name fix safe. Without numericField the
    // denominator is "0600000400000" and every percentage collapses.
    databaseAdapter.find
      .mockResolvedValueOnce(stringNumericStakeholders())
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce(issuanceRows());

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    const cells = csvCells(res);
    expect(cells[0][5]).toBe('600000');
    expect(cells[0][6]).toBe('60.00');
    expect(cells[1][6]).toBe('40.00');

    const csv = res.send.mock.calls[0][0];
    expect(csv).not.toContain('0600000400000');
    expect(csv).not.toContain('NaN');
  });

  it('resolves Share Class through SecurityIssuance, not a nonexistent stakeholder field', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce(declaredNameStakeholders())
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce(issuanceRows());

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    const cells = csvCells(res);
    expect(cells[0][4]).toBe('Class A Common');
    expect(cells[1][4]).toBe('Series A Preferred');
  });

  it('lists every class a stakeholder holds, rather than one arbitrarily winning', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([declaredNameStakeholders()[0]])
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce([
        { stakeholderId: 'sh-alice', shareClassId: 'sc_pref', numberOfShares: 100000 },
        { stakeholderId: 'sh-alice', shareClassId: 'sc_common', numberOfShares: 500000 },
      ]);

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    // Sorted and joined, so the output does not depend on issuance order.
    expect(csvCells(res)[0][4]).toBe('Class A Common; Series A Preferred');
  });

  it('scopes the issuance query to the caller company, like the other two', async () => {
    // The new third query must not become an unscoped read — the #832 class.
    databaseAdapter.find
      .mockResolvedValueOnce(declaredNameStakeholders())
      .mockResolvedValueOnce(shareClassRows())
      .mockResolvedValueOnce(issuanceRows());

    await exportCapTable(mockReq(), mockRes());

    const issuanceCall = databaseAdapter.find.mock.calls.find((c) => c[0] === 'SecurityIssuance');
    expect(issuanceCall).toBeDefined();
    expect(issuanceCall[1]).toEqual({ companyId: 'COMP-X' });
    for (const call of databaseAdapter.find.mock.calls) {
      expect(call[1]).toHaveProperty('companyId', 'COMP-X');
    }
  });

  it('still honours a legacy row that genuinely carries sharesHeld', async () => {
    // The fallback exists so a row written by an importer under the old
    // spelling does not start exporting 0 because this fix landed.
    databaseAdapter.find
      .mockResolvedValueOnce([
        { stakeholderId: 'sh-l', name: 'Legacy', email: 'l@x.com', role: 'founder', sharesHeld: 1000 },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    expect(csvCells(res)[0][5]).toBe('1000');
  });

  it('prefers the declared name when a row somehow carries both', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([
        {
          stakeholderId: 'sh-both', name: 'Both', email: 'b@x.com', role: 'founder',
          totalGrantedShares: 900, sharesHeld: 111,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    expect(csvCells(res)[0][5]).toBe('900');
  });

  it('treats a stored 0 as zero rather than falling through to another alias', async () => {
    // `numericField(a) || numericField(b)` would read 111 here. On a cap table
    // "holds zero shares" and "field absent" are different facts.
    databaseAdapter.find
      .mockResolvedValueOnce([
        {
          stakeholderId: 'sh-zero', name: 'Zero', email: 'z@x.com', role: 'employee',
          totalGrantedShares: 0, sharesHeld: 111,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    expect(csvCells(res)[0][5]).toBe('0');
  });

  it('does not invent a number from a non-numeric stored value', async () => {
    databaseAdapter.find
      .mockResolvedValueOnce([
        {
          stakeholderId: 'sh-junk', name: 'Junk', email: 'j@x.com', role: 'employee',
          totalGrantedShares: 'not-a-number',
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const res = mockRes();
    await exportCapTable(mockReq(), res);

    const csv = res.send.mock.calls[0][0];
    expect(csv).not.toContain('NaN');
    expect(csvCells(res)[0][5]).toBe('0');
  });
});

describe('#1875 exportStakeholders — declared field names', () => {
  it('exports real shares, vested, unvested and equity value, not four zeros', async () => {
    databaseAdapter.find.mockResolvedValueOnce(declaredNameStakeholders());

    const res = mockRes();
    await exportStakeholders(mockReq(), res);

    const cells = csvCells(res);
    // Name,Email,Role,Type,Status,Shares Held,Ownership %,Vested,Unvested,Equity Value
    expect(cells[0][5]).toBe('600000');
    expect(cells[0][6]).toBe('60.00');
    expect(cells[0][7]).toBe('300000');
    expect(cells[0][8]).toBe('300000');
    expect(cells[0][9]).toBe('750000');

    expect(cells[1][5]).toBe('400000');
    expect(cells[1][7]).toBe('100000');
    expect(cells[1][9]).toBe('500000');
  });

  it('ADDS string numerics rather than concatenating them (#1784)', async () => {
    databaseAdapter.find.mockResolvedValueOnce(stringNumericStakeholders());

    const res = mockRes();
    await exportStakeholders(mockReq(), res);

    const cells = csvCells(res);
    expect(cells[0][6]).toBe('60.00');
    expect(cells[1][6]).toBe('40.00');
    const csv = res.send.mock.calls[0][0];
    expect(csv).not.toContain('0600000400000');
    expect(csv).not.toContain('NaN');
  });

  it('is not vacuous: a zeroed export would fail these assertions', async () => {
    // Guards against the fixture silently losing its share fields, which would
    // make every assertion above pass against an all-zero export.
    const rows = declaredNameStakeholders();
    expect(rows.every((r) => r.totalGrantedShares > 0)).toBe(true);
    expect(rows.every((r) => r.totalVestedShares > 0)).toBe(true);
    expect(rows.every((r) => r.totalEquityValue > 0)).toBe(true);
    for (const r of rows) {
      expect(r.sharesHeld).toBeUndefined();
      expect(r.vestedShares).toBeUndefined();
      expect(r.equityValue).toBeUndefined();
    }
  });
});
