'use strict';

/**
 * Issue #1889 — the READ-MODIFY-WRITE member of the string-concatenation
 * family, which is strictly worse than the read-side sums already fixed.
 *
 * ZeroDB returns numeric fields as STRINGS for real rows (#1220, measured
 * against live production data), the base model does not enforce declared
 * schema types (#1189), and `+` on strings CONCATENATES. `x || 0` does not
 * coerce — `'3' || 0` is the string `'3'` — which is the idiom that let every
 * prior instance of this family survive review.
 *
 * WHY THIS SUB-SHAPE IS THE SEVERE ONE
 *
 * Every instance fixed so far (#1772, #1779, #1800, #1811, #1829, #1859) was a
 * read-side aggregation: recomputed from scratch on each request, so the
 * corruption lived only in that one response. These sites read a stored
 * counter, add to it, and WRITE IT BACK — so the corruption is persisted and
 * COMPOUNDS. The value grows one digit per operation and never holds a true
 * count again. There is no self-correcting path.
 *
 * And one of them changes a security decision rather than a displayed number:
 *
 *   softBounceCount   threshold is 3 (emailTrackingService.js:17), but the
 *                     measured behaviour was suppression on bounce TWO:
 *
 *                       bounce 1  -> stored 1      (numeric, correct)
 *                       bounce 2  -> "1"  + 1 = "11"   >= 3  -> SUPPRESSED
 *                       bounce 3  -> "11" + 1 = "111"  >= 3  -> SUPPRESSED
 *
 * A soft bounce is by definition transient — a full mailbox, a greylist, a
 * server hiccup. So a real stakeholder or investor was permanently added to
 * the suppression list after two transient failures and silently stopped
 * receiving cap-table notifications. The stored count also read 11 where the
 * truth was 2, and `softBounceCount` is the only evidence that exists for
 * "how many times did we actually fail to reach this address".
 *
 * WHAT THE EXISTING GUARD DID AND DID NOT SEE — measured, not assumed
 *
 * I ran #1811's own `currentFindings()` against main before writing this.
 * The six READ-SIDE sites here were ALREADY REPORTED by it, and had been for
 * as long as it existed:
 *
 *   models/EmailTracking.js:316/317          totalOpens/totalClicks += r.*Count
 *   services/emailTrackingService.js:668/669 opens/clicks += email.*Count
 *   services/emailTrackingService.js:688/689 reduce(sum) += e.*Count
 *
 * They sat reported and unfixed while that suite passed on every run, because
 * its assertion is an exact match on a TOTAL (`EXPECTED = 136`), not on the
 * SET of sites. That mechanism is right and was chosen for a documented reason
 * (#1826's stale ceiling) — but 136 green is indistinguishable from 136
 * reviewed, which is why nobody could tell that six of them were a live
 * wrong-policy defect in a mailing path rather than a `duration` false
 * positive.
 *
 * The three READ-MODIFY-WRITE sites are genuinely invisible to it, and not via
 * any of its four documented exclusions: `const n = (x.f || 0) + 1` is a plain
 * BinaryExpression in a VariableDeclarator, and `obj.v = (x.v || 1) + 1` is an
 * `=` assignment — neither is `+=` nor a `reduce`. So the shape the detector
 * cannot see is the shape that persists the corruption.
 *
 * WHY THESE TESTS ARE BEHAVIOURAL AND NOT A SECOND LEDGER
 *
 * #1859's conclusion, which I am following rather than re-deriving: a shape
 * pass cannot do dataflow, so the guard for what it cannot see has to assert
 * OUTPUT. Every case below feeds STRING-valued fields — exactly what ZeroDB
 * returns — and asserts the computed number, so it fails on the real defect
 * and cannot be satisfied by adding a coercion in the wrong place.
 *
 * Note `models/EmailTracking.js:153-165` getEngagementScore reads the same two
 * fields and is SAFE: `Math.min(openCount, 5)` coerces and `clickCount * 2`
 * coerces, because `*` is not `+`. Covered below anyway, as a regression pin —
 * anyone grepping `openCount` lands there and should not "fix" it.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const emailTrackingService = require('../../services/emailTrackingService');

/**
 * Three tracking rows as ZeroDB actually returns them: every numeric field a
 * STRING. 3+2+5 = 10 opens, 1+0+2 = 3 clicks across 3 emails.
 */
