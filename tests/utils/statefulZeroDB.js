/**
 * In-memory storage for integration suites.
 *
 * The global mock in tests/setup.js resolves `queryTable` to [] whatever was
 * inserted, so a create-then-read workflow cannot work against it. Call
 * useStatefulZeroDB() from a suite that needs one; it replaces the data methods
 * on the already-mocked service with a store that round-trips.
 */

const { randomUUID } = require('crypto');
const zerodbService = require('../../services/zerodbService');

const OPERATORS = {
  $eq: (actual, wanted) => actual === wanted,
  $ne: (actual, wanted) => actual !== wanted,
  $in: (actual, wanted) => wanted.includes(actual),
  $nin: (actual, wanted) => !wanted.includes(actual),
  $gt: (actual, wanted) => actual > wanted,
  $gte: (actual, wanted) => actual >= wanted,
  $lt: (actual, wanted) => actual < wanted,
  $lte: (actual, wanted) => actual <= wanted,
  $exists: (actual, wanted) => (actual !== undefined) === wanted,
};

const read = (row, path) => path.split('.').reduce((value, key) => value?.[key], row);

function matches(row, filter = {}) {
  return Object.entries(filter).every(([key, wanted]) => {
    if (key === '$or') return wanted.some((clause) => matches(row, clause));
    if (key === '$and') return wanted.every((clause) => matches(row, clause));
    const actual = read(row, key);
    if (wanted && typeof wanted === 'object' && !Array.isArray(wanted)) {
      if ('$regex' in wanted) {
        return new RegExp(wanted.$regex, wanted.$options).test(String(actual ?? ''));
      }
      return Object.entries(wanted).every(([operator, operand]) => {
        if (!OPERATORS[operator]) throw new Error(`statefulZeroDB: unsupported operator ${operator}`);
        return OPERATORS[operator](actual, operand);
      });
    }
    return wanted === undefined || actual === wanted;
  });
}

function useStatefulZeroDB() {
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name);
  };
  const insert = (name, data) => {
    const id = randomUUID(); // the real service uses UUID row ids
    const row = { _id: id, createdAt: new Date().toISOString(), ...data, row_id: id };
    table(name).push(row);
    return { ...row };
  };

  zerodbService.insertRow.mockImplementation(async (name, data) => ({ data: [insert(name, data)] }));
  zerodbService.insertRows.mockImplementation(async (name, rows) => ({ data: rows.map((r) => insert(name, r)) }));
  // The live API wraps each row as { row_id, row_data }, and some handlers read
  // row_data directly. Offer it without it showing up when a row is serialised.
  const shaped = (row) => Object.defineProperty({ ...row }, 'row_data', { value: { ...row }, enumerable: false });
  const query = (name, filter) => table(name).filter((row) => matches(row, filter)).map(shaped);
  zerodbService.queryRows.mockImplementation(async (name, filter) => query(name, filter));
  zerodbService.queryTable.mockImplementation(async (name, { filter, skip = 0, limit = 100 } = {}) =>
    query(name, filter).slice(skip, skip + limit));
  zerodbService.updateRows.mockImplementation(async (name, { filter, update } = {}) => {
    const hits = table(name).filter((row) => matches(row, filter));
    hits.forEach((row) => Object.assign(row, update.$set || update));
    return { modified_count: hits.length, matched_count: hits.length };
  });
  const remove = (name, predicate) => {
    const rows = table(name);
    const kept = rows.filter((row) => !predicate(row));
    tables.set(name, kept);
    return { deleted_count: rows.length - kept.length };
  };
  zerodbService.deleteRows.mockImplementation(async (name, { filter } = {}) => remove(name, (row) => matches(row, filter)));
  zerodbService.deleteRowById.mockImplementation(async (name, rowId) => remove(name, (row) => row.row_id === rowId));

  // Model.findByIdAndUpdate writes a single row through the raw client.
  zerodbService._withRetry = jest.fn((operation) => operation());
  zerodbService.client = {
    ...zerodbService.client,
    put: jest.fn(async (url, { row_data: rowData }) => {
      const [, name, rowId] = url.match(/tables\/([^/]+)\/rows\/([^/]+)$/);
      const row = table(name).find((candidate) => candidate.row_id === rowId);
      Object.assign(row, rowData);
      return { data: row };
    }),
  };

  return { tables, insert };
}

module.exports = { useStatefulZeroDB };
