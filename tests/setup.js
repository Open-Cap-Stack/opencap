/**
 * Test Setup Configuration
 *
 * Configures the test environment for ZeroDB using mocks.
 * MongoDB has been removed - all tests use ZeroDB mocks.
 *
 * The ZeroDB service is automatically mocked to avoid requiring
 * authentication credentials during testing.
 */

// Increase Jest timeout for setup/teardown hooks (30 seconds)
jest.setTimeout(30000);

// Load ZeroDB mocks
const zerodbMocksModule = require('./utils/zerodbMocks');
const { zerodbMock } = require('./mocks');

// Store the mock instance
let zerodbMocks;

// Mock the ZeroDB service module.
//
// ====================================================================
// THIS MOCK APPLIES TO EVERY SUITE IN THE REPO (setupFilesAfterEnv in
// config/jest.config.js). IF YOUR TEST EXERCISES THE REAL SERVICE, YOU
// MUST OPT OUT EXPLICITLY:
//
//     jest.unmock('../../services/zerodbService');
//
// Two traps that have each cost a debugging session (#1033, #1260):
//
// 1. The factory below does not implement every method on the real
//    singleton — `_reportVanishedFilter`, `_normalizeFilterForZeroDB`,
//    `_rowMatchesFilterExactly`, `resolveFilterPath` and the local-fallback
//    internals are all absent. A test that calls one gets
//
//        TypeError: zerodbService._X is not a function
//
//    which reads as a MISSING IMPLEMENTATION rather than a mocking
//    problem. Both times it was first misdiagnosed that way. The methods
//    are present on the real module; only this mock lacks them.
//
// 2. Bare `npx jest` does NOT load config/jest.config.js, so it does not
//    apply this file at all. A suite that needs `unmock` therefore PASSES
//    when run as `npx jest path/to/test` and FAILS under `npm test`. Always
//    verify with the project config:
//
//        NODE_ENV=test npx jest --config config/jest.config.js <path>
//
// Prefer `unmock` over extending this factory when the suite's purpose is
// to pin the real implementation's behaviour — asserting against a
// reimplementation here makes such a test vacuous, which is precisely what
// its anti-vacuity cases exist to prevent.
// ====================================================================
jest.mock('../services/zerodbService', () => {
  const mockData = new Map();
  let idCounter = 0;

  const generateId = () => {
    idCounter++;
    return `mock-id-${Date.now()}-${idCounter}`;
  };

  return {
    // Basic initialization
    initialize: jest.fn().mockResolvedValue({
      projectId: 'test-project-id',
      databaseStatus: { status: 'active' }
    }),
    initializeProject: jest.fn().mockResolvedValue({
      id: 'test-project-id',
      name: 'OpenCap Test'
    }),
    projectId: 'test-project-id',
    token: 'mock-token',

    // Table operations
    createTable: jest.fn().mockResolvedValue({ success: true }),
    deleteTable: jest.fn().mockResolvedValue({ success: true }),
    listTables: jest.fn().mockResolvedValue([]),

    // Row operations
    insertRow: jest.fn().mockImplementation((tableName, data) => {
      const id = data._id || generateId();
      const row = { _id: id, row_id: id, ...data, createdAt: new Date().toISOString() };
      return Promise.resolve({ data: [row] });
    }),
    insertRows: jest.fn().mockImplementation((tableName, rows) => {
      const results = rows.map(data => {
        const id = data._id || generateId();
        return { _id: id, row_id: id, ...data, createdAt: new Date().toISOString() };
      });
      return Promise.resolve({ data: results });
    }),
    queryTable: jest.fn().mockResolvedValue([]),

    // Issue #1326: these are PURE helpers on the real service, not I/O. Mocking
    // them away is what turns a consolidation onto a shared helper into
    // "zerodbService.unwrapRows is not a function" in every suite that mocks
    // this module — and, worse, it hid #1082's assertRealQuery/markQueryFailed
    // from every mocked suite, so the guarantee they provide was untestable
    // anywhere the mock was in play (the #1355 family).
    //
    // Implemented for real rather than stubbed: a jest.fn() returning [] would
    // make every unwrap silently yield nothing, which is a far more confusing
    // failure than a missing function.
    markQueryFailed: (rows, errorCode, tableName) => {
      const marked = Array.isArray(rows) ? rows : [];
      const hidden = (key, value) => Object.defineProperty(marked, key, {
        value, enumerable: false, writable: true, configurable: true,
      });
      hidden('queryFailed', true);
      hidden('error', errorCode);
      hidden('tableName', tableName);
      return marked;
    },
    TABLE_NOT_FOUND: 'TABLE_NOT_FOUND',
    queryDidFail: (result) => Boolean(
      result && (result.queryFailed || (result.data && result.data.queryFailed))
    ),
    assertRealQuery: (result, tableName) => {
      if (result && result.queryFailed) {
        throw new Error(
          `[ZeroDB #1082] Refusing to treat a failed query as data: table ` +
          `'${tableName || result.tableName || 'unknown'}' returned ` +
          `${result.error || 'QUERY_FAILED'}.`
        );
      }
      return result;
    },
    unwrapRows: (result, tableName, options = {}) => {
      const raw = (result && result.data) || (result && result.rows) || result || [];
      const rows = Array.isArray(raw) ? raw : [];
      const { idFields = [], preferRowDataId = false } = options;
      const flat = rows.map((item) => {
        if (!item || !item.row_data) return item;
        const out = { ...item.row_data, row_id: item.row_id };
        for (const field of idFields) {
          const fromRow = item.row_data[field] !== undefined
            ? item.row_data[field]
            : item.row_data.id;
          out[field] = preferRowDataId ? (fromRow || item.row_id) : (item.row_id || fromRow);
        }
        return out;
      });
      const failed = (result && result.queryFailed) || (raw && raw.queryFailed);
      if (!failed) return flat;
      const marked = flat;
      for (const [k, v] of [
        ['queryFailed', true],
        ['error', (result && result.error) || (raw && raw.error) || 'TABLE_NOT_FOUND'],
        ['tableName', (result && result.tableName) || (raw && raw.tableName) || tableName],
      ]) {
        Object.defineProperty(marked, k, {
          value: v, enumerable: false, writable: true, configurable: true,
        });
      }
      return marked;
    },
    queryRows: jest.fn().mockResolvedValue([]),
    updateRows: jest.fn().mockResolvedValue({ modified_count: 1, matched_count: 1 }),
    updateRowsByQuery: jest.fn().mockResolvedValue({ modified_count: 1, matched_count: 1 }),
    deleteRows: jest.fn().mockResolvedValue({ deleted_count: 1 }),
    deleteRowsByQuery: jest.fn().mockResolvedValue({ deleted_count: 1 }),
    deleteRowById: jest.fn().mockResolvedValue({ deleted_count: 1 }),
    countRows: jest.fn().mockResolvedValue(0),

    // Vector operations
    upsertVector: jest.fn().mockResolvedValue({ success: true, vectorId: 'mock-vector-id' }),
    searchVectors: jest.fn().mockResolvedValue({ results: [] }),
    listVectors: jest.fn().mockResolvedValue({ vectors: [] }),

    // Memory operations
    storeMemory: jest.fn().mockResolvedValue({ success: true }),
    listMemory: jest.fn().mockResolvedValue({ memories: [] }),

    // Event operations
    publishEvent: jest.fn().mockResolvedValue({ success: true }),
    listEvents: jest.fn().mockResolvedValue({ events: [] }),

    // File operations
    uploadFileMetadata: jest.fn().mockResolvedValue({ success: true }),
    listFiles: jest.fn().mockResolvedValue({ files: [] }),

    // RLHF and agent operations
    logRLHF: jest.fn().mockResolvedValue({ success: true }),
    storeAgentLog: jest.fn().mockResolvedValue({ success: true }),
    listAgentLogs: jest.fn().mockResolvedValue({ logs: [] }),

    // Database status
    getDatabaseStatus: jest.fn().mockResolvedValue({ status: 'active' }),

    // Internal helper
    _normalizeFilterForZeroDB: jest.fn().mockImplementation(filter => filter)
  };
});