const ZERODB_ROWS = [
  {
    row_id: 'r1', companyId: 'c1', recipientEmail: 'a@x.com', templateId: 't1',
    status: 'opened', openCount: '3', clickCount: '1',
  },
  {
    row_id: 'r2', companyId: 'c1', recipientEmail: 'b@x.com', templateId: 't1',
    status: 'delivered', openCount: '2', clickCount: '0',
  },
  {
    row_id: 'r3', companyId: 'c1', recipientEmail: 'c@x.com', templateId: 't2',
    status: 'clicked', openCount: '5', clickCount: '2',
  },
];

beforeEach(() => {
  jest.resetAllMocks();
});

// ---------------------------------------------------------------------------
// A1 — the one that changes a policy decision, not a displayed number
// ---------------------------------------------------------------------------

describe('#1889 soft-bounce suppression honours its configured threshold', () => {
  const SUPPRESSION = {
    row_id: 's1', email: 'bouncer@x.com', suppressed: false,
  };

  const bounceWith = async (storedCount) => {
    databaseAdapter.findOne.mockResolvedValue({
      ...SUPPRESSION, softBounceCount: storedCount,
    });
    databaseAdapter.findByIdAndUpdate.mockImplementation((_m, _k, update) => update);
    await emailTrackingService.handleBounce({
      email: 'bouncer@x.com', type: 'soft', reason: 'mailbox full',
    });
    return databaseAdapter.findByIdAndUpdate.mock.calls[0][2];
  };

  it('stores a real count, not a concatenation, on the second bounce', async () => {
    // The stored value is the STRING '1' — what ZeroDB returns for the row
    // created numerically on the first bounce.
    const update = await bounceWith('1');

    expect(update.softBounceCount).toBe(2);
    // Explicitly not the concatenation, named so a future reader sees the
    // actual defect rather than inferring it from a passing equality.
    expect(update.softBounceCount).not.toBe('11');
  });

  it('does NOT suppress on the second bounce — the threshold is 3', async () => {
    // This is the whole point. A transient mailbox-full twice is not grounds
    // for permanently dropping a stakeholder off cap-table notifications.
    const update = await bounceWith('1');

    expect(update.suppressed).toBeUndefined();
    expect(update.suppressionReason).toBeUndefined();
  });

  it('still does NOT suppress on a stored string count of 2 reaching 3... it DOES', async () => {
    // Anti-vacuity for the guard above: the fix must not simply stop
    // suppressing. At the configured threshold it must still fire.
    const update = await bounceWith('2');

    expect(update.softBounceCount).toBe(3);
    expect(update.suppressed).toBe(true);
    expect(update.suppressionReason).toBe('soft_bounce_threshold');
  });

  it('suppresses beyond the threshold too', async () => {
    const update = await bounceWith('7');

    expect(update.softBounceCount).toBe(8);
    expect(update.suppressed).toBe(true);
  });

  it('counts from 0 when the stored field is absent, null or non-numeric', async () => {
    // #1189: the field can arrive absent, null, or as garbage and nothing
    // upstream rejected it. None of those may become NaN, which would
    // propagate silently through every later comparison.
    for (const stored of [undefined, null, '', 'not-a-number', NaN]) {
      jest.clearAllMocks();
      const update = await bounceWith(stored);
      expect(update.softBounceCount).toBe(1);
      expect(Number.isFinite(update.softBounceCount)).toBe(true);
      expect(update.suppressed).toBeUndefined();
    }
  });

  it('a hard bounce still suppresses immediately, unchanged', async () => {
    // The hard-bounce path is a different branch and must not be disturbed.
    databaseAdapter.findOne.mockResolvedValue(null);
    databaseAdapter.create.mockImplementation((_m, doc) => doc);

    const result = await emailTrackingService.handleBounce({
      email: 'dead@x.com', type: 'hard', reason: 'no such user',
    });

    expect(result).toBeTruthy();
    expect(databaseAdapter.findByIdAndUpdate).not.toHaveBeenCalled();
  });

  it('a first-ever soft bounce still creates the row with a numeric 1', async () => {
    databaseAdapter.findOne.mockResolvedValue(null);
    databaseAdapter.create.mockImplementation((_m, doc) => doc);

    await emailTrackingService.handleBounce({
      email: 'new@x.com', type: 'soft', reason: 'greylisted',
    });

    const [, doc] = databaseAdapter.create.mock.calls[0];
    expect(doc.softBounceCount).toBe(1);
    expect(doc.suppressed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// B1 — engagement report: the 108-opens-per-email case
// ---------------------------------------------------------------------------

describe('#1889 engagement report sums opens and clicks as numbers', () => {
  beforeEach(() => {
    databaseAdapter.find.mockResolvedValue(ZERODB_ROWS);
  });

  it('totals are numbers with the true values, not concatenations', async () => {
    const report = await emailTrackingService.getEngagementReport('c1');

    expect(report.totalOpens).toBe(10);
    expect(report.totalClicks).toBe(3);
    // The measured pre-fix values, named explicitly. A `toBe(10)` alone would
    // not tell a future reader what was wrong.
    expect(report.totalOpens).not.toBe('0325');
    expect(report.totalClicks).not.toBe('0102');
  });

  it('average rates are the real averages, not ~33x too high', async () => {
    const report = await emailTrackingService.getEngagementReport('c1');

    // 10 opens / 3 emails. Pre-fix this was 108.33 — i.e. the report claimed
    // 108 opens per email sent, rendered as a confident two-decimal number
    // because the division coerces. Nothing looked broken, which is why it
    // survived.
    expect(report.averageOpenRate).toBeCloseTo(3.33, 2);
    expect(report.averageClickRate).toBeCloseTo(1, 2);
    expect(report.averageOpenRate).not.toBeCloseTo(108.33, 1);
  });

  it('a MODERATELY engaged recipient is not misreported as highly engaged', async () => {
    // THIS CASE WAS REWRITTEN AFTER A MUTATION TEST CAUGHT IT BEING VACUOUS,
    // and the reason is worth recording because it is a trap for anyone adding
    // a case here.
    //
    // My first version gave each recipient ONE email: 'high@x.com' with
    // openCount '4'. That cannot fail. `0 + '4'` is the string '04', and
    // '04' / 1 coerces to 4 — the same number, hence the same bucket. The
    // test passed identically with the fix reverted.
    //
    // The bug only changes a BUCKET when a recipient has SEVERAL emails, so
    // the concatenation accumulates across them. 1 open across 4 emails is a
    // true rate of 0.25 — MODERATE — but accumulates to '01000', a rate of
    // 250, which is HIGH:
    //
    //   correct:  opens 1        rate 0.25  -> moderatelyEngaged
    //   pre-fix:  opens '01000'  rate 250   -> highlyEngaged
    //
    // So the real-world harm is the one that matters commercially: a
    // low-engagement recipient reported as highly engaged, which is the
    // opposite of what this report is consulted for.
    databaseAdapter.find.mockResolvedValue([
      { recipientEmail: 'moderate@x.com', openCount: '1', clickCount: '0' },
      { recipientEmail: 'moderate@x.com', openCount: '0', clickCount: '0' },
      { recipientEmail: 'moderate@x.com', openCount: '0', clickCount: '0' },
      { recipientEmail: 'moderate@x.com', openCount: '0', clickCount: '0' },
      { recipientEmail: 'zero@x.com', openCount: '0', clickCount: '0' },
    ]);

    const report = await emailTrackingService.getEngagementReport('c1');

    expect(report.moderatelyEngaged).toBe(1);
    expect(report.highlyEngaged).toBe(0);
    expect(report.notEngaged).toBe(1);
  });

  it('a genuinely highly-engaged recipient still lands in highlyEngaged', async () => {
    // Anti-vacuity for the case above: the fix must not simply stop promoting
    // anyone. 3 opens across 2 emails is a true rate of 1.5.
    databaseAdapter.find.mockResolvedValue([
      { recipientEmail: 'high@x.com', openCount: '2', clickCount: '1' },
      { recipientEmail: 'high@x.com', openCount: '1', clickCount: '0' },
      { recipientEmail: 'zero@x.com', openCount: '0', clickCount: '0' },
      { recipientEmail: 'zero2@x.com', openCount: '0', clickCount: '0' },
    ]);

    const report = await emailTrackingService.getEngagementReport('c1');

    expect(report.highlyEngaged).toBe(1);
    expect(report.notEngaged).toBe(2);
    // A string '0' is falsy-ish in none of the ways that matter here: '0' > 0
    // is false, so a zero-open recipient was already bucketed correctly. The
    // defect was the OTHER direction — nonzero recipients inflating — so pin
    // both ends.
    expect(report.moderatelyEngaged).toBe(0);
  });

  it('a recipient with several emails averages across them correctly', async () => {
    // Two rows for one address: 3 + 5 = 8 opens over 2 emails = 4.0. Pre-fix
    // this accumulated to '035' and divided to 17.5.
    databaseAdapter.find.mockResolvedValue([
      { recipientEmail: 'same@x.com', openCount: '3', clickCount: '0' },
      { recipientEmail: 'same@x.com', openCount: '5', clickCount: '0' },
    ]);

    const report = await emailTrackingService.getEngagementReport('c1');

    expect(report.totalOpens).toBe(8);
    expect(report.totalRecipients).toBe(1);
    expect(report.averageOpenRate).toBeCloseTo(4, 2);
  });

  it('an empty company reports zeros, not NaN', async () => {
    databaseAdapter.find.mockResolvedValue([]);

    const report = await emailTrackingService.getEngagementReport('c1');

    expect(report.totalOpens).toBe(0);
    expect(report.averageOpenRate).toBe(0);
    expect(Number.isNaN(report.averageOpenRate)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// A2 / A3 — the other two compounding counters
// ---------------------------------------------------------------------------

describe('#1889 report counters increment relatively, not by concatenation', () => {
  it('ReportTemplate.version advances by one from a stored STRING version', async () => {
    const reportLibraryService = require('../../services/reportLibraryService');

    // '3' is what ZeroDB returns for a template already edited twice.
    databaseAdapter.findOne.mockResolvedValue({
      row_id: 't1', templateId: 'TPL-ABC', version: '3', name: 'q',
    });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

    await reportLibraryService.updateTemplate('TPL-ABC', { name: 'renamed' });

    const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
    expect(update.version).toBe(4);
    expect(update.version).not.toBe('31');
  });

  it('an absent version still becomes 2, not 1 — the || 1 fallback survives', async () => {
    // numericField's fallback is NOT an ES default parameter precisely so this
    // is expressible: the original `(existing.version || 1) + 1` treats an
    // absent version as 1, and numericField(x) alone would make it 0, giving
    // a first edit version 1 instead of 2.
    const reportLibraryService = require('../../services/reportLibraryService');

    for (const stored of [undefined, null, '', 'garbage']) {
      jest.clearAllMocks();
      databaseAdapter.findOne.mockResolvedValue({
        row_id: 't1', templateId: 'TPL-ABC', version: stored,
      });
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

      await reportLibraryService.updateTemplate('TPL-ABC', { name: 'x' });

      const [, , update] = databaseAdapter.findByIdAndUpdate.mock.calls[0];
      expect(update.version).toBe(2);
    }
  });

});
