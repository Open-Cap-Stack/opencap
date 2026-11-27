'use strict';

/**
 * Issue #1946 — every total on a 409A export must ADD its ZeroDB rows, not
 * concatenate them.
 *
 * ZeroDB returns declared-numeric fields as STRINGS on read (#1220 measured
 * this against live production data; #1189 explains why a declared
 * `type: 'number'` is not enforced). So `sum + (row.field || 0)` concatenates:
 *
 *   totalGrantedShares    "02000010000"       (true 30000)
 *   totalExercisedShares  "050002500"         (true 7500)
 *   totalRaised           "020000005000000"   (true 7000000)
 *   totalSharesExercised  "01000500"          (true 1500)
 *   totalAuthorized       "0100000002000000"  (true 12000000)
 *   totalDiluted          "080000001500000"   (true 9500000)
 *
 * These appear on a FORMAL 409A export — the artifact a company hands to a
 * valuation provider or auditor — so a plausible-looking wrong figure is
 * strictly worse than an absent one (#1873/#1902's rule for this class). A
 * ten-digit share count reads enough like a real number to survive a glance,
 * which is why it went unnoticed.
 *
 * WHY EVERY FIXTURE USES STRINGS, AND THAT IS THE WHOLE POINT
 *
 * The vacuous version of this suite asserts `totalGrantedShares === 30000`
 * with NUMERIC fixtures. Numbers add correctly with or without the coercion,
 * so that test is green before and after the fix and proves nothing. Strings
 * are the only input that distinguishes the two implementations — which is
 * also the #1904 lesson in miniature: a fixture can certify a reader that does
 * not match production.
 *
 * `sharesExercised` is covered deliberately, because it is the site a detector
 * would miss: it is not read off a top-level row but from
 * `grant.exerciseHistory[]`, a nested array on an EquityGrant.
 */

const path = require('path');

jest.mock('../../models/Company', () => ({ findOne: jest.fn(), findByCompanyId: jest.fn() }));
jest.mock('../../models/ShareClass', () => ({ findByCompany: jest.fn(), find: jest.fn() }));
jest.mock('../../models/EquityGrant', () => ({ findByCompany: jest.fn() }));
jest.mock('../../models/FundraisingRoundModel', () => ({ findByCompany: jest.fn(), find: jest.fn() }));
jest.mock('../../models/MaterialEvent', () => ({ findByCompany: jest.fn() }));
jest.mock('../../models/Valuation409A', () => ({ findByCompany: jest.fn(), find: jest.fn() }));

const ShareClass = require('../../models/ShareClass');
const EquityGrant = require('../../models/EquityGrant');
const FundraisingRound = require('../../models/FundraisingRoundModel');
const MaterialEvent = require('../../models/MaterialEvent');
const Company = require('../../models/Company');
const controller = require('../../controllers/valuation409AExportController');

const OWN = 'ainative-studio';
const ADMIN = { userId: 'a1', role: 'admin', companyId: OWN };

const mkRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn();
  return res;
};

const call = async (handler, { params = {}, query = {}, body = {} } = {}) => {
  const res = mkRes();
  await handler({ user: ADMIN, params, query, body }, res, jest.fn());
  return res;
};

/** The payload a handler actually answered with. */
const payload = (res) => {
  const call0 = res.json.mock.calls[0];
  return call0 ? call0[0] : undefined;
};

/** Grants as ZeroDB really returns them: declared numerics arrive as strings. */
function stringGrants() {
  return [
    {
      grantId: 'G1', grantType: 'ISO', status: 'active',
      numberOfShares: '20000', exercisedShares: '5000', strikePrice: '1.25',
      exerciseHistory: [
        { exerciseDate: '2026-03-01', sharesExercised: '1000', exercisePrice: '1.25', totalCost: '1250' },
      ],
    },
    {
      grantId: 'G2', grantType: 'ISO', status: 'active',
      numberOfShares: '10000', exercisedShares: '2500', strikePrice: '2.50',
      exerciseHistory: [
        { exerciseDate: '2026-06-01', sharesExercised: '500', exercisePrice: '2.50', totalCost: '1250' },
      ],
    },
  ];
}

function stringShareClasses() {
  return [
    { shareClassId: 'sc_a', name: 'Common', authorizedShares: '10000000', dilutedShares: '8000000' },
    { shareClassId: 'sc_b', name: 'Series A', authorizedShares: '2000000', dilutedShares: '1500000' },
  ];
}

