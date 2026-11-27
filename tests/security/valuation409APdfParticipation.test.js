'use strict';

/**
 * Issue #1930 item 5: the signed 409A PDF's cap-table table renders a
 * "Participating" column from `sc.participationRights`, a field `ShareClass`
 * does not declare and nothing writes — so `|| '—'` renders an em dash for
 * EVERY share class of EVERY company, in a document an accountant attests to.
 *
 * Why this is a derivation and not an invented value, which is the part that
 * decides whether it is fixable at all:
 *
 * `scripts/createZeroDBTables.js:201` declares the historic physical column as
 *
 *     participationRights TEXT default 'non-participating'
 *       -- enum: participating, non-participating, capped
 *
 * and `models/ShareClass.js` declares exactly the two fields that enum is a
 * projection of:
 *
 *     participatingPreferred  boolean, default false   (line 44)
 *     participationCap        number,  min 0           (line 45)
 *
 * So the three historic states map onto the live schema without guessing:
 * not participating -> "Non-participating"; participating with a cap ->
 * "Participating (<n>x cap)"; participating without one -> "Participating".
 * That is a rename plus a projection of fields that ARE declared, not the
 * #1875 mistake of deriving a relation the data model does not have.
 *
 * The two halves, and why neither is sufficient alone:
 *
 *  1. READ — the PDF reads `participationRights`, which no row carries.
 *  2. WRITE — `controllers/shareClassController.js` has a create ALLOWLIST
 *     (SHARE_CLASS_FIELDS, 23 entries) that omits both `participatingPreferred`
 *     and `participationCap`, while `updateShareClassById` passes the whole
 *     body through. Measured: both absent from the allowlist, present in the
 *     model schema, and read by waterfallAnalysisController.js:230-231,
 *     ocfExportService.js:155 and WaterfallAllocation.
 *
 * So a class created via POST silently drops participation terms behind a 201,
 * and only a later PUT persists them — the exact asymmetry #826 fixed for
 * `totalInvested` and which SHARE_CLASS_FIELDS' own header comment warns about
 * ("Add new fields here, not in the handler"). Fixing only the read would leave
 * the column an em dash for every POST-created class; fixing only the write
 * would leave it an em dash for all of them.
 *
 * Participation is a real liquidation term. A participating preferred class
 * documented as having no participation rights recorded understates what the
 * preferred holders are owed in an exit.
 */
process.env.SKIP_DB_SETUP = 'true';

const {
  formatParticipation
} = require('../../services/valuation409APdfService');
const ShareClass = require('../../models/ShareClass');

describe('#1930 item 5 (read): participation is projected from declared fields', () => {
  it('is exported as a named helper rather than inlined', () => {
    // Inlined in the row map it was untestable, which is part of why an em
    // dash on every row went unnoticed for the life of the feature.
    expect(typeof formatParticipation).toBe('function');
  });

  it('reports a non-participating class as such, not as missing data', () => {
    // The default on both the historic column and the model is "not
    // participating", so this is the common case and must not render '—'.
    expect(formatParticipation({ participatingPreferred: false })).toBe('Non-participating');
    expect(formatParticipation({ participatingPreferred: false, participationCap: 0 }))
      .toBe('Non-participating');
  });

  it('reports an uncapped participating class', () => {
    expect(formatParticipation({ participatingPreferred: true })).toBe('Participating');
    expect(formatParticipation({ participatingPreferred: true, participationCap: 0 }))
      .toBe('Participating');
    expect(formatParticipation({ participatingPreferred: true, participationCap: null }))
      .toBe('Participating');
  });

  it('reports the cap multiple when a participating class is capped', () => {
    // The cap is the economically material half: a 2x-capped participating
    // class and an uncapped one pay out very differently, and the historic
    // enum distinguished them ("capped").
    expect(formatParticipation({ participatingPreferred: true, participationCap: 2 }))
      .toBe('Participating (2x cap)');
    expect(formatParticipation({ participatingPreferred: true, participationCap: 1.5 }))
      .toBe('Participating (1.5x cap)');
  });

  it('does not read the STRING "false" as participating', () => {
    // Added after a mutation survived: replacing the explicit truthy list with
    // `Boolean(declared)` left every other assertion green, because none of
    // them exercised a string boolean. ZeroDB hands booleans back as strings
    // for real rows (#1220) exactly as it does numerics, and `Boolean('false')`
    // is TRUE — so that mutant turns every explicitly non-participating class
    // into a participating one, in an attested compliance document. The
    // direction of the error matters: it overstates what preferred holders are
    // owed, which is the expensive direction to be wrong in.
    expect(formatParticipation({ participatingPreferred: 'false' })).toBe('Non-participating');
    expect(formatParticipation({ participatingPreferred: 'false', participationCap: '2' }))
      .toBe('Non-participating');
    // And the 0/'0' spellings, same reasoning.
    expect(formatParticipation({ participatingPreferred: 0 })).toBe('Non-participating');
    expect(formatParticipation({ participatingPreferred: '0' })).toBe('Non-participating');
  });

  it('coerces a ZeroDB string cap rather than printing it raw', () => {
    // ZeroDB returns numerics as strings for real rows (#1220), which is how
    // '2' would otherwise reach a PDF as "Participating (2x cap)" only by
    // luck of interpolation — pinned so a future numeric sweep cannot regress
    // it into NaN.
    expect(formatParticipation({ participatingPreferred: true, participationCap: '2' }))
      .toBe('Participating (2x cap)');
    expect(formatParticipation({ participatingPreferred: 'true', participationCap: '3' }))
      .toBe('Participating (3x cap)');
  });

  it('ignores a non-finite cap instead of rendering it', () => {
    expect(formatParticipation({ participatingPreferred: true, participationCap: 'abc' }))
      .toBe('Participating');
    expect(formatParticipation({ participatingPreferred: true, participationCap: NaN }))
      .toBe('Participating');
  });

  it('falls back to an em dash only when the row genuinely says nothing', () => {
    // An absent row, or a row from a source that stored neither field, is the
    // one honest em-dash case — distinct from the old behaviour, where EVERY
    // row was that case.
    expect(formatParticipation(undefined)).toBe('—');
    expect(formatParticipation(null)).toBe('—');
    expect(formatParticipation({})).toBe('—');
  });

  it('still honours a legacy participationRights string if a row carries one', () => {
    // scripts/createZeroDBTables.js:201 means rows written against the old
    // physical schema may hold this. Preferring it when present costs nothing
    // and avoids re-deriving over a value someone explicitly stored.
    expect(formatParticipation({ participationRights: 'Non-participating' }))
      .toBe('Non-participating');
    expect(formatParticipation({ participationRights: 'capped', participatingPreferred: false }))
      .toBe('capped');
  });

  it('reads only fields ShareClass actually declares', () => {
    const declared = Object.keys(ShareClass.schema || {});
    expect(declared).toContain('participatingPreferred');
    expect(declared).toContain('participationCap');
    // The name the PDF used to read is NOT declared — this is the assertion
    // that would fail if someone "fixed" this by adding it to the schema
    // instead of projecting from the real fields.
    expect(declared).not.toContain('participationRights');
  });
});

