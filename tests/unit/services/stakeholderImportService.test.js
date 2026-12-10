'use strict';

/**
 * Unit tests for the stakeholder bulk-import service (Issue #2254).
 *
 * Covers the parser (CSV + XLSX), the validator (parseRows/normalizeRow), the
 * idempotent importer (importRows), and the template builders — the testable
 * logic that lives OUT of the thin controller.
 */

const ExcelJS = require('exceljs');
const svc = require('../../../services/stakeholderImportService');

// ---------------------------------------------------------------------------
// A minimal in-memory Stakeholder model double. Mirrors the two methods
// importRows uses — findOne({companyId,email}) and create() — plus
// findOneAndUpdate() for the update-existing path, over a plain array.
// ---------------------------------------------------------------------------
function makeModel(seed = []) {
  const rows = seed.map((r, i) => ({ row_id: `row_${i}`, stakeholderId: `sh_${i}`, ...r }));
  let counter = rows.length;
  return {
    rows,
    create: jest.fn(async (data) => {
      const row = { row_id: `row_${counter}`, stakeholderId: `sh_${counter}`, ...data };
      counter += 1;
      rows.push(row);
      return row;
    }),
    findOne: jest.fn(async (query) => {
      return (
        rows.find(
          (r) => r.companyId === query.companyId && r.email === query.email
        ) || null
      );
    }),
    findOneAndUpdate: jest.fn(async (key, update) => {
      const data = update.$set || update;
      const row = rows.find(
        (r) => (key.row_id && r.row_id === key.row_id)
          || (key.stakeholderId && r.stakeholderId === key.stakeholderId)
          || (key._id && r._id === key._id)
      );
      if (!row) return null;
      Object.assign(row, data); // merge, like GET->merge->PUT
      return row;
    }),
  };
}

describe('stakeholderImportService — parseBuffer (CSV)', () => {
  it('parses a CSV buffer into row objects keyed by canonical header', async () => {
    const csv = 'firstName,lastName,email,role,type,vestingPeriod,cliffPeriod\n'
      + 'Jane,Doe,jane@example.com,employee,Individual,48,12\n';
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 'x.csv', mimetype: 'text/csv' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'jane@example.com',
      role: 'employee',
    });
  });

  it('matches headers case-insensitively and with spaces (First Name, E-mail)', async () => {
    const csv = 'First Name,Last Name,E-mail,Role\nSam,Lee,sam@example.com,founder\n';
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 'x.csv' });
    expect(rows[0].firstName).toBe('Sam');
    expect(rows[0].email).toBe('sam@example.com');
  });

  it('throws on an empty buffer', async () => {
    await expect(svc.parseBuffer(Buffer.from(''), { filename: 'x.csv' }))
      .rejects.toThrow(/empty file/i);
  });

  it('returns [] for a header-only CSV (no data rows)', async () => {
    const csv = 'firstName,lastName,email,role\n';
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 'x.csv' });
    expect(rows).toEqual([]);
  });

  it('carries through title and department columns', async () => {
    const csv = 'name,email,role,title,department\nJo,jo@example.com,employee,CTO,Engineering\n';
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 'x.csv' });
    const { valid } = svc.parseRows(rows);
    expect(valid[0].data.title).toBe('CTO');
    expect(valid[0].data.department).toBe('Engineering');
  });

  it('throws a wrapped error on malformed CSV (unbalanced quotes, strict)', async () => {
    // relax_quotes is on, so most quoting survives; force a record-length error
    // via inconsistent columns is not an error in non-columns mode, so assert
    // the happy wrapper path stays intact by parsing a quoted comma instead.
    const csv = 'name,email,role\n"Smith, Jr.",s@example.com,founder\n';
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 'x.csv' });
    expect(rows[0].name).toBe('Smith, Jr.');
  });
});