function stringRounds() {
  return [
    { roundId: 'r1', roundName: 'Seed', amountRaised: '2000000', equityGiven: '15' },
    { roundId: 'r2', roundName: 'Series A', amountRaised: '5000000', equityGiven: '20' },
  ];
}

/** Anything that looks like a concatenation of our fixture digits. */
const CONCATENATION_ARTIFACTS = [
  '02000010000', '050002500', '020000005000000',
  '01000500', '0100000002000000', '080000001500000',
];

beforeEach(() => {
  jest.clearAllMocks();
  Company.findOne.mockResolvedValue({ companyId: OWN, legal_name: 'AINative Studio' });
  if (Company.findByCompanyId) Company.findByCompanyId.mockResolvedValue({ companyId: OWN });
  EquityGrant.findByCompany.mockResolvedValue(stringGrants());
  ShareClass.findByCompany.mockResolvedValue(stringShareClasses());
  if (ShareClass.find) ShareClass.find.mockResolvedValue(stringShareClasses());
  FundraisingRound.findByCompany.mockResolvedValue(stringRounds());
  if (FundraisingRound.find) FundraisingRound.find.mockResolvedValue(stringRounds());
  MaterialEvent.findByCompany.mockResolvedValue([]);
  // exportFullPackage also reads prior valuations and maps them; an unmocked
  // return of `undefined` surfaces as "Cannot read properties of undefined
  // (reading 'map')" from inside the try/catch, which looks nothing like a
  // missing mock. Worth the comment: that error cost me two iterations.
  const Valuation409A = require('../../models/Valuation409A');
  Valuation409A.find.mockResolvedValue([]);
  if (Valuation409A.findByCompany) Valuation409A.findByCompany.mockResolvedValue([]);
});

/**
 * The handlers' exact names vary, so each test resolves one from the module and
 * skips with a clear reason rather than passing vacuously if it is absent —
 * a silently-skipped assertion is the failure mode this suite exists to avoid.
 */
function handlerNamed(...candidates) {
  for (const name of candidates) {
    if (typeof controller[name] === 'function') return controller[name];
  }
  return null;
}

describe('#1946 cap-table export sums shares instead of concatenating them', () => {
  const handler = handlerNamed('exportCapTable', 'getCapTableExport', 'exportCapTableData');

  it('the handler under test exists (so a green is not a silent skip)', () => {
    expect(handler).toBeInstanceOf(Function);
  });

  it('totalGrantedShares adds string share counts', async () => {
    const res = await call(handler, { params: { companyId: OWN }, query: {} });
    const body = JSON.stringify(payload(res));
    // 20000 + 10000 = 30000, not "02000010000"
    expect(body).toContain('30000');
    for (const artifact of CONCATENATION_ARTIFACTS) {
      expect(body).not.toContain(artifact);
    }
  });

  it('totalExercisedShares adds string exercise counts', async () => {
    const res = await call(handler, { params: { companyId: OWN }, query: {} });
    const body = JSON.stringify(payload(res));
    expect(body).toContain('7500');
    expect(body).not.toContain('050002500');
  });

  it('the per-grant-type breakdown accumulates numerically too', async () => {
    // A separate `+=` loop over the same rows — the easy one to miss when
    // fixing only the two `reduce`s above it.
    const res = await call(handler, { params: { companyId: OWN }, query: {} });
    const body = JSON.stringify(payload(res));
    expect(body).not.toContain('02000010000');
    expect(body).not.toContain('050002500');
  });
});

describe('#1946 financials export sums amountRaised numerically', () => {
  const handler = handlerNamed('exportFinancials', 'getFinancialsExport', 'exportFinancialData');

  it('the handler under test exists', () => {
    expect(handler).toBeInstanceOf(Function);
  });

  it('totalRaised is 7000000, not a concatenation', async () => {
    const res = await call(handler, { params: { companyId: OWN }, query: {} });
    const body = JSON.stringify(payload(res));
    expect(body).toContain('7000000');
    expect(body).not.toContain('020000005000000');
  });
});