/**
 * The write half is asserted BEHAVIOURALLY, through the real handler, rather
 * than by scraping `SHARE_CLASS_FIELDS` out of the source. The first version of
 * this test did scrape it, and the regex broke on an apostrophe inside a
 * comment I had just added ("the signed 409A PDF's cap table") — silently
 * yielding junk entries instead of failing. A source-text assertion about a
 * field list is exactly as fragile as the bug it is guarding.
 */
describe('#1930 item 5 (write): participation terms survive a create', () => {
  const controller = require('../../controllers/shareClassController');
  const databaseAdapter = require('../../services/databaseAdapter');

  const postShareClass = async (body) => {
    const created = [];
    const spy = jest
      .spyOn(databaseAdapter, 'create')
      .mockImplementation(async (model, record) => {
        created.push({ model, record });
        return { ...record, row_id: 'row-1' };
      });

    const req = {
      body,
      user: { role: 'admin', companyId: 'COMP-1930C', userId: 'u1' },
      query: {},
      params: {}
    };
    let status = 200;
    let payload;
    const res = {
      status: (c) => { status = c; return res; },
      json: (p) => { payload = p; return res; }
    };

    await controller.createShareClass(req, res);
    spy.mockRestore();
    return { status, payload, written: created[0] && created[0].record };
  };

  it('persists both participation fields on create, not only on update', async () => {
    // Pre-fix both were absent from the create allowlist while
    // updateShareClassById passed the whole body through, so a POST silently
    // dropped them behind a 201 and only a later PUT persisted them. #826's
    // exact shape, in the list created to prevent it.
    const { status, written } = await postShareClass({
      name: 'Series A Preferred',
      classType: 'preferred',
      authorizedShares: 3500000,
      issuedShares: 2850000,
      liquidationPreference: 1,
      participatingPreferred: true,
      participationCap: 2
    });

    expect(status).toBe(201);
    expect(written.participatingPreferred).toBe(true);
    expect(written.participationCap).toBe(2);
  });

  it('persists an explicit non-participating term rather than dropping it', async () => {
    // `false` is the value most at risk: it is the schema default, so dropping
    // it looks identical to storing it until someone changes the default.
    const { written } = await postShareClass({
      name: 'Common Stock',
      classType: 'common',
      participatingPreferred: false
    });

    expect(Object.prototype.hasOwnProperty.call(written, 'participatingPreferred')).toBe(true);
    expect(written.participatingPreferred).toBe(false);
  });

  it('renders what it stored, end to end through the PDF helper', async () => {
    // The two halves only matter together: this is the create output fed
    // straight into the column formatter that reads it.
    const { written } = await postShareClass({
      name: 'Series B Preferred',
      classType: 'preferred',
      participatingPreferred: true,
      participationCap: 1.5
    });

    expect(formatParticipation(written)).toBe('Participating (1.5x cap)');
  });

  it('does not invent a participation term the caller never sent', async () => {
    const { written } = await postShareClass({ name: 'Founder Common', classType: 'common' });

    expect(written.participatingPreferred).toBeUndefined();
    expect(written.participationCap).toBeUndefined();
    // And the PDF then honestly says nothing, rather than asserting
    // "Non-participating" about a class whose terms were never recorded.
    expect(formatParticipation(written)).toBe('—');
  });
});