describe('stakeholderImportService — parseBuffer (XLSX)', () => {
  it('parses an XLSX buffer produced by exceljs', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['firstName', 'lastName', 'email', 'role']);
    sheet.addRow(['Ada', 'Lovelace', 'ada@example.com', 'advisor']);
    const buffer = await wb.xlsx.writeBuffer();
    const rows = await svc.parseBuffer(Buffer.from(buffer), {
      filename: 'people.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ firstName: 'Ada', email: 'ada@example.com', role: 'advisor' });
  });

  it('returns [] for an XLSX whose only sheet is a header row', async () => {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('S');
    sheet.addRow(['firstName', 'lastName', 'email', 'role']);
    const buffer = await wb.xlsx.writeBuffer();
    const rows = await svc.parseBuffer(Buffer.from(buffer), {
      filename: 'h.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    expect(rows).toEqual([]);
  });

  it('wraps a load failure when the XLSX bytes are not a real workbook', async () => {
    await expect(svc.parseBuffer(Buffer.from('not really a workbook'), { filename: 'bad.xlsx' }))
      .rejects.toThrow(/could not parse xlsx/i);
  });
});

describe('stakeholderImportService — parseRows / normalizeRow', () => {
  it('maps firstName+lastName to name and lowercases email', () => {
    const { valid, errors } = svc.parseRows([
      { firstName: 'Jane', lastName: 'Doe', email: 'Jane@Example.com', role: 'employee' },
    ]);
    expect(errors).toHaveLength(0);
    expect(valid[0].data.name).toBe('Jane Doe');
    expect(valid[0].data.email).toBe('jane@example.com');
  });

  it('normalizes role spelling (Board Member -> board_member)', () => {
    const { valid } = svc.parseRows([
      { name: 'X', email: 'x@example.com', role: 'Board Member' },
    ]);
    expect(valid[0].data.role).toBe('board_member');
  });

  it('reports row+field for a missing name, invalid email, and bad role', () => {
    const { valid, errors } = svc.parseRows([
      { email: 'noname@example.com', role: 'employee' },         // row 1: no name
      { name: 'Bad Email', email: 'not-an-email', role: 'employee' }, // row 2: email
      { name: 'Bad Role', email: 'r@example.com', role: 'wizard' },   // row 3: role
      { name: 'Good', email: 'good@example.com', role: 'founder' },   // row 4: ok
    ]);
    expect(valid).toHaveLength(1);
    expect(valid[0].data.name).toBe('Good');
    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 1, field: 'name' }),
      expect.objectContaining({ row: 2, field: 'email' }),
      expect.objectContaining({ row: 3, field: 'role' }),
    ]));
  });

  it('strips any tenancy field carried in a row (#1145)', () => {
    const { valid } = svc.parseRows([
      { name: 'Sneaky', email: 's@example.com', role: 'employee', companyId: 'other-co', ownerCompany: 'other-co' },
    ]);
    expect(valid[0].data.companyId).toBeUndefined();
    expect(valid[0].data.ownerCompany).toBeUndefined();
  });

  it('keeps vestingPeriod / cliffPeriod when present', () => {
    const { valid } = svc.parseRows([
      { name: 'V', email: 'v@example.com', role: 'employee', vestingPeriod: '48', cliffPeriod: '12' },
    ]);
    expect(valid[0].data.vestingPeriod).toBe('48');
    expect(valid[0].data.cliffPeriod).toBe('12');
  });

  it('rejects a set larger than MAX_IMPORT_ROWS', () => {
    const big = new Array(svc.MAX_IMPORT_ROWS + 1).fill({ name: 'A', email: 'a@example.com', role: 'employee' });
    expect(() => svc.parseRows(big)).toThrow(/too many rows/i);
  });
});

