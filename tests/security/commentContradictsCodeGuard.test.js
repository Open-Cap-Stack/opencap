/**
 * Issue #1002: flag a comment that claims a fix the adjacent code does not
 * implement.
 *
 * WHY THIS BUG CLASS IS WORSE THAN AN ORDINARY ONE
 *
 * The #984 class is self-concealing: the artifact that would normally prompt a
 * second look is the thing that is wrong. Confident prose citing a real issue
 * number actively suppresses the next reader's suspicion. Six controllers ended
 * up reading as fixed while behaving as broken, one of them on a money path.
 *
 * THREE INCIDENTS, NOT TWO
 *
 *   1. #984 — a #970 sweep updated the explanatory comments in six controllers
 *      and left the conditionals untouched, e.g. tenderOfferController's
 *      assertOfferAccess explaining that indeterminable tenancy is now denied,
 *      directly above `if (offer.companyId && offer.companyId !== caller)`.
 *   2. Direction 2 — routes/v1/safeRoutes.js and controllers/auditLogController.js
 *      described a leak that did NOT exist, which is a live liability because
 *      someone "simplifying" the code to match the prose would introduce it.
 *   3. kycController.js, found while fixing the last of #984 in PR #1465. Its
 *      exactMatch() carried a comment updated to cite #970/#875 and read as
 *      closed, above `if (row?.[k] === undefined || row?.[k] === null) return true`.
 *      Two QA passes on #984 disagreed about whether that file was fixed and the
 *      LATER one concluded it was, recommending closure. Acting on it would have
 *      closed the issue with the bug live.
 *
 * SCOPE, DELIBERATELY NARROW
 *
 * This is a targeted lint for the tenancy-comment family, not a general
 * "comments agree with code" checker — the latter is not tractable, and #1002
 * says so. The signature encoded here is mechanical: #970's entire content is
 * that the falsy-tenancy case must DENY, so a comment citing that rule sitting
 * within a few lines of a conditional that ALLOWS on falsy is a contradiction
 * by construction, with no judgement required.
 *
 * WHAT THIS DELIBERATELY DOES NOT CATCH, per #1002's own limits
 *
 *   1. Absence of a comment is not a signal. investorPortalController's two
 *      `|| 'default'` sites (#996) had no misleading comment at all. Silence is
 *      tolerated rather than treated as suspicious — otherwise the check floods
 *      and gets disabled.
 *   2. The data-flow class is out of reach. #959's hole was a dropped field
 *      three call frames from any comment. Only behavioural guards (#962)
 *      reach that.
 *   3. It is a heuristic over comment text, so legitimate historical narration
 *      — "this used to allow on falsy; #970 changed it" — is the SAME SHAPE as
 *      the thing being detected. The suppression therefore has to be precise,
 *      which is the hardest part of this and is handled below.
 *
 * HOW THE HISTORICAL-NARRATION PROBLEM IS SOLVED
 *
 * Not by keyword suppression ("previously", "used to"), which the broken
 * comments also contained — #984's tenderOffer text narrated history too. The
 * discriminator is the CODE, not the prose: the guard fires only when the
 * offending conditional is actually present. A comment describing a
 * deny-on-falsy rule above a conditional that denies on falsy is silent no
 * matter how it is worded, and a comment narrating the old behaviour above
 * corrected code is equally silent. Prose is used only to decide WHICH rule is
 * being claimed; whether the claim is false is decided by the code.
 */
process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_DIRS = ['controllers', 'services', 'routes', 'middleware', 'models', 'utils'];

/** Collect .js files under the scanned directories. */
function collectSources(dir, acc = []) {
  const full = path.join(REPO_ROOT, dir);
  if (!fs.existsSync(full)) return acc;
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      collectSources(rel, acc);
    } else if (entry.name.endsWith('.js')) {
      acc.push(rel);
    }
  }
  return acc;
}

const SOURCES = SCAN_DIRS.flatMap((d) => collectSources(d));

/**
 * A comment line that CLAIMS the deny-on-indeterminable-tenancy rule.
 *
 * Matches the issue numbers whose whole content is that rule, and the rule
 * stated in prose. Kept to this family on purpose: these are the citations
 * whose "characteristic fix" is mechanical enough to check.
 */
const CLAIMS_DENY_RULE = [
  /#970\b/,
  /#984\b/,
  /denies?\s+when\s+tenancy\s+is\s+indeterminable/i,
  /deny[- ]on[- ](?:null|indeterminable|absent)/i,
  /null\s+matches\s+everything/i,
];

/**
 * The conditional that ALLOWS when tenancy is falsy — the thing #970 forbids.
 *
 * `X.companyId && X.companyId !== Y` short-circuits to false when the first
 * term is falsy, so the guarded refusal is skipped and an untenanted resource
 * is allowed through. Also covers the optional-chained and aliased spellings,
 * and exactMatch's `=== null ... return true` variant found in kycController.
 */
