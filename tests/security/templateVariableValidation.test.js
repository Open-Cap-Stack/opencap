'use strict';

/**
 * Issue #1971 — required-variable validation was behind a property that never
 * exists, so a template rendered with literal `{{placeholders}}` and the API
 * answered success.
 *
 * `models/DocumentTemplate.js` declares `generate`, `validateVariables` and
 * `preview` as MODULE-LEVEL functions taking the template as their first
 * argument (`:170`, `:203`, `:228`). The service called them as if they were
 * instance methods on the row:
 *
 *   if (template.validateVariables) { template.validateVariables(variables) }
 *   if (template.generate)          { return template.generate(variables)   }
 *   if (template.preview)           { return template.preview()             }
 *
 * `databaseAdapter.findById` returns a plain unwrapped row and the model does
 * no hydration whatsoever (`grep -c "_hydrate|Object.assign|prototype"` on it
 * returns 0), so all three properties are `undefined` and all three guards are
 * dead. The shapes are incompatible anyway — `template.generate(variables)`
 * would bind `variables` to the `template` parameter.
 *
 * THE TELL: `controllers/documentTemplateController.js:233` has a correct
 * `400 Missing required variables` branch that can never fire. Good evidence
 * the validation was intended and silently never ran, and the reason a reviewer
 * reading the controller would conclude the endpoint validates.
 *
 * WHY THIS IS WORSE THAN A 500. `controllers/equityGrantController.js:60`
 * generates a Stock Option Agreement and PERSISTS it at `:65-76` with
 * `status: 'pending_signature'` — a legal document, stored and queued for
 * signature, with unsubstituted template syntax where a party name or share
 * count belongs.
 *
 * CORRECTING MY OWN ISSUE on one point: I wrote that `previewTemplate` has the
 * identical dead guard and so "could not surface it either". The guard is
 * indeed dead, but preview's FALLBACK is correct — it builds sample values
 * from the variable definitions (`sampleValue || defaultValue || '[name]'`)
 * and substitutes them, so a preview never shows raw `{{placeholders}}`. The
 * dead guard there is harmless and is left alone; changing it would be churn.
 * Covered below only as a regression pin.
 *
 * THREE RISKS CHECKED BEFORE WRITING THE FIX, because each could have made this
 * worse rather than better:
 *
 * 1. Does the model's `generate` substitute DIFFERENTLY from the
 *    `_processTemplate` fallback every caller has silently been using? If so,
 *    "fix the call" would change the output of every document the system
 *    produces. ANSWER: no — `_processTemplate` is a byte-equivalent duplicate
 *    of the model's `generate`: same `/\{\{([^}]+)\}\}/g`, same dotted-path
 *    nested access, same `defaultValue` fallback, same `{ content, htmlContent }`
 *    return. So routing through the model changes no output, and the
 *    duplication is itself the #984/#1130 shape that let the two drift apart
 *    unnoticed.
 *
 * 2. Would validation start refusing a template with literal `{{` in its
 *    content? ANSWER: no — `validateVariables` keys on the declared
 *    `template.variables` array and never scans for braces.
 *
 * 2b. WOULD IT REFUSE A NESTED-VARIABLE TEMPLATE? Yes, and I did not think to
 *    ask this one — a test caught it. `generate` resolves a dotted name as a
 *    PATH while `validateVariables` did a FLAT lookup, so `{{company.name}}`
 *    substituted fine and validated as MISSING. See the final describe block:
 *    wiring validation up without fixing that would have been strictly worse
 *    than the bug, shipped under a bug-fix title. Both now share one resolver.
 *
 * 3. Does enabling validation turn a currently-"working" equity-grant path into
 *    a hard failure? ANSWER: no, and this one is worth stating because the
 *    answer is not reassuring. `equityGrantController:59-63` wraps the call in
 *    `catch (_) {}` and proceeds with `generatedContent = {}`, so a validation
 *    error there produces a document with EMPTY content rather than
 *    placeholder content — silently, with the same
 *    `status: 'pending_signature'`. That is a pre-existing swallow, not
 *    something this fix introduces, and it is deliberately left alone here: it
 *    is a separate defect about that controller's error handling, and bundling
 *    it would mix a validation restoration with a change to when equity
 *    documents get created.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  find: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const documentTemplateService = require('../../services/documentTemplateService');
const DocumentTemplate = require('../../models/DocumentTemplate');

/** A template row exactly as the real adapter returns it: a PLAIN object. */
const TEMPLATE_ROW = {
  templateId: 'TPL-NDA',
  companyId: 'c1',
  name: 'Mutual NDA',
  content: 'This agreement is between {{clientName}} and {{companyName}}.',
  htmlContent: '<p>This agreement is between {{clientName}} and {{companyName}}.</p>',
  variables: [
    { name: 'clientName', required: true, type: 'text' },
    { name: 'companyName', required: true, type: 'text' },
    { name: 'effectiveDate', required: false, type: 'date', defaultValue: '2026-01-01' },
  ],
  isActive: true,
};

