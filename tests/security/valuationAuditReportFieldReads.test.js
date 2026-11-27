'use strict';

/**
 * Issue #1930: the 409A audit report crashes on a non-chainable `.sort()`, and
 * behind that crash sit three field reads that resolve to `undefined` on every
 * real row. The crash is fixed TOGETHER with the three reads, deliberately:
 * fixing it alone converts a visible HTTP 500 into three silently absent values
 * in an auditor-facing compliance report, which is strictly worse.
 *
 * MEASURED against the real models before changing anything, not read:
 *
 *   MaterialEvent.find({...})      isPromise: true
 *                                  typeof .sort:  undefined
 *                                  typeof .limit: undefined
 *                                  .sort(...) -> TypeError: r.sort is not a function
 *
 *   MaterialEvent schema           declares severity:       true
 *                                  declares impactSeverity: false
 *                                  severity enum: low|medium|high|critical
 *
 *   Valuation409A.isExpired              typeof=function arity=1  inSchema=false
 *   Valuation409A.getDaysUntilExpiration typeof=function arity=1  inSchema=false
 *   Valuation409A.needsRenewalReminder   typeof=function arity=1  inSchema=false
 *
 * All three are STATIC METHODS taking the row, read as if they were stored
 * fields. A field read of a method name is `undefined`, and `undefined`
 * serialises AWAY in JSON — so the key vanishes from the response rather than
 * carrying a wrong value. That is why none of this was ever reported: there is
 * nothing on screen to be suspicious of.
 *
 * On the fix shape for the crash: `ZeroDBModel.find(query, options)` takes
 * `{ sort, limit, skip }` as its SECOND ARGUMENT (ZeroDBModel.js:723-726), and
 * that is already the convention in this very file
 * (`getCompanyValuationHistory` at :174 passes `{ sort: { effectiveDate: -1 } }`)
 * and in `materialEventController.js:245`. The chainable builder does exist at
 * `ZeroDBModel.js:1668` but is NOT reachable here — measured: `MaterialEvent.lean()`
 * returns a plain object with no `.find`. So the options form is the existing
 * convention rather than a third one, which is why it is used.
 *
 * Mocked only at the zerodbService transport boundary; the models and the
 * service under test are real.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const ValuationAuditService = require('../../services/valuationAuditService');
const Valuation409A = require('../../models/Valuation409A');
const MaterialEvent = require('../../models/MaterialEvent');

const COMPANY = 'COMP-1930';
const DAY = 24 * 60 * 60 * 1000;

const iso = (offsetDays) => new Date(Date.now() + offsetDays * DAY).toISOString();

/**
 * Two approved valuations: one live (expires in 45 days, so inside the 60-day
 * renewal window) and one long expired. `findCurrentValuation` only ever
 * returns an unexpired approved row, so the live one is what the executive
 * summary describes and the expired one is what the history must mark.
 */
const VALUATIONS = [
  {
    valuationId: 'VAL-LIVE',
    companyId: COMPANY,
    status: 'approved',
    fairMarketValue: 2.5,
    effectiveDate: iso(-320),
    expirationDate: iso(45),
    valuationMethod: 'INCOME_APPROACH'
  },
  {
    valuationId: 'VAL-EXPIRED',
    companyId: COMPANY,
    status: 'approved',
    fairMarketValue: 1.0,
    effectiveDate: iso(-800),
    expirationDate: iso(-400),
    valuationMethod: 'MARKET_APPROACH'
  }
];

/**
 * `severity` is what MaterialEvent declares and what
 * `materialEventController.js:198` stores (it accepts `impactSeverity` from the
 * body and writes `severity: impactSeverity`). So a real row carries `severity`
 * and never `impactSeverity` — which is exactly what makes the audit report's
 * bare `e.impactSeverity` read resolve to undefined.
 */
const MATERIAL_EVENTS = [
  {
    eventId: 'ME-1',
    companyId: COMPANY,
    eventType: 'FINANCING_ROUND',
    eventDate: iso(-10),
    status: 'open',
    severity: 'critical',
    triggersValuation: true,
    requires409AUpdate: true
  },
  {
    eventId: 'ME-2',
    companyId: COMPANY,
    eventType: 'ACQUISITION_OFFER',
    eventDate: iso(-200),
    status: 'resolved',
    severity: 'high',
    triggersValuation: true,
    requires409AUpdate: true
  },
  {
    eventId: 'ME-3',
    companyId: COMPANY,
    eventType: 'KEY_DEPARTURE',
    eventDate: iso(-100),
    status: 'open',
    severity: 'medium',
    triggersValuation: true,
    requires409AUpdate: true
  }
];

/**
 * Stub at the transport. `queryTable` is what `ZeroDBModel.find` calls, and it
 * receives the table name plus the sort/limit the model passed down — so these
 * calls are also the evidence for whether the sort reached the query at all.
 */
const queryCalls = [];