const ALLOWS_ON_FALSY = [
  // if (x.companyId && x.companyId !== caller)
  /\b([A-Za-z_$][\w$]*)\??\.(companyId|company_id|ownerCompany|ownerCompanyId|parentCompanyId|ParentCompanyID)\s*&&\s*\1\??\.\2\s*!==/,
  // if (row?.[k] === undefined || row?.[k] === null) return true
  //
  // Scoped to a SUBSCRIPT access on the row being filtered — `row[k]`,
  // `row?.[k]`, `r.row_data[key]` — which is kycController's exactMatch shape.
  // An earlier, looser version of this pattern matched any
  // `X === null || X === undefined) return true` and produced a false positive
  // on reportSchedulingService.isVisibleTo:
  //
  //     if (callerCompanyId === null || callerCompanyId === undefined) return true;
  //     if (!schedule || !schedule.companyId) return false;      // <-- denies
  //
  // There the null check is on the CALLER's company, a documented
  // platform-caller sentinel, and the line immediately below denies on absent
  // RESOURCE tenancy — so the function obeys #970 exactly, and the comment
  // citing it is accurate. Requiring a subscript distinguishes "a field of the
  // row under inspection is absent" from "the caller has no company", which are
  // opposite situations that happen to share a syntax.
  /\[[^\]]+\]\s*===\s*(?:null|undefined)\s*\|\|[^;\n]*\[[^\]]+\]\s*===\s*(?:undefined|null)\s*\)\s*return\s+true/,
];

const isCommentLine = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);

/** Does this comment line claim the deny rule? */
const claimsDenyRule = (line) =>
  isCommentLine(line) && CLAIMS_DENY_RULE.some((re) => re.test(line));

/** Does this code line allow on falsy tenancy? */
const allowsOnFalsy = (line) =>
  !isCommentLine(line) && ALLOWS_ON_FALSY.some((re) => re.test(line));

/** How far a claim is taken to reach. A comment block sits directly above its code. */
const PROXIMITY = 25;

/**
 * Find contradictions: a deny-rule claim with an allow-on-falsy conditional
 * within PROXIMITY lines BELOW it.
 *
 * Only downward: a comment explains the code that follows it. Searching upward
 * too would flag a correct comment that happens to sit below an unrelated
 * legacy conditional elsewhere in the file.
 */
function findContradictions(relPath) {
  const lines = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8').split('\n');
  const hits = [];

  for (let i = 0; i < lines.length; i++) {
    if (!claimsDenyRule(lines[i])) continue;

    for (let j = i + 1; j <= Math.min(i + PROXIMITY, lines.length - 1); j++) {
      if (allowsOnFalsy(lines[j])) {
        hits.push({
          file: relPath,
          claimLine: i + 1,
          claimText: lines[i].trim().slice(0, 100),
          codeLine: j + 1,
          codeText: lines[j].trim().slice(0, 100),
        });
        break;
      }
    }
  }
  return hits;
}

describe('#1002 a comment must not claim a tenancy fix the adjacent code lacks', () => {
  it('scans a meaningful number of source files', () => {
    // A guard that silently scans nothing passes forever. #1082's lesson.
    expect(SOURCES.length).toBeGreaterThan(150);
  });

  it('finds no comment claiming the deny-on-indeterminable rule above code that allows on falsy', () => {
    const contradictions = SOURCES.flatMap(findContradictions);

    if (contradictions.length) {
      // eslint-disable-next-line no-console
      console.error(
        `\n${contradictions.length} comment/code contradiction(s) — the comment cites the ` +
        'deny-on-indeterminable-tenancy rule, the code below it ALLOWS on falsy:\n' +
        contradictions
          .map(
            (c) =>
              `  ${c.file}\n` +
              `    line ${c.claimLine} claims: ${c.claimText}\n` +
              `    line ${c.codeLine} does:   ${c.codeText}`
          )
          .join('\n') +
        '\n\nThis is the #984 shape: prose that reads as fixed above a conditional ' +
        'that short-circuits to false on falsy tenancy, so an untenanted resource ' +
        'is allowed through. Either apply the rule (delegate to ' +
        'isCompanyScopeSatisfied, or invert the falsy branch to deny) or remove the ' +
        'claim. Do NOT silence this by rewording the comment — the check is driven ' +
        'by the CODE, so a reworded comment above unfixed code still fires, which ' +
        'is the point.\n'
      );
    }

    expect(contradictions).toEqual([]);
  });
});

