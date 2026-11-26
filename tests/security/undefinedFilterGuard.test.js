'use strict';

/**
 * Issue #1033 — a read filter whose constraint evaporates before transmission
 *
 * THE MECHANISM
 *
 *     JSON.stringify({ companyId: undefined })  ===  '{}'
 *
 * A caller that builds `{ companyId }` from a value that turns out to be
 * undefined sends an EMPTY filter. No error, no warning, and the response is a
 * valid-looking list of every tenant's rows. That is how #1028's
 * getEngagementReport leaked platform-wide with NO greppable signature — unlike
 * the `if (companyId) query.companyId = ...` family (#942, #1030), there is no
 * conditional for a reviewer to notice.
 *
 * WHY THE FIX BELONGS AT THE DATA LAYER
 *
 * The WRITE paths already do this check. updateRows (:369-372) and deleteRows
 * (:478-481) both refuse a filter whose every value is null/undefined, with an
 * explicit "would match every row" message. The defence is already agreed in
 * this codebase — it was simply never extended to reads, where the consequence
 * is disclosure rather than destruction.
 *
 * THE DISTINCTION THAT MATTERS
 *
 * A deliberately-empty `{}` filter is LEGITIMATE: platform-wide admin listings
 * pass one. So emptiness alone is not the signal. The signal is a filter that
 * had keys going in and none once serialised — "I meant something and lost it",
 * not "I meant everything".
 *
 * A CORRECTION WORTH RECORDING
 *
 * My first implementation compared Object.keys BEFORE and AFTER normalisation.
 * That never fires: Object.keys({ companyId: undefined }) is ['companyId'] —
 * the key IS present, and the normalizer preserves it. Only JSON.stringify
 * drops it. I had been misled by reading stringified debug output. The check
 * must be made against the SERIALISED form, which is what actually reaches
 * ZeroDB. Caught by testing the detector rather than trusting the reasoning.
 *
 * WHY REPORT-ONLY
 *
 * Deliberately measure-first. Throwing would fail closed on every such call,
 * and "it fails closed so it must be safe" is exactly how #1007 broke SPV
 * lifecycle transitions and taxDocumentController's same-company access. A loud
 * log naming the table and keys converts a silent leak into a visible one
 * without taking a new availability risk. Escalation to a throw is tracked on
 * #1033 and should follow observed rates, not assumption.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

/**
 * OPT OUT OF THE GLOBAL zerodbService MOCK — load-bearing, not tidying.
 *
 * `tests/setup.js` replaces `services/zerodbService` with a mock for EVERY
 * suite in the repo, via `setupFilesAfterEnv` in `config/jest.config.js`. That
 * mock does not define `_reportVanishedFilter` or `_normalizeFilterForZeroDB`,
 * so without this line the suite holds the mock and 12 of 17 tests die with
 *
 *     TypeError: zerodbService._reportVanishedFilter is not a function
 *
 * which reads as a MISSING IMPLEMENTATION rather than a mocking problem, and
 * was initially misread that way. The methods are present and reachable on the
 * real singleton; only the mock lacks them.
 *
 * `unmock` rather than adding the methods to setup.js's factory: this suite's
 * whole purpose is to pin the REAL detector's behaviour, and asserting against
 * a reimplementation inside a mock factory would make it vacuous in exactly the
 * way its own anti-vacuity tests exist to prevent.
 *
 * WHY THIS WENT UNNOTICED: bare `npx jest` does NOT pick up
 * config/jest.config.js, so the suite passes when run directly and fails under
 * `npm test`. Any new test exercising the real service needs this line — see
 * the note added at the top of tests/setup.js.
 */
jest.unmock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');

/** Capture console.error without letting it reach the test output. */
const captureErrors = async (fn) => {
  const seen = [];
  const original = console.error;
  console.error = (...args) => seen.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return seen;
};

const report = (filter, method = 'queryTable') => captureErrors(() => {
  const normalized = zerodbService._normalizeFilterForZeroDB(filter);
  zerodbService._reportVanishedFilter('test_table', filter, normalized, method);
});

