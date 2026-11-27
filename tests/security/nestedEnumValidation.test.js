'use strict';

/**
 * Issue #1867 — `validateSchema` was depth-1, so every constraint declared on
 * an array's `items` was parsed, stored, and never evaluated.
 *
 * Two halves, and fixing either alone changes nothing observable:
 *
 *   1. DEPTH. `validateSchema` iterated `Object.entries(this.schema)` and never
 *      read `rawDef.items`. Measured: 7 dead enums across 6 models.
 *   2. ENFORCEMENT. #1189's rollout is report-only until a model declares
 *      `enforceSchema: true`, and none does (asserted below, so this test fails
 *      if that ever silently changes). So the depth fix makes violations
 *      VISIBLE; it rejects nothing. The 409A `documents[].type` field decides an
 *      IRS §409A compliance answer, so it is additionally rejected at the write
 *      path.
 *
 * ## THE CONTROL IS LOAD-BEARING
 *
 * #1867's own filing makes this point and it applies to every assertion here: a
 * probe returning `[]` proves nothing until you have shown the same probe can
 * report a violation it should see. Every "is now caught" test below is paired
 * with a control, and the suite asserts the top-level enum path still works —
 * because the cheapest way to "fix" this bug is to break depth-1 validation.
 *
 * ## THE TWO `items` SHAPES
 *
 * #1867 reported one shape and listed `RiskFactors.applicableStages` as an
 * already-working exemption, on the grounds that validateSchema's
 * `Array.isArray(value) ? value : [value]` branch covers it. It did not — that
 * branch reads an enum on the ARRAY FIELD (`{ type: 'array', enum: [...] }`),
 * a third form that genuinely does work. `RiskFactors` declares
 * `items: { enum: [...] }`, so it was dead too: 7 instances, not 6. All three
 * forms are pinned below so the distinction cannot be lost again.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');

const { createModel } = require('../../models/base/ZeroDBModel');
const Valuation409A = require('../../models/Valuation409A');

const modelsDir = path.resolve(__dirname, '../../models');

describe('#1867 validateSchema: the three enum-on-array shapes', () => {
  // (a) enum on the ARRAY FIELD itself — worked before this fix. It is the
  // control for the whole file: if this breaks, depth-1 validation broke.
  const arrayFieldForm = createModel('t_arrayfield', {
    stages: { type: 'array', enum: ['SEED', 'SERIES_A'] },
  });

  // (b) ELEMENT form — the items descriptor constrains each element directly.
  // This is RiskFactors.applicableStages' real shape.
  const elementForm = createModel('t_element', {
    stages: { type: 'array', items: { type: 'string', enum: ['SEED', 'SERIES_A'] } },
  });

  // (c) FIELD form — items maps each element's FIELDS to descriptors. This is
  // Valuation409A.documents' shape, and the one #1867 reported.
  const fieldForm = createModel('t_field', {
    docs: {
      type: 'array',
      items: {
        documentId: { type: 'string' },
        type: { type: 'string', enum: ['valuation_report', 'other'], required: true },
      },
    },
  });

  it('CONTROL: an enum on the array field is still enforced (depth-1 intact)', () => {
    const v = arrayFieldForm.validateSchema({ stages: ['NOPE'] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('enum');
  });

  it('CONTROL: the array-field form still accepts a declared value', () => {
    expect(arrayFieldForm.validateSchema({ stages: ['SEED'] }, { partial: true })).toEqual([]);
  });

  it('ELEMENT form: a bogus element is now caught', () => {
    const v = elementForm.validateSchema({ stages: ['SEED', 'NOT_A_STAGE'] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('enum');
    // The index is reported, so an operator can find the offending element.
    expect(v[0].field).toBe('stages[1]');
    expect(v[0].message).toContain('NOT_A_STAGE');
  });

  it('ELEMENT form: declared values produce no violation', () => {
    expect(elementForm.validateSchema({ stages: ['SEED', 'SERIES_A'] }, { partial: true })).toEqual([]);
  });

  it('FIELD form: a bogus item field is now caught, with a dotted path', () => {
    const v = fieldForm.validateSchema(
      { docs: [{ documentId: 'd', type: 'BOGUS' }] },
      { partial: true }
    );
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('enum');
    expect(v[0].field).toBe('docs[0].type');
  });

  it('FIELD form: declared values produce no violation', () => {
    expect(
      fieldForm.validateSchema({ docs: [{ documentId: 'd', type: 'other' }] }, { partial: true })
    ).toEqual([]);
  });

  it('FIELD form: reports the right INDEX among several elements', () => {
    const v = fieldForm.validateSchema(
      {
        docs: [
          { documentId: 'a', type: 'other' },
          { documentId: 'b', type: 'WRONG' },
          { documentId: 'c', type: 'valuation_report' },
        ],
      },
      { partial: true }
    );
    expect(v).toHaveLength(1);
    expect(v[0].field).toBe('docs[1].type');
  });

  it('FIELD form: a required item field missing from a present element is caught', () => {
    const v = fieldForm.validateSchema({ docs: [{ documentId: 'd' }] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('required');
    expect(v[0].field).toBe('docs[0].type');
  });

  it('FIELD form: a non-object element is reported ONCE, not per declared field', () => {
    const v = fieldForm.validateSchema({ docs: ['just a string'] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('type');
    expect(v[0].field).toBe('docs[0]');
  });

  it('an item field type violation is reported', () => {
    const v = fieldForm.validateSchema(
      { docs: [{ documentId: { not: 'a string' }, type: 'other' }] },
      { partial: true }
    );
    expect(v.some((x) => x.rule === 'type' && x.field === 'docs[0].documentId')).toBe(true);
  });

  it('an empty array is not a violation', () => {
    expect(fieldForm.validateSchema({ docs: [] }, { partial: true })).toEqual([]);
  });

  it('an absent array is not a violation on a partial update', () => {
    expect(fieldForm.validateSchema({}, { partial: true })).toEqual([]);
  });

  it('a non-array value is reported once by the type rule, not per element', () => {
    const v = fieldForm.validateSchema({ docs: 'not an array' }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].rule).toBe('type');
    expect(v[0].field).toBe('docs');
  });
});

describe('#1867 the shape discriminator', () => {
  /**
   * This was the fix's own first bug, and it is the subtlest thing in the file.
   * `documents.items` has a key literally called `type` whose VALUE is a nested
   * descriptor. A discriminator testing only for key PRESENCE reads field form
   * as element form, then type-checks each element against an object — which
   * `typeMatches` passes, because it deliberately accepts any unrecognised type
   * declaration. Net effect: validation silently does nothing, and the probe
   * still returns []. Caught only because the reproduction was re-run.
   */
  it('a field named `type` does not make the items descriptor element form', () => {
    const model = createModel('t_ambig', {
      docs: {
        type: 'array',
        items: { type: { type: 'string', enum: ['a', 'b'], required: true } },
      },
    });
    const v = model.validateSchema({ docs: [{ type: 'BOGUS' }] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].field).toBe('docs[0].type');
    expect(v[0].rule).toBe('enum');
  });

  it('element form is still recognised when `type` is a plain string', () => {
    const model = createModel('t_el2', {
      tags: { type: 'array', items: { type: 'string', enum: ['x'] } },
    });
    const v = model.validateSchema({ tags: ['BOGUS'] }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].field).toBe('tags[0]');
  });

  it('an items descriptor declaring nothing checkable is inert, not a failure', () => {
    const model = createModel('t_inert', { docs: { type: 'array', items: {} } });
    expect(model.validateSchema({ docs: [{ anything: 1 }] }, { partial: true })).toEqual([]);
  });

  it('an unrecognised item type declaration passes rather than inventing a failure', () => {
    const model = createModel('t_unknown', {
      docs: { type: 'array', items: { kind: { type: 'geography' } } },
    });
    expect(model.validateSchema({ docs: [{ kind: 'anything' }] }, { partial: true })).toEqual([]);
  });
});