beforeAll(async () => {
  try {
    // Initialize ZeroDB mocks
    zerodbMocks = zerodbMocksModule.createZeroDBMocks();
    await zerodbMocks.initialize('test-project');

    // Set test environment variables
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_ZERODB = 'true';
    process.env.ZERODB_API_KEY = 'test-api-key';
    process.env.AINATIVE_API_TOKEN = 'test-token';
  } catch (error) {
    console.error('Test setup beforeAll error:', error.message);
    // Don't throw - let tests handle initialization gracefully
  }
}, 30000);

beforeEach(async () => {
  try {
    // Clear and reset ZeroDB mocks before each test
    zerodbMocksModule.resetZeroDBMocks();
    zerodbMocks = zerodbMocksModule.createZeroDBMocks();

    // Also reset the service mock
    const zerodbService = require('../services/zerodbService');
    Object.keys(zerodbService).forEach(key => {
      if (zerodbService[key] && typeof zerodbService[key].mockClear === 'function') {
        zerodbService[key].mockClear();
      }
    });
  } catch (error) {
    // Ignore errors during beforeEach - tests may have custom setup
  }
}, 15000);

afterAll(async () => {
  try {
    // Clean up ZeroDB mocks
    zerodbMocksModule.resetZeroDBMocks();
    zerodbMocks = null;
  } catch (error) {
    console.error('Test setup afterAll error:', error.message);
  }
}, 30000);

/**
 * Get the current ZeroDB mocks (for test use)
 * @returns {Object|null} ZeroDB mocks or null
 */
function getZeroDBMocks() {
  return zerodbMocks;
}

/**
 * Check if using ZeroDB test mode
 * Always returns true since MongoDB has been removed
 * @returns {boolean}
 */
function isUsingZeroDB() {
  return true;
}

/**
 * Check if using dual mode testing
 * Always returns false since MongoDB has been removed
 * @returns {boolean}
 */
function isUsingDualMode() {
  return false;
}

/**
 * Get the ZeroDB mocks module (for direct access to utilities)
 * @returns {Object}
 */
function getZeroDBMocksModule() {
  return zerodbMocksModule;
}

/**
 * Get the mocked ZeroDB service
 * @returns {Object} The mocked zerodbService module
 */
function getMockedZeroDBService() {
  return require('../services/zerodbService');
}

/**
 * Seed test data into ZeroDB mock storage
 * @param {string} tableName - Name of the table
 * @param {Array} data - Array of data objects to seed
 */
function seedTestData(tableName, data) {
  zerodbMocksModule.seedMockData(tableName, data);
}

/**
 * Clear test data from a specific table
 * @param {string} tableName - Name of the table to clear
 */
function clearTestData(tableName) {
  zerodbMocksModule.clearMockTable(tableName);
}

/**
 * Clear all test data from all tables
 */
function clearAllTestData() {
  zerodbMocksModule.clearAllMockTables();
}

module.exports = {
  getZeroDBMocks,
  isUsingZeroDB,
  isUsingDualMode,
  getZeroDBMocksModule,
  getMockedZeroDBService,
  seedTestData,
  clearTestData,
  clearAllTestData
};
