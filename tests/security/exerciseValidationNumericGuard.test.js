'use strict';

/**
 * Issue #1816 — a threshold guard that non-numeric text ESCAPES rather than
 * fails.
 *
 * `validateExercise(grant, 'abc')` returned `{ valid: true, errors: [] }`.
 * A relational comparison against non-numeric text is `false` in BOTH
 * directions, so `'abc' <= 0` is false: the value did not pass the positivity
 * check, it slipped past it. The guard that exists to refuse a non-positive
 * amount refused nothing.
 *
 * THE SAME FLAW WAS IN THE MODEL, and that is the half that matters.
 * `EquityGrant.recordExercise`'s `exerciseData.sharesExercised < 1` is false
 * for the same inputs, and per #1261 it is the AUTHORITATIVE write path — so
 * fixing only the service would leave every other caller unprotected.
 *
 * WHAT REACHED THE STORE, settled rather than left open. #1816 was careful not
 * to claim ledger corruption as fact; it is worse than it guessed:
 *
 *     baseExercised + 'abc'            -> NaN
 *     NaN > grant.numberOfShares       -> false   (overshoot check passes)
 *     JSON.stringify({ x: NaN })       -> {"x":null}
 *
 * So the STORED `exercisedShares` becomes **null**, not NaN — an absent count
 * rather than an obviously-corrupt one, silently wiping how many shares an
 * optionholder has exercised. zerodbService's refuse-rather-than-write-NaN
 * guard (#972) covers `$inc` only, and this is a plain field write.
 *
 * SCOPE IS PRECISE, because the neighbouring cases were already fine and the
 * fix must not be credited with more than it did:
 *
 *     'abc' / NaN / undefined   escaped the guard   <- the gap
 *     '' / '-5' / null          already refused
 *     '500000'                  correctly allowed
 *
 * `NaN` and `undefined` are not in #1816's table — found by enumerating the
 * inputs rather than trusting the listed ones.
 */

const EMP = 'emp-1816';
const COMPANY = 'COMP-1816';

const grant = (over = {}) => ({
  grantId: 'g1816',
  employeeId: EMP,
  companyId: COMPANY,
  grantType: 'ISO',
  status: 'active',
  numberOfShares: '1000000',
  exercisedShares: 0,
  strikePrice: '0.50',
  vestingSchedule: null,
  grantDate: '2020-01-01',
  ...over,
});

const freshService = () => {
  jest.resetModules();
  return require('../../services/equityGrantService');
};

// ---------------------------------------------------------------------------
// The service-layer gap
// ---------------------------------------------------------------------------

describe('#1816 validateExercise refuses a non-numeric request', () => {
  it('THE GAP: a non-numeric request is no longer reported valid', () => {
    const r = freshService().validateExercise(grant(), 'abc');

    expect(r.valid).toBe(false);
    expect(r.errors).toContain('Must exercise a positive number of shares');
  });

  it('THE GAP: NaN is refused too', () => {
    // Not in #1816's table. `NaN <= 0` is false, same escape.
    const r = freshService().validateExercise(grant(), NaN);
    expect(r.valid).toBe(false);
  });

  it('THE GAP: undefined is refused too', () => {
    // Also not in the table, and reachable from a request body with the field
    // simply absent.
    const r = freshService().validateExercise(grant(), undefined);
    expect(r.valid).toBe(false);
  });

  it('reports the amount VALIDATED, not the raw input', () => {
    // Previously the response echoed `'abc'` beside a verdict computed from a
    // comparison that value had escaped — the payload disagreed with the
    // decision it claimed to report.
    const r = freshService().validateExercise(grant(), 'abc');

    expect(r.requestedShares).toBe(0);
    expect(typeof r.requestedShares).toBe('number');
  });

  describe('already-refused inputs stay refused (so the fix is not over-credited)', () => {
    // #1816 asked for these explicitly. They were NEVER the bug: '' and null
    // coerce to 0 and '-5' coerces to -5, so `<= 0` already caught all three.
    it.each([['empty string', ''], ['negative string', '-5'], ['null', null]])(
      '%s', (_label, input) => {
        const r = freshService().validateExercise(grant(), input);
        expect(r.valid).toBe(false);
        expect(r.errors).toContain('Must exercise a positive number of shares');
      }
    );
  });

  it('CONTROL: a numeric-string request within the exercisable amount is allowed', () => {
    const r = freshService().validateExercise(grant(), '500000');
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.requestedShares).toBe(500000);
  });

  it('CONTROL: a numeric-string request EXCEEDING the amount is still refused', () => {
    // The ceiling check must keep working. #1816 initially read it as
    // lexicographic then correctly retracted that — it was always sound,
    // because relational operators coerce when one operand is a number.
    const r = freshService().validateExercise(grant(), '2000000');
    expect(r.valid).toBe(false);
    expect(r.errors).toContain('Requested shares exceed exercisable amount');
  });

  it('CONTROL: a plain numeric request is unaffected', () => {
    const r = freshService().validateExercise(grant(), 500000);
    expect(r.valid).toBe(true);
    expect(r.requestedShares).toBe(500000);
  });
});

