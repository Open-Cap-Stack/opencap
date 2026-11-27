'use strict';

/**
 * Issue #2037 — `monthsOld` for a company with no 409A on record.
 *
 * `checkStaleness` returns `Infinity`, which is the honest in-process value and
 * is load-bearing: `getUrgency` is a ladder of `>` comparisons and
 * `Infinity > 24` is what makes the no-409A company `critical`. But
 * `JSON.stringify` has no representation for `Infinity` and emits `null`, so
 * `GET /api/v1/valuations/409a/staleness-check` sent `monthsOld: null` for the
 * single highest-urgency case the endpoint exists to flag — while a company
 * 46.9 months stale sent `46.9`.
 *
 * The cases below assert BOTH halves, because a fix that only satisfies one is
 * worse than the bug:
 *
 *   - the wire shape carries a usable signal (`monthsOldIsUnbounded`), and
 *   - `urgency` is still `critical`, computed from the raw `Infinity`.
 *
 * That second half is the one worth guarding. The obvious one-line fix —
 * returning `null` from `checkStaleness` — makes `null > 24`, `null > 12` and
 * `null > 9` all false, so with no trigger events the highest-urgency company
 * reports `'low'`. A presentation defect would become a wrong decision: the
 * #1873 shape, where a confident non-answer is believed because it occupies a
 * numeric field. These tests fail on that fix, which is the point.
 *
 * SERIALISATION IS ASSERTED THROUGH A REAL `JSON.stringify` ROUND TRIP, not on
 * the in-process object. The whole defect lives in that boundary, so a test
 * that inspects the returned value and never serialises it cannot see it —
 * which is why the existing suite (`valuation409ATriggerService.test.js`, 154
 * lines) passes with the bug present: it has no case for the no-409A path at
 * all, and its `analyzeStaleness` cases all supply a real date.
 */

const svc = require('../../../services/valuation409ATriggerService');

/** What a client actually receives from `res.json(result)`. */
function overTheWire(value) {
  return JSON.parse(JSON.stringify(value));
}

const NO_VALUATION = { companyId: 'COMP-1', lastValuationDate: null, recentEvents: [] };

describe('#2037 the no-409A case survives JSON serialisation', () => {
  it('sends an explicit unbounded flag, not a bare null', async () => {
    const wire = overTheWire(await svc.analyzeStaleness(NO_VALUATION));

    // `monthsOld` stays null — inventing a number would be inventing an age —
    // but it is no longer indistinguishable from a missing field.
    expect(wire.staleness.monthsOld).toBeNull();
    expect(wire.staleness.monthsOldIsUnbounded).toBe(true);
  });

  it('still reports critical urgency, computed from the raw Infinity', async () => {
    // THE GUARD. Returning `null` from checkStaleness instead would make every
    // `getUrgency` rung false and downgrade this to 'low'.
    const result = await svc.analyzeStaleness(NO_VALUATION);
    expect(result.urgency).toBe('critical');
    expect(overTheWire(result).urgency).toBe('critical');
  });

  it('keeps the rest of the staleness payload intact', async () => {
    const wire = overTheWire(await svc.analyzeStaleness(NO_VALUATION));

    expect(wire.isStale).toBe(true);
    expect(wire.staleness.isStale).toBe(true);
    expect(wire.staleness.daysRemaining).toBe(0);
    expect(wire.staleness.triggerReason).toBe('No 409A valuation on record');
    expect(wire.recommendedAction).toBe('initiate_409a_valuation');
  });

  it('marks a real valuation as bounded, so the flag is not always true', async () => {
    // Without this, a fix that hardcodes `monthsOldIsUnbounded: true` passes.
    const wire = overTheWire(await svc.analyzeStaleness({
      companyId: 'COMP-1',
      lastValuationDate: new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString(),
      recentEvents: [],
    }));

    expect(wire.staleness.monthsOldIsUnbounded).toBe(false);
    expect(typeof wire.staleness.monthsOld).toBe('number');
    expect(wire.staleness.monthsOld).toBeGreaterThan(12);
  });

  it('a fresh valuation is bounded and not stale', async () => {
    const wire = overTheWire(await svc.analyzeStaleness({
      companyId: 'COMP-1',
      lastValuationDate: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      recentEvents: [],
    }));

    expect(wire.staleness.monthsOldIsUnbounded).toBe(false);
    expect(wire.isStale).toBe(false);
    expect(wire.urgency).toBe('low');
  });

  it('the unbounded case outranks every bounded one, which is the user-visible point', async () => {
    // The consequence that made this worth fixing: a consumer sorting by
    // "how overdue" must be able to put "never had one" first. With a bare
    // null it sorts wherever null sorts — last, in a descending numeric sort.
    const none = overTheWire(await svc.analyzeStaleness(NO_VALUATION));
    const stale = overTheWire(await svc.analyzeStaleness({
      companyId: 'COMP-1',
      lastValuationDate: '2021-01-01T00:00:00.000Z',
      recentEvents: [],
    }));

    const rank = (s) => (s.monthsOldIsUnbounded ? Number.POSITIVE_INFINITY : s.monthsOld);
    expect(rank(none.staleness)).toBeGreaterThan(rank(stale.staleness));
  });
});

