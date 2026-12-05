/**
 * Regression tests for #1228 — the only finding in this entire sweep that is
 * not about data access.
 *
 * `services/dataProcessing.js` called raw `eval()` on caller-shaped strings at
 * FOUR sites, each evaluating a condition or mapper against a `row` in scope.
 * That is a complete arbitrary-code-execution primitive in the Node process:
 * environment variables, other requests' data, the filesystem, outbound
 * network. Every other issue in this sweep was "reach data you shouldn't";
 * this one is "run code".
 *
 * TWO CORRECTIONS TO THE REPORT, verified independently because "dead code" is
 * the load-bearing part of the severity claim:
 *
 *   1. FOUR eval sites, not the two named. The report cites the filter/map
 *      transformations; `grep -n "eval("` also finds compliance rules (~579)
 *      and validation rules (~882), both taking `rule.condition`. Fixing only
 *      the named two would leave a complete RCE primitive in the same file —
 *      the half-fix shape that let #1041/#1042 survive an earlier sweep.
 *
 *   2. A ROUTE FILE DOES EXIST, and is not what makes this unreachable.
 *      `routes/v1/dataProcessingRoutes.js` declares real routes gated
 *      hasRole(['super_admin','admin']). What actually breaks reachability is
 *      a TWO-link gap, traced rather than assumed:
 *        a. that route file is not mounted in app.js; and
 *        b. dataProcessingController requires etlService, dataQualityService,
 *           batchProcessingService and streamProcessingService — NOT this
 *           module. All four load, and none requires this file or evals.
 *      So mounting the route would still not reach these evals. That is a
 *      better margin than "one app.js line away", and worth stating precisely
 *      rather than inflating.
 *
 * WHY AN EVALUATOR RATHER THAN DELETION. On #1147's Cypher passthrough I
 * recommended deleting the stack, because it cannot load at all and its
 * database was removed in Phase 6. Here the siblings are live, loadable and
 * routed, so the module plausibly has a future and replacing the mechanism
 * preserves the feature. Deleting the file on my own judgement would be a
 * product decision; replacing an eval is not.
 *
 * MY FIRST PROBE READ A CORRECT REFUSAL AS A PASS, and that is worth recording
 * because it is the same shape as several detector failures today.
 * `applyValidationRule` CATCHES a thrown refusal and records it as an error
 * entry rather than propagating it, and routes a failing row to `warnings`
 * unless `severity === 'error'`. So my first harness printed:
 *
 *   require('fs').writeFileSync(...)  -> RAN WITHOUT ERROR
 *   legitimate failing rule           -> errors: 0
 *
 * Both readings were wrong, and both looked like the fix had failed. The
 * handler's own error handling disguised correct behaviour. The lesson:
 * inspect the RESULT, never the absence of a throw — a swallowing caller makes
 * "no exception" meaningless in both directions.
 */

process.env.SKIP_DB_SETUP = 'true';

const fs = require('fs');
const os = require('os');
const path = require('path');

const dataProcessing = require('../../services/dataProcessing');

// A path the payloads try to create. Its absence after every attempt is the
// strongest single assertion in this file: not "an error was raised" but
// "nothing executed".
const RCE_MARKER = path.join(os.tmpdir(), '__rce_proof_1228');

const RCE_PAYLOADS = [
  [`require('fs').writeFileSync('${RCE_MARKER}','pwned')`, 'filesystem write'],
  ['process.env.ZERODB_API_KEY', 'credential read'],
  [`(()=>{require('child_process').execSync('touch ${RCE_MARKER}')})()`, 'shell execution'],
  ['row.__proto__.polluted = true', 'prototype pollution'],
  [`row.constructor.constructor('return process')().env`, 'constructor escape'],
  ['globalThis.leaked = 1', 'global write'],
  ['`${process.env.JWT_SECRET}`', 'template-literal exfiltration']
];

const validate = (condition, row, severity = 'error') =>
  dataProcessing.applyValidationRule([row], {
    condition,
    name: 'rule',
    message: 'failed',
    field: 'amount',
    severity
  });

const compliance = (condition, row) =>
  dataProcessing.applyComplianceRule([row], {
    condition,
    name: 'rule',
    description: 'd',
    severity: 'error',
    field: 'amount'
  });

const refusedBy = (result) => {
  const first = result.errors && result.errors[0];
  return Boolean(first && /rule error/i.test(first.message || ''));
};