// ---------------------------------------------------------------------------
// The model's guard — the authoritative write path (#1261)
// ---------------------------------------------------------------------------

describe('#1816 recordExercise refuses it at the write path too', () => {
  const freshModel = () => {
    jest.resetModules();
    return require('../../models/EquityGrant');
  };

  it.each([['non-numeric text', 'abc'], ['NaN', NaN], ['undefined', undefined]])(
    'THE GAP: %s is rejected before any write', async (_label, input) => {
      const EquityGrant = freshModel();
      // Any write attempt is a failure of the guard, so the finders throw if
      // reached — a mock that returned a row would let the test pass on the
      // overshoot check instead of on the guard under test.
      EquityGrant.findByGrantId = async () => { throw new Error('reached the write path'); };
      EquityGrant.findOne = EquityGrant.findByGrantId;

      await expect(
        EquityGrant.recordExercise('g1816', { sharesExercised: input })
      ).rejects.toThrow('Must exercise at least 1 share');
    }
  );

  it.each([['zero', 0], ['negative', -5], ['below one', 0.5], ['empty string', '']])(
    'already-refused: %s stays refused', async (_label, input) => {
      const EquityGrant = freshModel();
      EquityGrant.findByGrantId = async () => { throw new Error('reached the write path'); };
      EquityGrant.findOne = EquityGrant.findByGrantId;

      await expect(
        EquityGrant.recordExercise('g1816', { sharesExercised: input })
      ).rejects.toThrow('Must exercise at least 1 share');
    }
  );

  it('CONTROL: a valid numeric-STRING amount passes the guard', async () => {
    // Must not become a blanket refusal of strings — ZeroDB returns numerics
    // as strings, so refusing them would break every real exercise.
    const EquityGrant = freshModel();
    let reached = false;
    EquityGrant.findByGrantId = async () => { reached = true; throw new Error('STOP'); };
    EquityGrant.findOne = EquityGrant.findByGrantId;

    await expect(
      EquityGrant.recordExercise('g1816', { sharesExercised: '1000' })
    ).rejects.toThrow('STOP');
    expect(reached).toBe(true);
  });

  it('does not MUTATE the caller\'s exerciseData', async () => {
    // The coercion is applied to a copy. recordExercise retries in a loop and
    // the argument belongs to the caller, so writing back onto it would be an
    // invisible side effect.
    const EquityGrant = freshModel();
    EquityGrant.findByGrantId = async () => { throw new Error('STOP'); };
    EquityGrant.findOne = EquityGrant.findByGrantId;

    const payload = { sharesExercised: '1000', notes: 'n' };
    await expect(EquityGrant.recordExercise('g1816', payload)).rejects.toThrow('STOP');

    expect(payload.sharesExercised).toBe('1000');
  });
});

// ---------------------------------------------------------------------------
// Why this mattered: what the store would have received
// ---------------------------------------------------------------------------

describe('#1816 the consequence, demonstrated', () => {
  it('a NaN share count serialises to NULL, not NaN', () => {
    /**
     * The reason this was worse than it looked. Had the guard been bypassed,
     * `exercisedShares` would not have been stored as an obviously-corrupt
     * NaN — JSON has no NaN, so it becomes `null`, which reads back as an
     * ABSENT count and silently wipes the optionholder's exercised total.
     *
     * Demonstrated against JSON itself rather than asserted in prose, since it
     * is the step that turns a validation bug into a data-loss one.
     */
    expect(JSON.stringify({ exercisedShares: NaN })).toBe('{"exercisedShares":null}');
    expect(JSON.parse(JSON.stringify({ exercisedShares: NaN })).exercisedShares).toBeNull();
  });

  it('the overshoot check could not have caught it either', () => {
    // `NaN > anything` is false, so the second line of defence was also open.
    // Both guards failing for the same reason is why neither surfaced it.
    expect(NaN > 1000000).toBe(false);
    expect('abc' <= 0).toBe(false);
    expect('abc' < 1).toBe(false);
  });
});
