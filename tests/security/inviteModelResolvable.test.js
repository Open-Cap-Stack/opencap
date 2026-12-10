/**
 * Issue #2259: the invite controller's model name MUST resolve to a real table
 * against the REAL databaseAdapter.
 *
 * WHY THIS IS A SEPARATE, UNMOCKED TEST. inviteManagementController.zerodb.test.js
 * mocks databaseAdapter, so `_modelToTableName` never runs there — which is
 * precisely why it stayed green while production returned 500 on every GET/POST
 * /api/v1/invites. The controller used MODEL_NAME = 'Invite', a name that is
 * neither in `tableNameMap` nor grandfathered in `FALLBACK_ALLOWED_MODELS`, so
 * every adapter call threw UNMAPPED_MODEL_TABLE (#1023's fail-fast guard) and
 * was caught into a blanket 500.
 *
 * This test calls the real resolver, so a regression (reverting to 'Invite', or
 * any other unmapped name) fails here instead of only in production.
 */

const databaseAdapter = require('../../services/databaseAdapter');

// Read the controller source and extract the model name it actually uses, so
// this test pins the controller rather than a copy of its constant.
const fs = require('fs');
const path = require('path');

describe('invite controller model name resolves to a real table (#2259)', () => {
  const controllerSrc = fs.readFileSync(
    path.join(__dirname, '../../controllers/inviteManagementController.js'),
    'utf8'
  );

  it('declares a MODEL_NAME the real databaseAdapter can resolve', () => {
    const match = controllerSrc.match(/const\s+MODEL_NAME\s*=\s*'([^']+)'/);
    expect(match).not.toBeNull();
    const modelName = match[1];

    // The resolver throws UNMAPPED_MODEL_TABLE for an unknown model — the exact
    // production failure. A resolvable name returns a non-empty table string.
    expect(() => databaseAdapter._modelToTableName(modelName)).not.toThrow();
    const table = databaseAdapter._modelToTableName(modelName);
    expect(typeof table).toBe('string');
    expect(table.length).toBeGreaterThan(0);
  });

  it('resolves to the invite_management table the model declares', () => {
    const modelName = controllerSrc.match(/const\s+MODEL_NAME\s*=\s*'([^']+)'/)[1];
    expect(databaseAdapter._modelToTableName(modelName)).toBe('invite_management');
  });

  it("the old broken name 'Invite' really does throw (guards the fix's premise)", () => {
    expect(() => databaseAdapter._modelToTableName('Invite')).toThrow();
  });
});