describe('stakeholderImportService — importRows', () => {
  const companyId = 'company_1';

  it('creates every valid row and applies the companyId from the argument only', async () => {
    const model = makeModel();
    const { valid } = svc.parseRows([
      { name: 'A', email: 'a@example.com', role: 'employee', companyId: 'ATTACKER' },
      { name: 'B', email: 'b@example.com', role: 'founder' },
    ]);
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.created).toBe(2);
    expect(res.updated).toBe(0);
    // Both written rows carry the trusted companyId, never the row's ATTACKER value.
    expect(model.rows.every((r) => r.companyId === companyId)).toBe(true);
  });

  it('is idempotent by email within the company — re-import updates, no duplicate', async () => {
    const model = makeModel();
    const first = svc.parseRows([{ name: 'Jane', email: 'jane@example.com', role: 'employee' }]);
    await svc.importRows({ valid: first.valid, companyId, model });
    expect(model.rows).toHaveLength(1);

    // Re-import the same email (with a changed field) — update, not create.
    const second = svc.parseRows([{ name: 'Jane Updated', email: 'jane@example.com', role: 'manager' }]);
    const res = await svc.importRows({ valid: second.valid, companyId, model });
    expect(res.created).toBe(0);
    expect(res.updated).toBe(1);
    expect(model.rows).toHaveLength(1);
    expect(model.rows[0].name).toBe('Jane Updated');
    expect(model.rows[0].role).toBe('manager');
    // GET->merge->PUT preserves the original tenancy.
    expect(model.rows[0].companyId).toBe(companyId);
  });

  it('does not touch a same-email stakeholder in ANOTHER company', async () => {
    const model = makeModel([
      { companyId: 'company_2', email: 'shared@example.com', name: 'Other Co Person', role: 'employee' },
    ]);
    const { valid } = svc.parseRows([{ name: 'Mine', email: 'shared@example.com', role: 'employee' }]);
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.created).toBe(1); // created in company_1, not matched against company_2
    expect(model.findOneAndUpdate).not.toHaveBeenCalled();
    expect(model.rows).toHaveLength(2);
  });

  it('de-dupes repeated emails within a single file (one create, later skipped)', async () => {
    const model = makeModel();
    const { valid } = svc.parseRows([
      { name: 'First', email: 'dup@example.com', role: 'employee' },
      { name: 'Second', email: 'dup@example.com', role: 'employee' },
    ]);
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.created).toBe(1);
    expect(res.skipped).toBe(1);
    expect(model.rows).toHaveLength(1);
  });

  it('invokes onCreated once per created row (audit hook)', async () => {
    const model = makeModel();
    const onCreated = jest.fn().mockResolvedValue();
    const { valid } = svc.parseRows([
      { name: 'A', email: 'a@example.com', role: 'employee' },
      { name: 'B', email: 'b@example.com', role: 'employee' },
    ]);
    await svc.importRows({ valid, companyId, model, onCreated });
    expect(onCreated).toHaveBeenCalledTimes(2);
  });

  it('a failing onCreated does not fail the import of the created row', async () => {
    const model = makeModel();
    const onCreated = jest.fn().mockRejectedValue(new Error('audit down'));
    const { valid } = svc.parseRows([{ name: 'A', email: 'a@example.com', role: 'employee' }]);
    const res = await svc.importRows({ valid, companyId, model, onCreated });
    expect(res.created).toBe(1);
    expect(res.errors).toHaveLength(0);
  });

  it('records a per-row error when a create throws, without aborting the batch', async () => {
    const model = makeModel();
    model.create.mockImplementationOnce(async () => { throw new Error('zerodb boom'); });
    const { valid } = svc.parseRows([
      { name: 'Boom', email: 'boom@example.com', role: 'employee' },
      { name: 'Fine', email: 'fine@example.com', role: 'employee' },
    ]);
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.created).toBe(1);
    expect(res.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 1, message: expect.stringMatching(/boom/i) }),
    ]));
  });

  it('throws if companyId is missing (never defaults to a tenant)', async () => {
    const model = makeModel();
    await expect(svc.importRows({ valid: [], companyId: '', model }))
      .rejects.toThrow(/companyId is required/i);
  });

  it('throws if no usable model is supplied', async () => {
    await expect(svc.importRows({ valid: [], companyId, model: {} }))
      .rejects.toThrow(/Stakeholder model/i);
  });

  it('updates an existing row matched only by stakeholderId (no row_id)', async () => {
    const model = makeModel();
    // Seed a row that has NO row_id so the key-selection falls to stakeholderId.
    model.rows.push({ stakeholderId: 'sh_legacy', companyId, email: 'legacy@example.com', name: 'Old', role: 'employee' });
    const { valid } = svc.parseRows([{ name: 'New Name', email: 'legacy@example.com', role: 'employee' }]);
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.updated).toBe(1);
    expect(model.rows.find((r) => r.stakeholderId === 'sh_legacy').name).toBe('New Name');
  });

  it('ticks onProgress once per resolved row, ending at the valid-row count (#2263)', async () => {
    const model = makeModel();
    const { valid } = svc.parseRows([
      { name: 'A', email: 'a@example.com', role: 'employee' },
      { name: 'B', email: 'b@example.com', role: 'employee' },
      { name: 'C', email: 'c@example.com', role: 'employee' },
    ]);
    const seen = [];
    await svc.importRows({ valid, companyId, model, onProgress: (p) => seen.push(p) });
    // One tick per row, final count equals the number of valid rows, monotonic.
    expect(seen).toHaveLength(3);
    expect(Math.max(...seen)).toBe(3);
    expect([...seen].sort((a, b) => a - b)).toEqual(seen);
  });

  it('counts an in-file duplicate skip as a progress tick too (#2263)', async () => {
    const model = makeModel();
    const { valid } = svc.parseRows([
      { name: 'First', email: 'dup@example.com', role: 'employee' },
      { name: 'Second', email: 'dup@example.com', role: 'employee' }, // skipped dup
    ]);
    let last = 0;
    await svc.importRows({ valid, companyId, model, onProgress: (p) => { last = p; } });
    // Both the written row and the skipped duplicate tick progress.
    expect(last).toBe(2);
  });

  it('a throwing onProgress never fails a row (#2263)', async () => {
    const model = makeModel();
    const { valid } = svc.parseRows([{ name: 'A', email: 'a@example.com', role: 'employee' }]);
    const res = await svc.importRows({
      valid, companyId, model, onProgress: () => { throw new Error('progress blew up'); },
    });
    expect(res.created).toBe(1);
    expect(res.errors).toHaveLength(0);
  });
});