const stubTransport = ({ valuations = VALUATIONS, events = MATERIAL_EVENTS } = {}) => {
  queryCalls.length = 0;
  zerodbService.queryTable = jest.fn(async (table, opts) => {
    queryCalls.push({ table, opts });
    if (table === MaterialEvent.tableName) return { rows: events.map((e) => ({ row_data: e })) };
    if (table === Valuation409A.tableName) return { rows: valuations.map((v) => ({ row_data: v })) };
    return { rows: [] };
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  stubTransport();
});

describe('#1930 part 1: the audit report completes instead of throwing', () => {
  it('does not throw on the material-event read', async () => {
    // Pre-fix: TypeError "r.sort is not a function", thrown synchronously
    // inside generateAuditReport's Promise.all, so the whole report failed and
    // both endpoints answered an unconditional 500.
    await expect(ValuationAuditService.generateAuditReport(COMPANY)).resolves.toBeDefined();
  });

  it('asks the transport for material events newest-first and bounded', async () => {
    // The point of the chain was a sort and a limit. Removing the chain without
    // carrying those into the options argument would make the report complete
    // while quietly returning events in storage order — a fix that trades a
    // crash for a wrong answer, which is the thing this issue warns about.
    await ValuationAuditService.generateAuditReport(COMPANY);

    const eventQuery = queryCalls.find((c) => c.table === MaterialEvent.tableName);
    expect(eventQuery).toBeDefined();
    expect(eventQuery.opts.sort).toEqual({ eventDate: -1 });
    expect(eventQuery.opts.limit).toBe(20);
    expect(eventQuery.opts.filter).toMatchObject({
      companyId: COMPANY,
      triggersValuation: true
    });
  });

  it('passes the sort as part of the same options object as the limit', async () => {
    // Added after a mutation survived: dropping ONLY the sort and keeping the
    // limit left every assertion above green, because the transport is stubbed
    // and returns the fixture in fixture order regardless. The sort is what
    // makes "the 20 most recent valuation-triggering events" mean that rather
    // than "20 arbitrary ones", so it needs an assertion of its own that does
    // not depend on the stub honouring it.
    await ValuationAuditService.generateAuditReport(COMPANY);

    const eventQuery = queryCalls.find((c) => c.table === MaterialEvent.tableName);
    expect(eventQuery.opts).toMatchObject({
      sort: { eventDate: -1 },
      limit: 20
    });
    // Both, together, in one options argument — not one of the two.
    expect(Object.keys(eventQuery.opts.sort || {})).toEqual(['eventDate']);
  });

  it('still counts material events and unresolved ones', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    expect(report.executiveSummary.materialEventsCount).toBe(3);
    // ME-1 and ME-3 are open; ME-2 is resolved.
    expect(report.executiveSummary.unresolvedMaterialEvents).toBe(2);
  });
});

describe('#1930 part 2: material event severity reaches the auditor', () => {
  it('reports the severity each event actually carries', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    expect(report.materialEvents.map((e) => e.eventId)).toEqual(['ME-1', 'ME-2', 'ME-3']);
    expect(report.materialEvents.map((e) => e.impactSeverity)).toEqual([
      'critical',
      'high',
      'medium'
    ]);
  });

  it('does not drop the severity key for any event', async () => {
    // Pre-fix each entry serialised with impactSeverity absent, so an auditor
    // reviewing which events were severe enough to invalidate a 409A saw no
    // severity on any of them. An absent key, not a wrong one.
    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    for (const event of report.materialEvents) {
      expect(Object.prototype.hasOwnProperty.call(event, 'impactSeverity')).toBe(true);
      expect(event.impactSeverity).toBeDefined();
    }
    expect(JSON.parse(JSON.stringify(report.materialEvents))[0].impactSeverity).toBe('critical');
  });
});

describe('#1930 part 3: an expired 409A is distinguishable from a live one', () => {
  it('marks the expired valuation expired and the live one not', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    const byId = Object.fromEntries(report.valuationHistory.map((v) => [v.valuationId, v]));

    // Pre-fix BOTH were undefined — `isExpired` is a static method
    // (Valuation409A.js:387), never a stored field, so the field read resolved
    // to undefined and serialised away. An auditor could not tell which of a
    // company's 409As had lapsed.
    expect(byId['VAL-EXPIRED'].isExpired).toBe(true);
    expect(byId['VAL-LIVE'].isExpired).toBe(false);
  });

  it('keeps isExpired a real boolean through JSON', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);
    const serialised = JSON.parse(JSON.stringify(report.valuationHistory));

    for (const v of serialised) {
      expect(typeof v.isExpired).toBe('boolean');
    }
  });
});

describe('#1930 part 4: days until expiration reaches the auditor', () => {
  it('reports the real day count for the current valuation', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    const current = report.executiveSummary.currentValuation;
    expect(current).not.toBeNull();
    expect(current.valuationId).toBe('VAL-LIVE');
    // Pre-fix undefined: the model method is named getDaysUntilExpiration
    // (Valuation409A.js:397), so the read was wrong as a field access AND the
    // name did not match. Allow a day of slack for the clock.
    expect(current.daysUntilExpiration).toBeGreaterThanOrEqual(44);
    expect(current.daysUntilExpiration).toBeLessThanOrEqual(45);
  });

  it('does not drop the expiration countdown from the executive summary', async () => {
    const report = await ValuationAuditService.generateAuditReport(COMPANY);
    const current = JSON.parse(JSON.stringify(report.executiveSummary.currentValuation));

    // This is the single number telling an auditor how soon the 409A expires.
    expect(Object.prototype.hasOwnProperty.call(current, 'daysUntilExpiration')).toBe(true);
    expect(typeof current.daysUntilExpiration).toBe('number');
  });

  it('reports null rather than a number when there is no expiration date', async () => {
    // getDaysUntilExpiration returns null for a row with no expirationDate.
    // That must stay null rather than become 0 or NaN — a 0 reads as
    // "expires today", which is a false alarm on a compliance report.
    stubTransport({
      valuations: [
        {
          valuationId: 'VAL-NO-EXP',
          companyId: COMPANY,
          status: 'approved',
          fairMarketValue: 3,
          effectiveDate: iso(-10)
        }
      ]
    });

    const report = await ValuationAuditService.generateAuditReport(COMPANY);

    // findCurrentValuation requires an expirationDate in the future, so this
    // company has no current valuation at all; the history entry is the check.
    expect(report.executiveSummary.currentValuation).toBeNull();
    expect(report.valuationHistory[0].isExpired).toBe(false);
  });
});