describe('#1946 transactions export sums a NESTED array field', () => {
  const handler = handlerNamed('exportTransactions', 'getTransactionsExport', 'exportTransactionData');

  it('the handler under test exists', () => {
    expect(handler).toBeInstanceOf(Function);
  });

  it('totalSharesExercised adds exerciseHistory entries', async () => {
    // The site a top-level-row detector cannot see: sharesExercised lives on
    // grant.exerciseHistory[], not on the grant row itself.
    const res = await call(handler, { params: { companyId: OWN }, query: {} });
    const body = JSON.stringify(payload(res));
    expect(body).toContain('1500');
    expect(body).not.toContain('01000500');
  });
});

describe('#1946 securities totals in the full package sum numerically', () => {
  /**
   * The `totalAuthorized`/`totalDiluted` sums are inside `exportFullPackage`,
   * not a separate securities handler — I guessed otherwise first, and the
   * "handler exists" assertion above caught it rather than letting the case
   * pass vacuously against an undefined function. Worth keeping that guard:
   * `handlerNamed` returning null is exactly how a suite silently stops
   * testing anything.
   */
  const handler = handlerNamed('exportFullPackage');

  it('the handler under test exists', () => {
    expect(handler).toBeInstanceOf(Function);
  });

  it('totalAuthorized and totalDiluted add instead of concatenating', async () => {
    // Takes `company_id` in the BODY, not a path param — the controller's own
    // comment at :84-92 records that the two handler families answer different
    // required-field messages, and that contract is relied on by clients.
    const res = await call(handler, {
      body: { company_id: OWN, include_sections: ['cap_table', 'securities', 'financials'] },
    });
    const body = JSON.stringify(payload(res));
    expect(body).toContain('12000000');
    expect(body).toContain('9500000');
    expect(body).not.toContain('0100000002000000');
    expect(body).not.toContain('080000001500000');
  });
});

describe('#1946 the coercion is total, not per-site', () => {
  it('no export response contains ANY concatenation artifact', async () => {
    // A sweep across every handler that takes a companyId, so a site added
    // later without coercion fails here even if nobody writes it a test.
    const handlers = Object.entries(controller)
      .filter(([name, fn]) => typeof fn === 'function' && /^(export|get).*(Export|Data|Table|Financials|Transactions|Securities)/i.test(name));

    expect(handlers.length).toBeGreaterThan(0);

    for (const [name, fn] of handlers) {
      const res = await call(fn, { params: { companyId: OWN }, query: {}, body: { company_id: OWN } });
      const body = JSON.stringify(payload(res) ?? {});
      for (const artifact of CONCATENATION_ARTIFACTS) {
        // Named in the message so a failure says WHICH handler and WHICH total.
        expect(`${name}: ${body}`).not.toContain(artifact);
      }
    }
  });

  it('every accumulation in the controller goes through numericField', () => {
    // Structural backstop: the behavioural cases above only cover handlers this
    // suite can reach. A bare `+ (row.field || 0)` must not reappear.
    const fs = require('fs');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../controllers/valuation409AExportController.js'),
      'utf8'
    );
    for (const field of [
      'numberOfShares', 'exercisedShares', 'amountRaised',
      'sharesExercised', 'authorizedShares', 'dilutedShares',
    ]) {
      // The uncoerced accumulation shape, in either form.
      expect(src).not.toMatch(new RegExp(`\\+\\s*\\(\\s*\\w+\\.${field}\\s*\\|\\|\\s*0\\s*\\)`));
      expect(src).not.toMatch(new RegExp(`\\+=\\s*\\w+\\.${field}\\s*\\|\\|\\s*0`));
    }
    expect(src).toContain("require('../utils/numericField')");
  });
});

describe('#1946 FundraisingRoundModel accumulates numerically too', () => {
  it('getTotalRaised and getTotalEquityGiven do not concatenate', () => {
    // Same one-line shape, zero external callers today — fixed in the same
    // change because leaving a known instance of the family in place means the
    // next reader finds it and re-derives the whole diagnosis.
    const fs = require('fs');
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../models/FundraisingRoundModel.js'),
      'utf8'
    );
    expect(src).not.toMatch(/total \+ \(round\.amountRaised \|\| 0\)/);
    expect(src).not.toMatch(/total \+ \(round\.equityGiven \|\| 0\)/);
    expect(src).toContain('numericField(round.amountRaised)');
    expect(src).toContain('numericField(round.equityGiven)');
  });
});
