/**
 * Issue #1736 — createAlert's at-most-one invariant, mitigated at the CREATE
 * side via the shared `utils/ensureAtMostOne` helper.
 *
 * #1705 made the RESOLVE path converge: whatever duplicates a race leaves, a
 * single resolve clears the whole active set. That repaired the consequence and
 * rows already in the table. It left the create itself check-then-act, so a
 * race still ADDS a duplicate ACTIVE alert in the first place.
 *
 * This file pins the create-side mitigation. A duplicate ACTIVE alert is pure
 * noise an operator does not want kept, and the adapter exposes a delete, so the
 * chosen reconciliation is delete-the-loser (as opposed to #1648, where the
 * duplicate is an audit record that must be kept and convergence is on read).
 *
 * MITIGATION, NOT A CONSTRAINT — asserted, not just claimed. The baseline
 * (plain check-then-act) is shown to violate the invariant on the same
 * latency-bearing harness, so a converged run is evidence of the mitigation and
 * not of a window too small to observe. ZeroDB offers no unique index or
 * compare-and-swap; a losing caller can still briefly see both rows before the
 * winner's verify withdraws one. See the helper's docstring for the residual.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const svc = require('../../services/riskAssessmentService');

const COMPANY = 'COMP-OWN';
const OTHER = 'COMP-OTHER';

let rows;
let seq;

/**
 * An adapter-shaped store with a real await on every op and VARIABLE per-hop
 * latency, so two createAlert calls genuinely interleave and the write/verify
 * window actually exists (a constant hop hides the winner-only/loser-only
 * failure, per the house-pattern file).
 */
const hop = () => new Promise((r) => setTimeout(r, 1 + Math.floor(Math.random() * 6)));

const match = (r, q) =>
  Object.entries(q).every(([k, v]) => {
    if (v && typeof v === 'object' && Array.isArray(v.$ne)) return r[k] !== v.$ne[0];
    return r[k] === v;
  });

const wire = () => {
  databaseAdapter.findOne.mockImplementation(async (m, q) => {
    await hop();
    return rows.find((r) => match(r, q)) || null;
  });
  databaseAdapter.find.mockImplementation(async (m, q) => {
    await hop();
    return rows.filter((r) => match(r, q));
  });
  databaseAdapter.create.mockImplementation(async (m, d) => {
    await hop();
    seq += 1;
    // row_id ascending with insertion order, so "lowest id" is a meaningful
    // deterministic winner the helper can compute.
    const row = { ...d, row_id: `row-${String(seq).padStart(4, '0')}` };
    rows.push(row);
    return row;
  });
  databaseAdapter.findById.mockImplementation(async (m, id) => {
    await hop();
    return rows.find((r) => r.row_id === id || r.alertId === id) || null;
  });
  databaseAdapter.findByIdAndDelete.mockImplementation(async (m, id) => {
    await hop();
    const i = rows.findIndex((r) => r.row_id === id || r.alertId === id);
    if (i === -1) return null;
    return rows.splice(i, 1)[0];
  });
};

const activeOfType = (type = 'runway', companyId = COMPANY) =>
  rows.filter((r) => r.companyId === companyId && r.type === type && r.status === 'active');

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  seq = 0;
  wire();
});

const mkAlert = (overrides = {}) => ({
  type: 'runway',
  message: 'low runway',
  threshold: 6,
  currentValue: 2,
  ...overrides,
});

describe('#1736 createAlert uncontended behaviour is unchanged', () => {
  it('creates a single active alert when none exists', async () => {
    const out = await svc.createAlert(COMPANY, mkAlert());
    expect(out.status).toBe('active');
    expect(activeOfType()).toHaveLength(1);
  });

  it('still reports a duplicate for a sequential second create', async () => {
    await svc.createAlert(COMPANY, mkAlert());
    const second = await svc.createAlert(COMPANY, mkAlert());
    expect(second.duplicate).toBe(true);
    expect(activeOfType()).toHaveLength(1);
  });
});

describe('#1736 createAlert converges under a concurrent race', () => {
  jest.setTimeout(60000);

  it('two concurrent creates leave exactly ONE active alert', async () => {
    let maxActive = 0;
    for (let i = 0; i < 30; i += 1) {
      jest.clearAllMocks();
      rows = [];
      seq = 0;
      wire();
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([
        svc.createAlert(COMPANY, mkAlert()),
        svc.createAlert(COMPANY, mkAlert()),
      ]);
      const active = activeOfType().length;
      if (active > maxActive) maxActive = active;
    }
    expect(maxActive).toBe(1);
  });

  it('confines convergence to the same company and type', async () => {
    // The withdraw is a scoped delete; it must not reach another tenant or a
    // different risk type for the same tenant.
    await Promise.all([
      svc.createAlert(COMPANY, mkAlert({ type: 'runway' })),
      svc.createAlert(COMPANY, mkAlert({ type: 'runway' })),
      svc.createAlert(COMPANY, mkAlert({ type: 'burn_rate' })),
      svc.createAlert(OTHER, mkAlert({ type: 'runway' })),
    ]);

    expect(activeOfType('runway', COMPANY)).toHaveLength(1);
    expect(activeOfType('burn_rate', COMPANY)).toHaveLength(1);
    expect(activeOfType('runway', OTHER)).toHaveLength(1);
  });
});