describe('#1002 the checker is non-vacuous — it fires on the real historical offenders', () => {
  // Reconstructed from the issue bodies and PR #1465, verbatim in the parts
  // that matter. A guard verified only by passing on a clean tree proves
  // nothing; these confirm it would have caught each real incident.

  /** Run the matchers over a literal source string. */
  function scanText(text) {
    const lines = text.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (!claimsDenyRule(lines[i])) continue;
      for (let j = i + 1; j <= Math.min(i + PROXIMITY, lines.length - 1); j++) {
        if (allowsOnFalsy(lines[j])) { hits.push({ claim: i + 1, code: j + 1 }); break; }
      }
    }
    return hits;
  }

  it('fires on #984\'s tenderOfferController text', () => {
    const before = `
  // Issue #970: a resource whose tenancy cannot be determined under ANY known
  // field is now DENIED to non-admins rather than allowed.
  const callerCompanyId = req.user?.companyId;
  if (offer.companyId && offer.companyId !== callerCompanyId) {
    return res.status(404).json({ message: 'Tender offer not found' });
  }
`;
    expect(scanText(before)).toHaveLength(1);
  });

  it('fires on #984\'s valuation409AController text (optional-chained)', () => {
    const before = `
  // Per #970, indeterminable tenancy now denies.
  if (valuation?.companyId && valuation.companyId !== callerCompanyId) {
    return null;
  }
`;
    expect(scanText(before)).toHaveLength(1);
  });

  it('fires on kycController\'s exactMatch text, the file #984\'s sweep missed', () => {
    const before = `
    // Issue #970 correction: an earlier version of this comment claimed such a
    // row "belongs to no tenant" and was therefore safe to keep. Production
    // disproved it. assertCompanyOwnership now reads those aliases and denies
    // when tenancy is indeterminable.
    if (row?.[k] === undefined || row?.[k] === null) return true;
`;
    // This is the one two QA passes disagreed about, where the later pass
    // concluded "fixed" and recommended closing #984.
    expect(scanText(before)).toHaveLength(1);
  });

  it('fires on an aliased tenancy field, not only literal companyId', () => {
    const before = `
  // #970: deny when tenancy is indeterminable.
  if (room.ownerCompany && room.ownerCompany !== callerCompanyId) {
    return deny();
  }
`;
    expect(scanText(before)).toHaveLength(1);
  });
});

describe('#1002 the checker stays silent on the shapes it must not flag', () => {
  function scanText(text) {
    const lines = text.split('\n');
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (!claimsDenyRule(lines[i])) continue;
      for (let j = i + 1; j <= Math.min(i + PROXIMITY, lines.length - 1); j++) {
        if (allowsOnFalsy(lines[j])) { hits.push(j + 1); break; }
      }
    }
    return hits;
  }

  it('is silent on the CORRECTED form — the same prose above fixed code', () => {
    // The discriminator is the code, not the wording. This is the single most
    // important case: if the fix is present, no phrasing should fire.
    const after = `
  // Issue #970: a resource whose tenancy cannot be determined under ANY known
  // field is now DENIED to non-admins rather than allowed.
  if (!isCompanyScopeSatisfied(offer, req.user)) {
    return res.status(404).json({ message: 'Tender offer not found' });
  }
`;
    expect(scanText(after)).toEqual([]);
  });

  it('is silent on historical narration above corrected code', () => {
    // #1002's limit 3: legitimate narration is the SAME SHAPE as the bug's
    // prose. Keyword suppression would have to guess; checking the code does
    // not. Note this comment even quotes the old conditional inline — and is
    // still silent, because the quote is on a comment line.
    const narrated = `
  // This used to read \`if (x.companyId && x.companyId !== caller)\`, which
  // allowed on falsy. #970 changed it: indeterminable tenancy now denies.
  if (!isCompanyScopeSatisfied(x, req.user)) return deny();
`;
    expect(scanText(narrated)).toEqual([]);
  });

  it('is silent when the conditional denies on falsy explicitly', () => {
    const explicit = `
  // #970: deny when tenancy is indeterminable.
  const owner = resourceCompanyId(resource);
  if (!owner) return deny();
  if (String(owner) !== String(callerCompanyId)) return deny();
`;
    expect(scanText(explicit)).toEqual([]);
  });

  it('is silent on an allow-on-falsy conditional with NO claiming comment', () => {
    // #1002's limit 1: absence of a comment is not a signal. This shape may
    // well be a bug, but it is the companyIdOverrideGuard / #996 family's job.
    // Flagging it here would flood and get the check disabled.
    const noComment = `
  const callerCompanyId = req.user?.companyId;
  if (offer.companyId && offer.companyId !== callerCompanyId) {
    return deny();
  }
`;
    expect(scanText(noComment)).toEqual([]);
  });

  it('is silent when the claim and the conditional are far apart', () => {
    const far = `
  // #970: deny when tenancy is indeterminable.
${'  // filler\n'.repeat(PROXIMITY + 5)}
  if (offer.companyId && offer.companyId !== caller) return deny();
`;
    // A comment explains nearby code. Unbounded reach would make any file
    // mentioning #970 anywhere flag every legacy conditional in it.
    expect(scanText(far)).toEqual([]);
  });

  it('is silent when the conditional sits ABOVE the claim', () => {
    // Comments explain what follows. Searching upward would flag a correct
    // comment that happens to sit below unrelated legacy code.
    const above = `
  if (offer.companyId && offer.companyId !== caller) return deny();
  // #970: deny when tenancy is indeterminable.
`;
    expect(scanText(above)).toEqual([]);
  });

  it('is silent on a comment that merely mentions an unrelated issue number', () => {
    const unrelated = `
  // Issue #1234: renamed the parameter for clarity.
  if (offer.companyId && offer.companyId !== caller) return deny();
`;
    // Only citations whose characteristic fix is mechanical are in scope. A
    // bare issue reference is not a claim about tenancy.
    expect(scanText(unrelated)).toEqual([]);
  });
});