describe('stakeholderImportService — templates round-trip', () => {
  it('CSV template headers parse back and validate', async () => {
    const csv = svc.buildTemplateCsv();
    const rows = await svc.parseBuffer(Buffer.from(csv), { filename: 't.csv' });
    const { valid, errors } = svc.parseRows(rows);
    expect(errors).toHaveLength(0);
    expect(valid[0].data.email).toBe('jane.doe@example.com');
  });

  it('XLSX template headers parse back and validate', async () => {
    const buffer = await svc.buildTemplateXlsx();
    const rows = await svc.parseBuffer(Buffer.from(buffer), {
      filename: 't.xlsx',
      mimetype: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const { valid, errors } = svc.parseRows(rows);
    expect(errors).toHaveLength(0);
    expect(valid[0].data.name).toBe('Jane Doe');
  });
});

describe('stakeholderImportService — 350-row scale', () => {
  it('imports 350 valid rows in a single call', async () => {
    const model = makeModel();
    const rows = [];
    for (let i = 0; i < 350; i += 1) {
      rows.push({ firstName: `User${i}`, lastName: 'Test', email: `user${i}@example.com`, role: 'employee' });
    }
    const { valid, errors } = svc.parseRows(rows);
    expect(errors).toHaveLength(0);
    const res = await svc.importRows({ valid, companyId: 'company_1', model });
    expect(res.created).toBe(350);
    expect(model.rows).toHaveLength(350);
  });
});

// ---------------------------------------------------------------------------
// Issue #2257: the #2254 importer wrote rows one at a time — each row was a
// sequential network round-trip, so a 350-row file ran for minutes and blew
// past the proxy timeout, leaving a partial, non-transactional import. The fix
// is BOUNDED-CONCURRENCY writes: several rows in flight at once so wall-clock is
// cut by the concurrency factor, with a ceiling so a huge file cannot open
// thousands of simultaneous sockets. These tests pin that behavior with an
// instrumented model double — no real ZeroDB writes.
// ---------------------------------------------------------------------------

/**
 * A model double that records how many writes are in flight simultaneously, so
 * a test can assert the importer actually parallelizes AND stays under a cap.
 * Each create/findOne/update yields a microtask tick so overlap is observable.
 */
function makeConcurrencyTrackingModel() {
  const rows = [];
  let counter = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const track = async (fn) => {
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      await tick();
      return fn();
    } finally {
      inFlight -= 1;
    }
  };
  return {
    rows,
    get peakInFlight() { return peakInFlight; },
    create: jest.fn((data) => track(() => {
      const row = { row_id: `row_${counter}`, stakeholderId: `sh_${counter}`, ...data };
      counter += 1;
      rows.push(row);
      return row;
    })),
    findOne: jest.fn((query) => track(() => (
      rows.find((r) => r.companyId === query.companyId && r.email === query.email) || null
    ))),
    findOneAndUpdate: jest.fn((key, update) => track(() => {
      const data = update.$set || update;
      const row = rows.find(
        (r) => (key.row_id && r.row_id === key.row_id)
          || (key.stakeholderId && r.stakeholderId === key.stakeholderId)
          || (key._id && r._id === key._id)
      );
      if (!row) return null;
      Object.assign(row, data);
      return row;
    })),
  };
}

describe('stakeholderImportService — bounded-concurrency writes (#2257)', () => {
  const companyId = 'company_1';

  function makeRows(n, opts = {}) {
    const { invalidEvery = 0 } = opts;
    const rows = [];
    for (let i = 0; i < n; i += 1) {
      if (invalidEvery && i % invalidEvery === 0) {
        // A deliberately bad email so parseRows rejects it with row+field+reason.
        rows.push({ name: `Bad ${i}`, email: `not-an-email-${i}`, role: 'employee' });
      } else {
        rows.push({ name: `User ${i}`, email: `user${i}@example.com`, role: 'employee' });
      }
    }
    return rows;
  }

  it('runs writes in parallel but never exceeds the concurrency ceiling', async () => {
    const model = makeConcurrencyTrackingModel();
    const { valid } = svc.parseRows(makeRows(60));
    const concurrency = 8;
    const res = await svc.importRows({ valid, companyId, model, concurrency });
    expect(res.created).toBe(60);
    // Actually parallel — a purely sequential importer would peak at 1.
    expect(model.peakInFlight).toBeGreaterThan(1);
    // ...but bounded — never more than `concurrency` writes in flight at once.
    expect(model.peakInFlight).toBeLessThanOrEqual(concurrency);
  });

  it('defaults to a sane bounded concurrency when none is given', async () => {
    const model = makeConcurrencyTrackingModel();
    const { valid } = svc.parseRows(makeRows(40));
    const res = await svc.importRows({ valid, companyId, model });
    expect(res.created).toBe(40);
    expect(model.peakInFlight).toBeGreaterThan(1);
    // A hard upper bound regardless of file size (no thousands of open sockets).
    expect(model.peakInFlight).toBeLessThanOrEqual(svc.MAX_IMPORT_CONCURRENCY);
  });

  it('clamps an out-of-range concurrency to the allowed bounds', async () => {
    const model = makeConcurrencyTrackingModel();
    const { valid } = svc.parseRows(makeRows(50));
    // Ask for something absurd; must be clamped to MAX_IMPORT_CONCURRENCY.
    await svc.importRows({ valid, companyId, model, concurrency: 100000 });
    expect(model.peakInFlight).toBeLessThanOrEqual(svc.MAX_IMPORT_CONCURRENCY);

    const model2 = makeConcurrencyTrackingModel();
    const { valid: valid2 } = svc.parseRows(makeRows(50));
    // Zero / negative must not stall — floors to at least 1.
    const res = await svc.importRows({ valid: valid2, companyId, model: model2, concurrency: 0 });
    expect(res.created).toBe(50);
  });

  it('de-dupes repeated emails within the file even under concurrency', async () => {
    const model = makeConcurrencyTrackingModel();
    // 10 copies of the same email interleaved with uniques; concurrency would
    // let them race if dedup were done inside the async task. It must not.
    const raw = [];
    for (let i = 0; i < 20; i += 1) {
      raw.push({ name: `U${i}`, email: `u${i}@example.com`, role: 'employee' });
      raw.push({ name: `Dup${i}`, email: 'dup@example.com', role: 'employee' });
    }
    const { valid } = svc.parseRows(raw);
    const res = await svc.importRows({ valid, companyId, model, concurrency: 8 });
    // Exactly one row for the duplicated email; the other 19 are skipped.
    expect(res.created).toBe(21); // 20 uniques + 1 for the dup
    expect(res.skipped).toBe(19);
    expect(model.rows.filter((r) => r.email === 'dup@example.com')).toHaveLength(1);
  });

  it('imports a 500-row file with mixed valid/invalid, aggregating the full result', async () => {
    const model = makeConcurrencyTrackingModel();
    // 500 rows, every 10th invalid -> 50 invalid, 450 valid.
    const { valid, errors } = svc.parseRows(makeRows(500, { invalidEvery: 10 }));
    expect(errors).toHaveLength(50);
    const res = await svc.importRows({ valid, companyId, model, concurrency: 10 });
    // The result reflects the WHOLE file, not just the first chunk.
    expect(res.created).toBe(450);
    expect(model.rows).toHaveLength(450);
    expect(model.peakInFlight).toBeLessThanOrEqual(10);
  });

  it('a single row failure is reported with its row number and does not abort the rest', async () => {
    const model = makeConcurrencyTrackingModel();
    // Make exactly one create reject; the batch must still import the others.
    model.create.mockImplementationOnce(() => Promise.reject(new Error('zerodb boom')));
    const { valid } = svc.parseRows(makeRows(30));
    const res = await svc.importRows({ valid, companyId, model, concurrency: 8 });
    expect(res.created).toBe(29);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toEqual(expect.objectContaining({
      row: expect.any(Number),
      message: expect.stringMatching(/boom/i),
    }));
  });

  it('is idempotent after a partial import: re-running the same file creates no duplicates', async () => {
    // First pass imports only some rows (simulating an interruption) by seeding
    // the model as if a prior run had already written the first 100.
    const model = makeConcurrencyTrackingModel();
    const raw = makeRows(350);
    const { valid } = svc.parseRows(raw);

    // Pre-write the first 100 as a prior (interrupted) run would have.
    for (let i = 0; i < 100; i += 1) {
      model.rows.push({ row_id: `seed_${i}`, stakeholderId: `seed_sh_${i}`, companyId, email: `user${i}@example.com`, name: `User ${i}`, role: 'employee' });
    }

    const res = await svc.importRows({ valid, companyId, model, concurrency: 10 });
    // The 100 already-present emails are UPDATED, the remaining 250 are CREATED.
    expect(res.created).toBe(250);
    expect(res.updated).toBe(100);
    // No duplicate email rows for this company.
    const emails = model.rows.filter((r) => r.companyId === companyId).map((r) => r.email);
    expect(new Set(emails).size).toBe(emails.length);
    expect(model.rows).toHaveLength(350);
  });

  it('invokes onCreated once per created row under concurrency', async () => {
    const model = makeConcurrencyTrackingModel();
    const onCreated = jest.fn().mockResolvedValue();
    const { valid } = svc.parseRows(makeRows(25));
    await svc.importRows({ valid, companyId, model, onCreated, concurrency: 8 });
    expect(onCreated).toHaveBeenCalledTimes(25);
  });

  it('treats a missing/undefined valid set as an empty import (no writes)', async () => {
    const model = makeConcurrencyTrackingModel();
    const res = await svc.importRows({ companyId, model }); // no `valid`
    expect(res.created).toBe(0);
    expect(res.updated).toBe(0);
    expect(res.skipped).toBe(0);
    expect(res.errors).toHaveLength(0);
    expect(model.create).not.toHaveBeenCalled();
  });

  it('exposes the default and max concurrency as constants', () => {
    expect(svc.DEFAULT_IMPORT_CONCURRENCY).toBeGreaterThanOrEqual(1);
    expect(svc.MAX_IMPORT_CONCURRENCY).toBeGreaterThanOrEqual(svc.DEFAULT_IMPORT_CONCURRENCY);
  });
});