describe('no eval() remains in dataProcessing (#1228)', () => {
  it('the source contains no eval call at all', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'dataProcessing.js'),
      'utf8'
    );
    // Strip comments: this file now EXPLAINS the removed evals, so a textual
    // check on the raw source would match my own prose and report the fix as
    // the bug — the third time that trap has fired on me today.
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).not.toMatch(/\beval\s*\(/);
    expect(code).not.toMatch(/new Function\s*\(/);
    // Anti-vacuity: the stripper must leave real code behind.
    expect(code).toContain('applyValidationRule');
    expect(code).toContain('evaluateCondition');
  });

  it('all FOUR original sites now use the evaluator', () => {
    // The report named two. A fix covering only those would leave a complete
    // primitive in the same file.
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'services', 'dataProcessing.js'),
      'utf8'
    );
    const code = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map((l) => l.replace(/\/\/.*$/, ''))
      .join('\n');

    expect(code).toContain('evaluateCondition(parameters.condition, row)');
    expect(code).toContain('evaluateMapper(parameters.mapper, row)');
    expect((code.match(/evaluateCondition\(rule\.condition, row\)/g) || []).length).toBe(2);
  });
});

describe('RCE payloads are inert, not merely errored (#1228)', () => {
  beforeEach(() => {
    try { fs.unlinkSync(RCE_MARKER); } catch { /* absent is the normal case */ }
    delete globalThis.leaked;
    delete Object.prototype.polluted;
  });

  afterAll(() => {
    try { fs.unlinkSync(RCE_MARKER); } catch { /* ignore */ }
  });

  it.each(RCE_PAYLOADS)('refuses %s as a validation rule (%s)', async (payload) => {
    const result = await validate(payload, { amount: 5 });

    expect(refusedBy(result)).toBe(true);
  });

  it.each(RCE_PAYLOADS)('refuses %s as a compliance rule (%s)', async (payload) => {
    // The site the report did not name. Same primitive, same refusal — but a
    // DIFFERENT observable shape, which my first version of this test got
    // wrong in the opposite direction to the validation one.
    //
    // applyValidationRule wraps each row in try/catch and records a refusal as
    // an error entry; applyComplianceRule has no try/catch, so the refusal
    // PROPAGATES as a rejection. So "did it throw?" is not a portable test of
    // the same property across two callers of the same evaluator — which is
    // exactly why the NOTHING EXECUTED assertions below are the real ones.
    await expect(compliance(payload, { amount: 5 })).rejects.toThrow(
      /Unsafe token|Unsupported|Unsafe property/
    );
  });

  it('NOTHING EXECUTED — no file written by any payload', async () => {
    // The strongest assertion here. Not "an error was raised" but "the side
    // effect never happened", which is the only thing that distinguishes a
    // real fix from a caught exception after the damage.
    for (const [payload] of RCE_PAYLOADS) {
      // Both callers, swallowing and propagating alike. Errors are caught here
      // on purpose: the assertion is about the SIDE EFFECT, not the control
      // flow — a caught exception after the damage would look identical to a
      // prevented one if we only checked for a throw.
      await validate(payload, { amount: 5 }).catch(() => {});
      await compliance(payload, { amount: 5 }).catch(() => {});
    }

    expect(fs.existsSync(RCE_MARKER)).toBe(false);
  });

  it('NOTHING EXECUTED — no prototype pollution and no global write', async () => {
    await validate('row.__proto__.polluted = true', { amount: 5 });
    await validate('globalThis.leaked = 1', { amount: 5 });

    expect({}.polluted).toBeUndefined();
    expect(globalThis.leaked).toBeUndefined();
  });

  it('refuses a dotted path through constructor/__proto__ even without tokens', async () => {
    // The property reader must refuse prototype traversal on its own, not only
    // via the token blocklist — a blocklist is a denylist and will be
    // incomplete, so the reader is the real control.
    const result = await validate('row.__proto__.x === 1', { amount: 5 });

    expect(refusedBy(result)).toBe(true);
  });
});