describe('#2037 checkStaleness still returns the raw value its consumers need', () => {
  it('returns Infinity, not null, for no valuation on record', () => {
    // Deliberately unchanged. `getUrgency` depends on it, and the conversion
    // belongs at the one serialisation boundary rather than at the source.
    const result = svc.checkStaleness(null);
    expect(result.monthsOld).toBe(Infinity);
    expect(result.isStale).toBe(true);
  });

  it('treats every absent-date spelling as unbounded', () => {
    for (const absent of [null, undefined, '']) {
      const result = svc.checkStaleness(absent);
      expect(result.monthsOld).toBe(Infinity);
      expect(result.isStale).toBe(true);
    }
  });

  it('returns a finite number for a real date', () => {
    const result = svc.checkStaleness('2024-01-01T00:00:00.000Z');
    expect(Number.isFinite(result.monthsOld)).toBe(true);
  });
});

describe('#2037 toSerialisableStaleness, the one conversion', () => {
  it('converts Infinity to null plus a flag', () => {
    const out = svc.toSerialisableStaleness({
      isStale: true, monthsOld: Infinity, daysRemaining: 0, triggerReason: 'x',
    });
    expect(out.monthsOld).toBeNull();
    expect(out.monthsOldIsUnbounded).toBe(true);
  });

  it('leaves a finite number alone', () => {
    const out = svc.toSerialisableStaleness({
      isStale: false, monthsOld: 3.5, daysRemaining: 100, triggerReason: null,
    });
    expect(out.monthsOld).toBe(3.5);
    expect(out.monthsOldIsUnbounded).toBe(false);
  });

  it('treats 0 months as bounded, since 0 is a real age', () => {
    // The `|| 0` / falsy-check trap this repo keeps paying for (#1873's class):
    // a valuation dated today is 0 months old, which must not read as absent.
    const out = svc.toSerialisableStaleness({
      isStale: false, monthsOld: 0, daysRemaining: 365, triggerReason: null,
    });
    expect(out.monthsOld).toBe(0);
    expect(out.monthsOldIsUnbounded).toBe(false);
  });

  it('reports NaN as unbounded rather than letting it serialise to a silent null', () => {
    // NaN also stringifies to `null`, and a NaN age is a bug rather than an
    // unbounded one. No path produces it today; reporting it as unbounded is
    // the safe direction for an urgency signal, and the guard costs nothing.
    const out = svc.toSerialisableStaleness({
      isStale: true, monthsOld: NaN, daysRemaining: 0, triggerReason: 'x',
    });
    expect(out.monthsOld).toBeNull();
    expect(out.monthsOldIsUnbounded).toBe(true);
  });

  it('reports -Infinity as unbounded too', () => {
    const out = svc.toSerialisableStaleness({
      isStale: true, monthsOld: -Infinity, daysRemaining: 0, triggerReason: 'x',
    });
    expect(out.monthsOldIsUnbounded).toBe(true);
  });

  it('passes a non-object through rather than throwing', () => {
    expect(svc.toSerialisableStaleness(null)).toBeNull();
    expect(svc.toSerialisableStaleness(undefined)).toBeUndefined();
  });

  it('does not mutate its input', async () => {
    // `analyzeStaleness` computes `urgency` from the raw object BEFORE
    // converting. If the conversion mutated in place, the order of those two
    // lines would become load-bearing in a way nothing states.
    const raw = svc.checkStaleness(null);
    svc.toSerialisableStaleness(raw);
    expect(raw.monthsOld).toBe(Infinity);
  });
});
