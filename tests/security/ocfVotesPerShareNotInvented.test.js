/**
 * Issue #1533: the OCF export silently reported a super-voting share class as
 * 1 vote per share.
 *
 *     // services/ocfExportService.js:115
 *     votes_per_share: sc.votesPerShare != null ? sc.votesPerShare : 1,
 *
 * Found during #798's live QA read against production. `ainative-studio`'s
 * `Class B Common (Founder Super-Voting)` carries NO votesPerShare field at
 * all, so the export emitted `votes_per_share: 1` — identical to Class A
 * Common, for the one class whose entire purpose is a voting multiplier.
 *
 * WHY THIS IS WORSE THAN A BLANK FIELD
 *
 * A missing value a reader would question. A confident, plausible, wrong
 * number in a standards-format export is the shape that gets trusted
 * downstream. With 8,000,000 Class B shares against 500,000 Class A, the
 * difference between 1x and 10x is the difference between founders holding a
 * modest majority of votes and overwhelming control — so any governance or
 * voting-threshold calculation derived from the export is wrong by that
 * factor, with nothing in the document indicating it.
 *
 * THE FIX, AND WHY IT IS OMISSION RATHER THAN A BETTER DEFAULT
 *
 * `default: 1` is declared on the model and is correct for common stock. It is
 * actively wrong for a super-voting class — so "apply the model default" would
 * fix the missing field while keeping the wrong answer. There is no default
 * that is right for both, because the value is a fact about the company's
 * charter rather than a property of the schema.
 *
 * So when the source field is absent the key is omitted: a consumer sees the
 * data is not stated rather than being told something false. An export that
 * declines to assert a governance-critical value is strictly better than one
 * that invents it.
 *
 * WHAT THIS DELIBERATELY DOES NOT TOUCH
 *
 * The sibling defaults two lines up — `parValue: 0` and `pricePerShare: 0` —
 * are left alone. Those are defensible: par value is genuinely 0 for most
 * modern common stock, and an unpriced class legitimately has no price per
 * share, so 0 is a reasonable reading of absence rather than an invention. The
 * voting multiplier has no such natural zero. Changing all three because they
 * share a syntax would be the wrong generalisation.
 *
 * Nor does this write the real multiplier into the data — that needs the
 * charter and an operator, and is tracked on #1533.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.unmock('../../services/ocfExportService');

const ocfExportService = require('../../services/ocfExportService');

/** Reach the mapper however the service exposes it. */
function mapShareClass(sc) {
  const fn =
    ocfExportService.mapShareClass
    || (ocfExportService._test && ocfExportService._test.mapShareClass);
  if (typeof fn !== 'function') {
    throw new Error('mapShareClass is not reachable from ocfExportService exports');
  }
  return fn(sc);
}

/** The real production row that exposed this, minus votesPerShare. */
const CLASS_B_AS_STORED = {
  shareClassId: 'SC-CLASS-B',
  name: 'Class B Common (Founder Super-Voting)',
  classType: 'common',
  companyId: 'ainative-studio',
  issuedShares: '8000000',
  authorizedShares: '8000000',
  parValue: '0',
  pricePerShare: '',
  totalInvested: '',
};

describe('#1533 the OCF export does not invent a voting multiplier', () => {
  it('omits votes_per_share when the source field is absent', () => {
    const ocf = mapShareClass(CLASS_B_AS_STORED);

    // The bug: this was 1, indistinguishable from a genuine single-vote class.
    expect(ocf.votes_per_share).toBeUndefined();
    expect('votes_per_share' in ocf).toBe(false);
  });

  it('emits the real value when it IS present', () => {
    const ocf = mapShareClass({ ...CLASS_B_AS_STORED, votesPerShare: 10 });
    expect(ocf.votes_per_share).toBe(10);
  });

  it('emits 1 when 1 is what the data actually says', () => {
    // Absence and a deliberate 1 must be distinguishable. A class genuinely
    // recorded as single-vote should still say so.
    const ocf = mapShareClass({ ...CLASS_B_AS_STORED, votesPerShare: 1 });
    expect(ocf.votes_per_share).toBe(1);
  });

  it('emits 0 for a non-voting class rather than treating it as absent', () => {
    // 0 is falsy, so a `||` style check would silently promote a non-voting
    // class to one vote per share — the same bug in the opposite direction.
    const ocf = mapShareClass({ ...CLASS_B_AS_STORED, votesPerShare: 0 });
    expect(ocf.votes_per_share).toBe(0);
  });

  it('still maps everything else about the class', () => {
    // The omission must not swallow the rest of the record.
    const ocf = mapShareClass(CLASS_B_AS_STORED);
    expect(ocf.id).toBe('SC-CLASS-B');
    expect(ocf.object_type).toBe('STOCK_CLASS');
    expect(ocf.name).toBe('Class B Common (Founder Super-Voting)');
    expect(ocf.class_type).toBe('COMMON');
    expect(ocf.shares_issued).toBe('8000000');
  });
});

describe('#1533 the sibling defaults are deliberately unchanged', () => {
  // Left alone on purpose: par value is genuinely 0 for most modern common
  // stock, and an unpriced class legitimately has no price per share, so 0
  // reads as a fair interpretation of absence. The voting multiplier has no
  // such natural zero. Pinned so a later "consistency" pass does not change
  // all three because they share a syntax.
  it('par_value still defaults to 0 when absent', () => {
    const { parValue, ...withoutPar } = CLASS_B_AS_STORED;
    const ocf = mapShareClass(withoutPar);
    expect(ocf.par_value.amount).toBe('0');
  });

  it('price_per_share still defaults to 0 when absent', () => {
    const { pricePerShare, ...withoutPrice } = CLASS_B_AS_STORED;
    const ocf = mapShareClass(withoutPrice);
    expect(ocf.price_per_share.amount).toBe('0');
  });
});