describe('Issue #1033 — undefined filter values that match every tenant', () => {
  describe('fires on an evaporated constraint', () => {
    it('detects { companyId: undefined } — the reported bug', async () => {
      const errors = await report({ companyId: undefined });

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('#1033');
      expect(errors[0]).toContain('test_table');
      expect(errors[0]).toContain('EVERY ROW of EVERY TENANT');
      // The log must name the offending key, or it is not actionable.
      expect(errors[0]).toContain('companyId');
    });

    it.each([
      ['company_id', { company_id: undefined }],
      ['ownerCompany', { ownerCompany: undefined }],
      ['ParentCompanyID', { ParentCompanyID: undefined }],
    ])('detects the #970 alias %s', async (_label, filter) => {
      const errors = await report(filter);

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('EVERY ROW');
    });

    it('detects a multi-key filter where ALL keys evaporate', async () => {
      const errors = await report({ companyId: undefined, stakeholderId: undefined });

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('companyId');
      expect(errors[0]).toContain('stakeholderId');
    });
  });

  describe('stays silent on legitimate filters', () => {
    it('a deliberately-empty {} filter is NOT flagged', async () => {
      // The critical false-positive case. Platform-wide admin listings pass
      // an empty filter on purpose; flagging it would make the signal useless
      // and push someone to delete the guard.
      const errors = await report({});

      expect(errors).toEqual([]);
    });

    it('a real companyId is not flagged', async () => {
      const errors = await report({ companyId: 'ainative-studio' });

      expect(errors).toEqual([]);
    });

    it('a PARTIALLY evaporated filter is not flagged', async () => {
      // Still constrained on the wire by `status`, so this does not match
      // every row. Flagging it would be a false positive — the query is
      // narrower than intended, not unbounded.
      const errors = await report({ companyId: undefined, status: 'active' });

      expect(errors).toEqual([]);
    });

    it('an explicit null is not flagged', async () => {
      // null SURVIVES serialisation, so the filter still constrains (to rows
      // whose value is null). Different bug class from evaporation.
      const errors = await report({ companyId: null });

      expect(errors).toEqual([]);
    });

    it('a falsy-but-real value is not flagged', async () => {
      const errors = await report({ archived: false, count: 0 });

      expect(errors).toEqual([]);
    });
  });

  describe('the mechanism itself, pinned', () => {
    it('Object.keys does NOT reveal the evaporation but JSON does', () => {
      // This is the correction that made the detector work. Asserting it here
      // so a future refactor cannot quietly reintroduce the before/after-keys
      // comparison that never fires.
      const filter = { companyId: undefined };

      expect(Object.keys(filter)).toEqual(['companyId']);
      expect(JSON.stringify(filter)).toBe('{}');
      expect(Object.keys(JSON.parse(JSON.stringify(filter)))).toEqual([]);
    });

    it('the write paths already refuse this, which is the precedent', () => {
      // Named here so the asymmetry is discoverable from the test file: the
      // fix extends an existing defence rather than inventing one.
      const src = require('fs').readFileSync('services/zerodbService.js', 'utf8');

      expect(src).toContain('updateRows refused');
      expect(src).toContain('deleteRows refused');
      expect(src).toContain('would match every row');
    });
  });

  describe('every read path is instrumented', () => {
    it.each(['queryTable', 'countRows', 'queryRows'])('%s calls the detector', (method) => {
      // Structural: countRows and queryRows do NOT delegate to queryTable, so
      // instrumenting queryTable alone would leave two read paths uncovered.
      // Verified by reading the source rather than assuming delegation.
      const src = require('fs').readFileSync('services/zerodbService.js', 'utf8');
      const body = src.slice(src.indexOf(`async ${method}(`));
      const nextMethod = body.indexOf('\n  async ', 10);
      const scoped = nextMethod > 0 ? body.slice(0, nextMethod) : body;

      expect(scoped).toContain('_reportVanishedFilter');
    });
  });

  describe('anti-vacuity', () => {
    it('the detector is not silent for everything', async () => {
      // If a refactor broke the detector entirely, every "stays silent" case
      // above would still pass. This fails instead.
      const errors = await report({ companyId: undefined });

      expect(errors.length).toBeGreaterThan(0);
    });

    it('the detector is not noisy for everything', async () => {
      // The opposite vacuity: a detector that always fires would satisfy every
      // "fires on" case while being useless.
      const errors = await report({ companyId: 'real-value' });

      expect(errors).toEqual([]);
    });
  });
});