describe('#1867 the real models: all 7 dead enums are now evaluated', () => {
  /**
   * Asserted against the REAL schemas, not fixtures, so this fails if a model's
   * declaration is restructured out from under the fix.
   */
  it('Valuation409A.documents[].type — the IRS one', () => {
    const bogus = Valuation409A.validateSchema(
      {
        companyId: 'c',
        requestedBy: 'u',
        reason: 'other',
        documents: [{ documentId: 'd', type: 'TOTALLY_BOGUS_TYPE', name: 'x' }],
      },
      { partial: true }
    );
    expect(bogus.some((v) => v.rule === 'enum' && v.field === 'documents[0].type')).toBe(true);

    // Control, same probe, a declared value — proves the probe is discriminating
    // rather than simply always reporting.
    const good = Valuation409A.validateSchema(
      {
        companyId: 'c',
        requestedBy: 'u',
        reason: 'other',
        documents: [{ documentId: 'd', type: 'valuation_report', name: 'x' }],
      },
      { partial: true }
    );
    expect(good).toEqual([]);
  });

  it('CONTROL: Valuation409A top-level valuationMethod enum still enforced', () => {
    const v = Valuation409A.validateSchema({ valuationMethod: 'NOT_A_METHOD' }, { partial: true });
    expect(v).toHaveLength(1);
    expect(v[0].field).toBe('valuationMethod');
  });

  /**
   * The remaining instances live in models whose schemas are module-internal, so
   * they are reached by reading each declaration out of the source and rebuilding
   * it. That is weaker than calling the model, so the DECLARATION ITSELF is
   * asserted present first — the test fails if the enum is removed or renamed,
   * rather than passing against a fixture that no longer matches the repo.
   */
  const NESTED_ENUM_SITES = [
    ['FundraisingModel.js', 'shareClasses', 'preferenceType'],
    ['MaterialEvent.js', 'relatedEntities', 'entityType'],
    ['MaterialEvent.js', 'actionItems', 'status'],
    ['Valuation409A.js', 'documents', 'type'],
    ['ValuationPartner.js', 'communications', 'type'],
    ['ValuationPartner.js', 'scheduledCalls', 'status'],
  ];

  /** Brace-match the `items: {` block following `field:` in a model source. */
  const itemsBlockFor = (src, arrayField) => {
    const start = src.indexOf(`${arrayField}:`);
    if (start < 0) return null;
    const itemsAt = src.indexOf('items', start);
    if (itemsAt < 0) return null;
    const open = src.indexOf('{', itemsAt);
    if (open < 0) return null;
    let depth = 0;
    for (let i = open; i < src.length; i += 1) {
      if (src[i] === '{') depth += 1;
      else if (src[i] === '}') {
        depth -= 1;
        if (depth === 0) return src.slice(open, i + 1);
      }
    }
    return null;
  };

  it.each(NESTED_ENUM_SITES)(
    '%s: %s[].%s still declares an enum inside items',
    (file, arrayField, itemField) => {
      const src = fs.readFileSync(path.join(modelsDir, file), 'utf8');
      const block = itemsBlockFor(src, arrayField);
      expect(block).toBeTruthy();
      // The item field is declared inside the items block with an enum.
      expect(new RegExp(`${itemField}\\s*:\\s*\\{[^{}]*enum\\s*:`).test(block)).toBe(true);
    }
  );

  it.each(NESTED_ENUM_SITES)(
    '%s: %s[].%s is EVALUATED, not merely declared',
    (file, arrayField, itemField) => {
      const src = fs.readFileSync(path.join(modelsDir, file), 'utf8');
      const block = itemsBlockFor(src, arrayField);
      const enumMatch = new RegExp(
        `${itemField}\\s*:\\s*\\{[^{}]*enum\\s*:\\s*\\[([^\\]]*)\\]`
      ).exec(block);
      expect(enumMatch).toBeTruthy();
      const declared = enumMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
      expect(declared.length).toBeGreaterThan(0);

      const probe = createModel(`probe_${arrayField}`, {
        [arrayField]: { type: 'array', items: { [itemField]: { type: 'string', enum: declared } } },
      });

      // Violation seen...
      const bad = probe.validateSchema(
        { [arrayField]: [{ [itemField]: '__NOT_IN_ENUM__' }] },
        { partial: true }
      );
      expect(bad.some((v) => v.rule === 'enum')).toBe(true);

      // ...and a declared value accepted. Both halves, every site.
      const good = probe.validateSchema(
        { [arrayField]: [{ [itemField]: declared[0] }] },
        { partial: true }
      );
      expect(good).toEqual([]);
    }
  );

  it('RiskFactors.applicableStages[] is the 7th instance, in ELEMENT form', () => {
    const src = fs.readFileSync(path.join(modelsDir, 'RiskFactors.js'), 'utf8');
    // #1867 called this an exemption. It declares `items: { type, enum }`, i.e.
    // element form, which was dead for the same reason as the other six.
    expect(/applicableStages:\s*\{\s*type:\s*'array',\s*items:\s*\{\s*type:\s*'string',\s*enum:/.test(src)).toBe(
      true
    );

    const probe = createModel('probe_stages', {
      applicableStages: { type: 'array', items: { type: 'string', enum: ['PRE_SEED', 'SEED'] } },
    });
    expect(
      probe.validateSchema({ applicableStages: ['__BOGUS__'] }, { partial: true })
    ).toHaveLength(1);
    expect(probe.validateSchema({ applicableStages: ['SEED'] }, { partial: true })).toEqual([]);
  });

  it('the nested-enum site count is pinned, so new instances cannot appear silently', () => {
    // Mechanically re-derived from the models directory rather than trusted from
    // the list above — this is the ratchet #1867 asked for.
    let fieldForm = 0;
    let elementForm = 0;
    for (const file of fs.readdirSync(modelsDir).filter((f) => f.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(modelsDir, file), 'utf8');
      const re = /items\s*:\s*\{/g;
      let m = re.exec(src);
      while (m) {
        const open = m.index + m[0].length - 1;
        let depth = 0;
        let block = '';
        for (let i = open; i < src.length; i += 1) {
          if (src[i] === '{') depth += 1;
          else if (src[i] === '}') {
            depth -= 1;
            if (depth === 0) {
              block = src.slice(open, i + 1);
              break;
            }
          }
        }
        const inner = block.slice(1, -1);
        // Element form: an enum at the TOP of the items descriptor (strip nested
        // descriptor objects before looking).
        if (/\benum\s*:/.test(inner.replace(/\w+\s*:\s*\{[^{}]*\}/g, ''))) elementForm += 1;
        fieldForm += [...inner.matchAll(/(\w+)\s*:\s*\{[^{}]*enum\s*:/g)].length;
        m = re.exec(src);
      }
    }
    expect(fieldForm).toBe(6);
    expect(elementForm).toBe(1);
  });
});

describe('#1867 enforcement is still opt-in (#1189 not reopened)', () => {
  it('no model declares enforceSchema: true, so this fix rejects nothing by itself', () => {
    // The premise of calling the schema half "report-only". If a model ever
    // opts in, this fails and whoever did it must re-read #1867's blast-radius
    // reasoning rather than discovering it in production.
    const enforcing = fs
      .readdirSync(modelsDir)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => /enforceSchema\s*:\s*true/.test(fs.readFileSync(path.join(modelsDir, f), 'utf8')));
    expect(enforcing).toEqual([]);
  });

  it('a violation on a non-enforcing model is reported, and the value is unchanged', () => {
    const model = createModel('t_report', {
      docs: { type: 'array', items: { type: { type: 'string', enum: ['a'] } } },
    });
    // validateSchema is pure: it reports and mutates nothing.
    const data = { docs: [{ type: 'BOGUS' }] };
    const before = JSON.stringify(data);
    expect(model.validateSchema(data, { partial: true })).toHaveLength(1);
    expect(JSON.stringify(data)).toBe(before);
    expect(model._schemaEnforcementEnabled()).toBeFalsy();
  });

  it('an enforcing model DOES reject a nested violation, via _applySchemaValidation', () => {
    // Proves the two halves compose: once a model opts in, the newly-readable
    // nested constraint becomes a real 400 with no further change.
    const model = createModel('t_enforce', {
      enforceSchema: true,
      docs: { type: 'array', items: { type: { type: 'string', enum: ['a'] } } },
    });
    expect(() => model._applySchemaValidation({ docs: [{ type: 'BOGUS' }] }, { partial: true }))
      .toThrow(/must be one of \[a\]/);
    // And it does not reject a declared value.
    expect(() => model._applySchemaValidation({ docs: [{ type: 'a' }] }, { partial: true }))
      .not.toThrow();
  });
});