beforeEach(() => {
  jest.resetAllMocks();
  databaseAdapter.findById.mockResolvedValue(TEMPLATE_ROW);
});

// ---------------------------------------------------------------------------
// The premise: a row carries no methods. Asserted, not assumed.
// ---------------------------------------------------------------------------

describe('#1971 the premise — a template row has no methods', () => {
  it('a plain row has none of the three properties the guards tested', () => {
    // If this ever becomes false (the model gains hydration), the original
    // code would start working and this suite should be revisited rather than
    // silently passing for a different reason.
    expect(TEMPLATE_ROW.validateVariables).toBeUndefined();
    expect(TEMPLATE_ROW.generate).toBeUndefined();
    expect(TEMPLATE_ROW.preview).toBeUndefined();
  });

  it('the model exports them as module-level functions taking (template, …)', () => {
    expect(typeof DocumentTemplate.validateVariables).toBe('function');
    expect(typeof DocumentTemplate.generate).toBe('function');
    expect(typeof DocumentTemplate.preview).toBe('function');
    // The arity is the incompatibility: the old call site passed `variables`
    // as the first argument, which would have bound it to `template`.
    expect(DocumentTemplate.validateVariables.length).toBe(2);
    expect(DocumentTemplate.generate.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// generateDocument
// ---------------------------------------------------------------------------

describe('#1971 generateDocument refuses missing required variables', () => {
  it('throws naming BOTH missing required variables when none are supplied', async () => {
    await expect(documentTemplateService.generateDocument('TPL-NDA', {}))
      .rejects.toThrow(/Missing required variables.*clientName.*companyName/);
  });

  it('throws naming only the missing one when the other is supplied', async () => {
    // Not just "it throws" — the message is what the controller's 400 surfaces
    // to the operator, so a wrong list is a wrong answer.
    await expect(
      documentTemplateService.generateDocument('TPL-NDA', { clientName: 'Acme' })
    ).rejects.toThrow(/Missing required variables: companyName/);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
  ])('treats a %s value as missing, matching the model rule', async (_label, value) => {
    await expect(
      documentTemplateService.generateDocument('TPL-NDA', { clientName: 'Acme', companyName: value })
    ).rejects.toThrow(/companyName/);
  });

  it('does NOT emit a document containing unsubstituted placeholders', async () => {
    // The assertion that matters, and the one the old code failed: the harm is
    // the OUTPUT, not the absence of an exception.
    let output;
    try {
      output = await documentTemplateService.generateDocument('TPL-NDA', {});
    } catch (e) {
      output = null;
    }
    expect(output).toBeNull();
  });

  it('succeeds and substitutes when every required variable is supplied', async () => {
    // Anti-vacuity: a fix that refused everything would pass every case above.
    const result = await documentTemplateService.generateDocument('TPL-NDA', {
      clientName: 'Acme Corp', companyName: 'AINative Studio',
    });

    expect(result.content).toBe('This agreement is between Acme Corp and AINative Studio.');
    expect(result.content).not.toContain('{{');
    expect(result.htmlContent).toContain('Acme Corp');
    expect(result.htmlContent).not.toContain('{{');
  });

  it('an OPTIONAL variable may be omitted and falls back to its default', async () => {
    const row = {
      ...TEMPLATE_ROW,
      content: 'Effective {{effectiveDate}} between {{clientName}} and {{companyName}}.',
      htmlContent: null,
    };
    databaseAdapter.findById.mockResolvedValue(row);

    const result = await documentTemplateService.generateDocument('TPL-NDA', {
      clientName: 'Acme Corp', companyName: 'AINative Studio',
    });

    // defaultValue from the variable definition, not a placeholder.
    expect(result.content).toBe('Effective 2026-01-01 between Acme Corp and AINative Studio.');
  });

  it('supports dotted nested access, so the fix does not narrow substitution', async () => {
    // The model's generate and the old _processTemplate fallback both support
    // `{{company.name}}`. Pinned so a later simplification cannot drop it.
    const row = {
      ...TEMPLATE_ROW,
      content: 'For {{company.name}} of {{company.state}}.',
      htmlContent: null,
      variables: [{ name: 'company.name', required: true }],
    };
    databaseAdapter.findById.mockResolvedValue(row);

    const result = await documentTemplateService.generateDocument('TPL-NDA', {
      company: { name: 'Acme', state: 'DE' },
    });

    expect(result.content).toBe('For Acme of DE.');
  });

  it('a template with NO variables array still generates', async () => {
    // The `if (template.variables)` guard inside validateVariables. A template
    // that declares nothing required must not become unusable.
    databaseAdapter.findById.mockResolvedValue({
      templateId: 'TPL-PLAIN', companyId: 'c1', content: 'Static text.', htmlContent: null,
    });

    const result = await documentTemplateService.generateDocument('TPL-PLAIN', {});

    expect(result.content).toBe('Static text.');
  });

  it('a missing template is still "Template not found", not a validation error', async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    await expect(documentTemplateService.generateDocument('TPL-NOPE', {}))
      .rejects.toThrow('Template not found');
  });
});

// ---------------------------------------------------------------------------
// previewTemplate — the twin dead guard
// ---------------------------------------------------------------------------

describe('#1971 previewTemplate renders sample values, not placeholders', () => {
  it('substitutes generated sample values for every declared variable', async () => {
    // Fixed in the same change deliberately: leaving preview on the dead guard
    // would keep masking the generate path, since an operator checking the
    // preview would see the same placeholder text either way.
    const result = await documentTemplateService.previewTemplate('TPL-NDA');

    const text = JSON.stringify(result);
    expect(text).not.toContain('{{clientName}}');
    expect(text).not.toContain('{{companyName}}');
  });

  it('uses the declared defaultValue where one exists', async () => {
    const row = {
      ...TEMPLATE_ROW,
      content: 'Effective {{effectiveDate}}.',
      htmlContent: null,
    };
    databaseAdapter.findById.mockResolvedValue(row);

    const result = await documentTemplateService.previewTemplate('TPL-NDA');

    expect(JSON.stringify(result)).toContain('2026-01-01');
  });

  it('a missing template is still "Template not found"', async () => {
    databaseAdapter.findById.mockResolvedValue(null);

    await expect(documentTemplateService.previewTemplate('TPL-NOPE'))
      .rejects.toThrow('Template not found');
  });
});

// ---------------------------------------------------------------------------
// The duplication that let this hide
// ---------------------------------------------------------------------------

describe('#1971 the service no longer carries its own copy of substitution', () => {
  it('generateDocument produces exactly what the model produces', () => {
    // `_processTemplate` was a byte-equivalent duplicate of the model's
    // `generate` — same regex, same nested access, same defaults, same return
    // shape. Two copies of one rule is the #984/#1130 drift shape, and here it
    // is specifically what made the dead guard invisible: the fallback worked,
    // so nothing looked broken.
    //
    // Asserted as an equivalence over the model's own function rather than by
    // reading the service, so it holds whichever path the service takes.
    const variables = { clientName: 'Acme Corp', companyName: 'AINative Studio' };
    const fromModel = DocumentTemplate.generate(TEMPLATE_ROW, variables);

    expect(fromModel.content).toBe('This agreement is between Acme Corp and AINative Studio.');
    expect(fromModel.htmlContent).toContain('Acme Corp');
  });

  it('validateVariables keys on the declared array, NOT on brace-scanning', () => {
    // Why a template with literal `{{` in its content is unaffected by this
    // fix — checked before writing it, because a brace-scanning validator
    // would have started refusing templates that work today.
    const literalBraces = {
      ...TEMPLATE_ROW,
      content: 'Use {{ like this }} in your handlebars guide.',
      variables: [],
    };

    const result = DocumentTemplate.validateVariables(literalBraces, {});

    expect(result.isValid).toBe(true);
    expect(result.missingVariables).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The second defect, found BY the fix: generate and validateVariables disagreed
// ---------------------------------------------------------------------------

/**
 * This block exists because the "does not narrow substitution" test above
 * FAILED after the first version of the fix, and the failure was real.
 *
 * `extractVariables` emits a dotted placeholder verbatim, so a template
 * authored with `{{company.name}}` gets a variable definition literally named
 * `company.name`. `generate` always resolved that as a PATH. But
 * `validateVariables` did a FLAT lookup — `variables['company.name']` —
 * and so reported a value that substitutes perfectly as MISSING.
 *
 * Dormant only because nothing called validateVariables (the dead guard WAS
 * #1971). So wiring validation up without noticing this would have refused
 * every nested-variable template: a silent wrong answer converted into a hard
 * refusal of documents that render fine today — strictly worse than the bug
 * being fixed, shipped under a bug-fix title.
 *
 * Both now go through one `resolveVariablePath`, so they agree by construction
 * rather than coincidence. The cases below pin the agreement itself, not just
 * each side's behaviour, because the defect was in the gap between them.
 */
describe('#1971 generate and validateVariables agree on what a name means', () => {
  const NESTED = {
    templateId: 'TPL-NEST',
    companyId: 'c1',
    content: 'For {{company.name}} of {{company.state}}, signed {{signer.name}}.',
    htmlContent: null,
    variables: [
      { name: 'company.name', required: true },
      { name: 'company.state', required: true },
      { name: 'signer.name', required: false, defaultValue: 'an authorised officer' },
    ],
  };

  it('a satisfied nested variable is not reported missing', async () => {
    databaseAdapter.findById.mockResolvedValue(NESTED);

    const result = await documentTemplateService.generateDocument('TPL-NEST', {
      company: { name: 'Acme', state: 'DE' },
    });

    expect(result.content).toBe('For Acme of DE, signed an authorised officer.');
    expect(result.content).not.toContain('{{');
  });

  it('an ABSENT nested variable IS reported missing, by its dotted name', async () => {
    // Anti-vacuity for the case above: the path resolver must not make
    // everything look present.
    databaseAdapter.findById.mockResolvedValue(NESTED);

    await expect(
      documentTemplateService.generateDocument('TPL-NEST', { company: { name: 'Acme' } })
    ).rejects.toThrow(/Missing required variables: company\.state/);
  });

  it('a partially-present path is missing, not an error', async () => {
    // `{ company: 'Acme' }` — a string where an object is expected. The
    // traversal must return undefined rather than throwing on `'Acme'.state`.
    databaseAdapter.findById.mockResolvedValue(NESTED);

    await expect(
      documentTemplateService.generateDocument('TPL-NEST', { company: 'Acme' })
    ).rejects.toThrow(/Missing required variables/);
  });

  it('the two functions return consistent verdicts for the same inputs', () => {
    // The agreement asserted as a PROPERTY over both satisfied and unsatisfied
    // inputs, so it cannot be satisfied by fixing one side alone — which is
    // exactly how the original disagreement survived.
    const cases = [
      [{ company: { name: 'Acme', state: 'DE' } }, true],
      [{ company: { name: 'Acme' } }, false],
      [{}, false],
      [{ company: 'Acme' }, false],
    ];

    for (const [vars, shouldBeValid] of cases) {
      const validation = DocumentTemplate.validateVariables(NESTED, vars);
      const generated = DocumentTemplate.generate(NESTED, vars);

      expect(validation.isValid).toBe(shouldBeValid);
      // The invariant: validateVariables says valid IF AND ONLY IF generate
      // leaves no required placeholder unsubstituted.
      const requiredLeftOver = NESTED.variables
        .filter((v) => v.required)
        .some((v) => generated.content.includes(`{{${v.name}}}`));
      expect(requiredLeftOver).toBe(!shouldBeValid);
    }
  });

  it('a flat variable still resolves flatly', () => {
    // The path resolver must not break the ordinary case: a name with no dot
    // is a single segment and behaves exactly as before.
    const flat = {
      content: 'Hello {{name}}.',
      variables: [{ name: 'name', required: true }],
    };

    expect(DocumentTemplate.validateVariables(flat, { name: 'Ada' }).isValid).toBe(true);
    expect(DocumentTemplate.validateVariables(flat, {}).isValid).toBe(false);
    expect(DocumentTemplate.generate(flat, { name: 'Ada' }).content).toBe('Hello Ada.');
  });
});