describe('the evaluator still does its job (#1228)', () => {
  // Failing closed on everything would be a different bug. #1007 broke SPV
  // lifecycle transitions exactly that way, so the legitimate cases are
  // asserted as carefully as the refusals.
  it('evaluates a passing comparison', async () => {
    const result = await validate('row.amount > 3', { amount: 5 });

    expect(result.errors).toHaveLength(0);
  });

  it('evaluates a FAILING comparison and records the error', async () => {
    const result = await validate('row.amount > 3', { amount: 1 });

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toBe('failed');
  });

  it('routes a failure to warnings when severity is not error', async () => {
    // The behaviour that made my first probe misread a correct result as 0
    // errors.
    const result = await validate('row.amount > 3', { amount: 1 }, 'warning');

    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
  });

  it.each([
    ['row.amount === 5', { amount: 5 }, true],
    ['row.amount !== 5', { amount: 5 }, false],
    ['row.status === \'active\'', { status: 'active' }, true],
    ['row.flag === true', { flag: true }, true],
    ['row.missing === null', { other: 1 }, false],
    ['row.amount <= 5', { amount: 5 }, true],
    ['row.amount < 5', { amount: 5 }, false]
  ])('handles %s correctly', async (condition, row, shouldPass) => {
    const result = await validate(condition, row);

    expect(result.errors).toHaveLength(shouldPass ? 0 : 1);
  });

  it('handles && conjunctions', async () => {
    expect((await validate('row.amount > 3 && row.amount < 10', { amount: 5 })).errors).toHaveLength(0);
    expect((await validate('row.amount > 3 && row.amount < 4', { amount: 5 })).errors).toHaveLength(1);
  });

  it('handles || disjunctions', async () => {
    expect((await validate('row.amount < 1 || row.amount > 3', { amount: 5 })).errors).toHaveLength(0);
    expect((await validate('row.amount < 1 || row.amount > 90', { amount: 5 })).errors).toHaveLength(1);
  });

  it('accepts a bare field reference without the row prefix', async () => {
    // The original eval'd strings used `row.x`; accepting both avoids breaking
    // any stored rule written the other way.
    expect((await validate('amount > 3', { amount: 5 })).errors).toHaveLength(0);
  });

  it('REFUSES parentheses rather than silently mis-grouping', async () => {
    // Precedence is left-to-right with no grouping. A caller relying on
    // parentheses gets an explicit refusal rather than a quietly different
    // answer — a partial parser that guesses is worse than one that declines.
    const result = await validate('(row.amount > 3) && row.amount < 10', { amount: 5 });

    expect(refusedBy(result)).toBe(true);
  });

  it('refuses an empty or non-string condition', async () => {
    expect(refusedBy(await validate('', { amount: 5 }))).toBe(true);
    expect(refusedBy(await validate(null, { amount: 5 }))).toBe(true);
  });
});

describe('the transformation paths use the evaluator too (#1228)', () => {
  // These are the two sites the report DID name, reached through
  // applyTransformation rather than asserted structurally.
  const fakeCollection = (rows) => ({
    where(fn) { return rows.filter(fn); },
    select(fn) { return rows.map(fn); },
    groupBy() { return this; },
    orderBy() { return this; },
    join() { return this; },
    first() { return rows[0]; }
  });

  it('filter applies a safe condition', async () => {
    const out = await dataProcessing.applyTransformation(
      fakeCollection([{ amount: 1 }, { amount: 9 }]),
      { type: 'filter', parameters: { condition: 'row.amount > 3' } }
    );

    expect(out).toEqual([{ amount: 9 }]);
  });

  it('filter THROWS on an injection payload rather than executing it', async () => {
    // applyTransformation has no try/catch of its own, so here the refusal
    // does propagate — the opposite of applyValidationRule, which is exactly
    // why reading "did it throw?" is not a portable test of the same property.
    await expect(
      dataProcessing.applyTransformation(
        fakeCollection([{ amount: 1 }]),
        { type: 'filter', parameters: { condition: `require('fs').readdirSync('/')` } }
      )
    ).rejects.toThrow(/Unsafe token|Unsupported/);
  });

  it('map applies a safe field reference', async () => {
    const out = await dataProcessing.applyTransformation(
      fakeCollection([{ amount: 1 }, { amount: 9 }]),
      { type: 'map', parameters: { mapper: 'row.amount' } }
    );

    expect(out).toEqual([1, 9]);
  });

  it('map refuses an arithmetic or call expression', async () => {
    // Narrow on purpose: a mapper that needs arithmetic gets an explicit
    // error rather than an eval. Refusing loudly is the point.
    await expect(
      dataProcessing.applyTransformation(
        fakeCollection([{ amount: 1 }]),
        { type: 'map', parameters: { mapper: 'row.amount * 2' } }
      )
    ).rejects.toThrow(/Unsupported mapper/);
  });
});

describe('reachability is recorded as executable fact (#1228)', () => {
  it('the only controller that could reach this module no longer exists (#1494)', () => {
    // This originally asserted the SECOND link of a two-link reachability gap:
    // controllers/dataProcessingController.js did not require this eval module,
    // so even mounting its (then-unmounted) route would not have reached these
    // evals. Under #1494 that controller — and its never-mounted route and
    // service chain — were DELETED as dead code, which removes the link
    // outright rather than merely keeping it absent. Asserting the file is gone
    // keeps the #1228 reachability analysis executable: if someone recreates
    // the controller, this fails and the analysis must be redone (the same
    // reason #1132 asserts its service touches no DB). services/dataProcessing.js
    // itself is a SEPARATE file and is intentionally untouched.
    expect(
      fs.existsSync(path.join(__dirname, '..', '..', 'controllers', 'dataProcessingController.js'))
    ).toBe(false);
  });

  it('stays greppable — no NUL bytes', () => {
    expect(
      fs.readFileSync(path.join(__dirname, '..', '..', 'services', 'dataProcessing.js')).includes(0)
    ).toBe(false);
  });
});
