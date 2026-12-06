/**
 * Issue #768: QuickBooks feature security review, as automated tests.
 *
 * #768's acceptance is explicit that the checklist must be "covered by
 * automated tests, not just manual review" — so this file IS the review. Each
 * describe block is one checklist item, and each assertion is the thing that
 * would have to break for that item to regress.
 *
 * TWO REAL GAPS THIS AUDIT FOUND IN MY OWN #766/#767 WORK, both now fixed:
 *
 *   1. #767's `quickbooks_connection_status` tool called
 *      `/api/v1/integrations/quickbooks/connection` — AN ENDPOINT THAT DOES
 *      NOT EXIST. The router serves only `/sync` and `/status`, so the tool
 *      would have 404'd on every call. No test caught it because a mocked
 *      axios client answers whatever URL it is handed. Fixed, with a
 *      URL-against-real-routes check added in the MCP package.
 *
 *   2. #766's four write routes had NO `auditAction` middleware. #766 recorded
 *      `matchedBy`/`matchedAt` on the row, which is the record's own
 *      provenance — but #768's checklist asks for the platform audit trail
 *      too, and those are different things: a row's `matchedBy` is OVERWRITTEN
 *      by the next decision, so without the audit log there is no durable
 *      history of who rejected a match before someone else confirmed it.
 *
 * Writing the review as tests rather than ticking boxes is what surfaced both.
 */

const fs = require('fs');
const path = require('path');
const parser = require('@babel/parser');

const REPO = path.join(__dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

/**
 * True if `source` contains a REAL invocation of `<objectName>.<methodName>(...)`
 * — a CallExpression whose callee is a MemberExpression matching object.method
 * (dot or computed/bracket form) — as opposed to source text that merely
 * mentions the same characters, such as a `//` or `/* *\/` comment describing
 * the method by name.
 *
 * This replaces a plain `/SAFE\.create/`-style regex over raw source, which
 * cannot distinguish a call from prose about one (#2250): a JSDoc comment
 * that documents "the tests assert `SAFE.create` is never called" contains
 * that exact substring without ever calling it, and the regex flagged the
 * comment itself. Walking the AST instead of the text fixes the false
 * positive AND closes the matching false-negative the regex had: it also
 * catches the call when written as `SAFE['create'](...)`, which a bare
 * substring match on `SAFE.create` would silently miss.
 */
function hasRealMethodCall(source, objectName, methodName) {
  const ast = parser.parse(source, {
    sourceType: 'unambiguous',
    plugins: ['jsx'],
    errorRecovery: true,
  });

  const isTargetCallee = (callee) => {
    if (!callee || callee.type !== 'MemberExpression') return false;
    if (callee.object?.type !== 'Identifier' || callee.object.name !== objectName) return false;
    if (!callee.computed) {
      return callee.property?.type === 'Identifier' && callee.property.name === methodName;
    }
    return callee.property?.type === 'StringLiteral' && callee.property.value === methodName;
  };

  let found = false;
  const walk = (node) => {
    if (found || node == null || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node.type === 'CallExpression' && isTargetCallee(node.callee)) {
      found = true;
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end' || key === 'range') continue;
      const value = node[key];
      if (value && typeof value === 'object') walk(value);
    }
  };

  walk(ast.program.body);
  return found;
}

const reconciliationRoutes = read('routes/v1/capitalReconciliationRoutes.js');
const quickbooksRoutes = read('routes/v1/quickbooksRoutes.js');
const connectionModel = read('models/AccountingConnection.js');
const tokenEncryption = read('utils/tokenEncryption.js');

describe('#768 item 1 — OAuth only, no credential storage', () => {
  it('the connection model stores no password or API-key field', () => {
    // A QuickBooks password or developer key at rest would be a credential we
    // never need: OAuth gives us tokens, which are revocable and scoped.
    expect(connectionModel).not.toMatch(/^\s*password\s*:/m);
    expect(connectionModel).not.toMatch(/^\s*apiKey\s*:/m);
    expect(connectionModel).not.toMatch(/^\s*clientSecret\s*:/m);
  });

  it('stores only ENCRYPTED token fields', () => {
    expect(connectionModel).toMatch(/accessTokenEncrypted/);
    expect(connectionModel).toMatch(/refreshTokenEncrypted/);
    // No plaintext twin.
    expect(connectionModel).not.toMatch(/^\s*accessToken\s*:\s*\{/m);
    expect(connectionModel).not.toMatch(/^\s*refreshToken\s*:\s*\{/m);
  });
});

describe('#768 item 2 — tokens encrypted at rest, and encryption FAILS CLOSED', () => {
  const { encrypt, decrypt } = require('../../utils/tokenEncryption');
  const ORIGINAL = process.env.ENCRYPTION_KEY;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = ORIGINAL;
  });

  it('round-trips a token', () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    const token = 'qb-access-token-abc123';
    expect(decrypt(encrypt(token))).toBe(token);
  });

  it('ciphertext does not contain the plaintext', () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    expect(encrypt('qb-access-token-abc123')).not.toContain('qb-access-token');
  });

  it('THROWS rather than storing plaintext when no key is configured', () => {
    // The #1062/#947/#1488 failure mode: a guard whose precondition is an env
    // var, failing open. Here it must fail closed — a connection that silently
    // stored its tokens in the clear would be worse than one that cannot be
    // created.
    delete process.env.ENCRYPTION_KEY;
    expect(() => encrypt('qb-access-token-abc123')).toThrow(/ENCRYPTION_KEY/);
  });

  it('refuses to decrypt tampered ciphertext', () => {
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    const ct = encrypt('qb-access-token-abc123');
    const tampered = `${ct.slice(0, -4)}0000`;
    expect(() => decrypt(tampered)).toThrow();
  });

  it('the encryption module itself never returns plaintext on error', () => {
    // A `catch { return plaintext }` anywhere in here would defeat the whole
    // thing silently.
    expect(tokenEncryption).not.toMatch(/catch[\s\S]{0,80}return\s+plaintext/);
  });
});

describe('#768 item 3 — tenant isolation on every new endpoint', () => {
  it('every reconciliation handler resolves the company server-side', () => {
    const controller = read('controllers/capitalReconciliationController.js');
    // resolveTargetCompanyId honours an override only for the platform tier
    // and otherwise pins to the caller's JWT.
    expect(controller).toMatch(/resolveTargetCompanyId/);
  });

  it('no reconciliation handler reads companyId from the request body', () => {
    const controller = read('controllers/capitalReconciliationController.js');
    expect(controller).not.toMatch(/req\.body\.companyId/);
    expect(controller).not.toMatch(/req\.body\?\.companyId/);
  });

  it('the matching engine refuses to run unscoped', () => {
    const service = read('services/capitalReconciliationService.js');
    expect(service).toMatch(/requires a companyId/);
  });

  it('both reconciliation layers re-compare the company EXACTLY in memory', () => {
    // ZeroDB substring-matches string fields on reads (#979), so the filter
    // term alone is not the boundary: 'ainative-studio' also matches
    // 'ainative-studio-team', which is a real sibling tenant here.
    for (const rel of [
      'controllers/capitalReconciliationController.js',
      'services/capitalReconciliationService.js',
    ]) {
      expect(read(rel)).toMatch(/String\([^)]*companyId[^)]*\)\s*!==\s*String\(/);
    }
  });

  it('the behavioural tenancy tests exist and are not vacuous', () => {
    // The assertions above are textual. The real proof is behavioural, and it
    // lives in the two suites #764/#766 shipped — this pins that they still
    // cover the cross-tenant cases rather than having been trimmed.
    const actions = read('tests/security/reconciliationActionsApi.test.js');
    const engine = read('tests/unit/services/capitalReconciliationService.test.js');
    expect(actions).toMatch(/another company/i);
    expect(actions).toMatch(/sibling-prefix/i);
    expect(engine).toMatch(/never matches against another company/i);
  });
});

describe('#768 item 4 — RBAC applied consistently', () => {
  it('reconciliation writes are gated to cap-table-managing roles', () => {
    const m = reconciliationRoutes.match(/const RECONCILE_WRITE_ROLES = \[([^\]]+)\]/);
    expect(m).toBeTruthy();
    const roles = m[1].split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);
    expect(roles).toEqual(expect.arrayContaining(['super_admin', 'admin', 'founder']));
    expect(roles).not.toContain('employee');
    expect(roles).not.toContain('investor');
  });

  it('the accountant can READ the queue but not commit a decision', () => {
    // #768 asks to "confirm accountant role's access level per PRD". The
    // accountant works the queue, so they must see it; committing a decision
    // changes what the cap table says a transaction funded, so they must not.
    const readM = reconciliationRoutes.match(/const RECONCILE_READ_ROLES = \[([^\]]+)\]/);
    const writeM = reconciliationRoutes.match(/const RECONCILE_WRITE_ROLES = \[([^\]]+)\]/);
    const parse = (x) => x[1].split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);

    expect(parse(readM)).toContain('accountant');
    expect(parse(writeM)).not.toContain('accountant');
  });

  it('sync is gated and does not admit employee or investor', () => {
    const m = quickbooksRoutes.match(/const SYNC_ROLES = \[([^\]]+)\]/);
    expect(m).toBeTruthy();
    const roles = m[1].split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);
    expect(roles).not.toContain('employee');
    expect(roles).not.toContain('investor');
  });

  it('both route files authenticate before any route', () => {
    for (const src of [reconciliationRoutes, quickbooksRoutes]) {
      expect(src).toMatch(/router\.use\(authenticateToken\)/);
      // The blanket auth must precede the first route declaration, or an
      // unauthenticated request reaches a handler.
      expect(src.indexOf('router.use(authenticateToken)')).toBeLessThan(
        Math.min(...['router.get(', 'router.post('].map((p) => {
          const i = src.indexOf(p);
          return i === -1 ? Number.MAX_SAFE_INTEGER : i;
        }))
      );
    }
  });
});

describe('#768 item 5 — every action in the platform audit trail', () => {
  // THE SECOND GAP THIS AUDIT FOUND. #766 wrote matchedBy/matchedAt onto the
  // ROW, which is the record's own provenance — but a row's matchedBy is
  // overwritten by the next decision, so there was no durable history of who
  // rejected a match before someone else confirmed it.
  it('imports the auditAction middleware', () => {
    expect(reconciliationRoutes).toMatch(/auditAction/);
  });

  it.each(['confirm', 'reject', 'ignore', 'link'])(
    'the %s action is wrapped in auditAction',
    (verb) => {
      const m = reconciliationRoutes.match(
        new RegExp(`router\\.post\\('/:id/${verb}'[\\s\\S]{0,260}?\\)\\s*;`)
      );
      expect(m).toBeTruthy();
      expect(m[0]).toMatch(/auditAction\(/);
      expect(m[0]).toMatch(/capital_reconciliation/);
    }
  );

  it('the sync action is audited too', () => {
    const m = quickbooksRoutes.match(/router\.post\('\/sync'[\s\S]{0,300}?\)\s*;/);
    expect(m).toBeTruthy();
    expect(m[0]).toMatch(/auditAction\(/);
  });

  it('#760\'s OAuth lifecycle routes are audited', () => {
    // Added when #760 landed mid-review. Connecting or disconnecting an
    // accounting provider changes which external ledger this tenant's capital
    // records reconcile against, and a disconnect destroys stored tokens —
    // both are exactly what the audit trail is for. Caught because the rebase
    // conflict put #760's new routes in front of me; without this they would
    // have shipped unaudited while the checklist read as complete.
    for (const [method, route] of [['get', '/connect'], ['get', '/callback'], ['delete', '/']]) {
      const re = new RegExp(`router\\.${method}\\('${route.replace('/', '\\/')}'[\\s\\S]{0,300}?\\)\\s*;`);
      const m = quickbooksRoutes.match(re);
      expect(m).toBeTruthy();
      expect(m[0]).toMatch(/auditAction\(/);
    }
  });

  it('#760\'s connect/disconnect are gated to founder/admin', () => {
    // #768's checklist: "RBAC applied consistently: connect/disconnect, sync,
    // and reconciliation actions restricted to appropriate roles".
    const m = quickbooksRoutes.match(/const CONNECT_ROLES = \[([^\]]+)\]/);
    expect(m).toBeTruthy();
    const roles = m[1].split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);
    expect(roles).toEqual(expect.arrayContaining(['super_admin', 'admin', 'founder']));
    expect(roles).not.toContain('employee');
    expect(roles).not.toContain('investor');
    expect(roles).not.toContain('accountant');
  });

  it('the row-level actor still comes from the token, not the body', () => {
    const controller = read('controllers/capitalReconciliationController.js');
    expect(controller).not.toMatch(/matchedBy:\s*req\.body/);
    expect(controller).toMatch(/req\.user\?\.userId/);
  });
});

describe('#768 item 6 — webhook signature validation', () => {
  it('there is no unvalidated QuickBooks webhook route', () => {
    // #768 asks for signature validation "if/where QuickBooks webhooks are
    // used". None exist yet, and the correct review outcome is to assert that
    // rather than to tick the box — so if one is added without a signature
    // check, this fails.
    expect(quickbooksRoutes).not.toMatch(/webhook/i);

    const appSource = read('app.js');
    const qbWebhookMount = /quickbooks[A-Za-z]*Webhook/i.test(appSource);
    expect(qbWebhookMount).toBe(false);
  });
});

describe('#768 item 7 — no write-back to QuickBooks', () => {
  it('the QuickBooks client performs no writes against the external API', () => {
    // "read-heavy by design — confirm no write-back paths exist". A POST/PUT
    // to QuickBooks would mutate a customer's accounting ledger, which this
    // integration is not scoped to do.
    const client = read('services/quickbooksService.js');
    // Calls to the EXTERNAL api (quickbooks domain), not internal helpers.
    const externalWrites = client.match(/\.(post|put|patch|delete)\(\s*[`'"]https?:\/\/[^`'"]*(intuit|quickbooks)/gi);
    expect(externalWrites).toBeNull();
  });

  it('the sync service only reads from the provider', () => {
    const sync = read('services/quickbooksSyncService.js');
    const externalWrites = sync.match(/\.(post|put|patch|delete)\(\s*[`'"]https?:\/\/[^`'"]*(intuit|quickbooks)/gi);
    expect(externalWrites).toBeNull();
  });
});

describe('#768 the never-auto-create guarantee, end to end', () => {
  // The PRD rule crosses all three layers I built. Asserted here as one place,
  // because that is what a reviewer actually wants to know.
  //
  // These check for a REAL call expression via the AST (see hasRealMethodCall
  // above), not a raw-text/regex match over the source. A regex match on
  // `/SAFE\.create|ConvertibleNote\.create/` false-positives on a comment that
  // merely documents the guarantee (#2250) — both files' module-level JSDoc
  // names these methods while explaining that they are never invoked.
  it('the matching engine creates no capital record', () => {
    const service = read('services/capitalReconciliationService.js');
    expect(hasRealMethodCall(service, 'SAFE', 'create')).toBe(false);
    expect(hasRealMethodCall(service, 'ConvertibleNote', 'create')).toBe(false);
  });

  it('the actions API creates no capital record', () => {
    const controller = read('controllers/capitalReconciliationController.js');
    expect(hasRealMethodCall(controller, 'SAFE', 'create')).toBe(false);
    expect(hasRealMethodCall(controller, 'ConvertibleNote', 'create')).toBe(false);
  });

  it('the MCP write tools gate on an explicit confirm flag', () => {
    const tool = read('packages/opencap-mcp/src/tools/reconciliation.ts');
    expect(tool).toMatch(/confirm !== true/);
    expect(tool).toMatch(/CONFIRMATION REQUIRED/);
  });

  // Proves the check above is not just passing vacuously (e.g. from a typo
  // that makes it always false). hasRealMethodCall must still correctly FAIL
  // the guarantee if a real call is actually introduced — including through
  // the aliased/bracket form the original regex could not see either way.
  it('hasRealMethodCall detects a real call if one is introduced, including bracket-aliased', () => {
    const directCall = `
      const SAFE = require('../models/SAFE');
      async function create() { await SAFE.create({ companyId }); }
    `;
    const bracketCall = `
      const SAFE = require('../models/SAFE');
      async function create() { return SAFE['create']({ companyId }); }
    `;
    const noteCall = `
      const ConvertibleNote = require('../models/ConvertibleNote');
      function f() { ConvertibleNote.create(payload); }
    `;
    // Sanity: a comment merely naming the method must NOT be flagged — this
    // is the exact shape of the false positive #2250 reported.
    const commentOnly = `
      /**
       * mint a SAFE, a note, or any equity. The tests assert \`SAFE.create\`
       * and \`ConvertibleNote.create\` are never called.
       */
      function f() {}
    `;

    expect(hasRealMethodCall(directCall, 'SAFE', 'create')).toBe(true);
    expect(hasRealMethodCall(bracketCall, 'SAFE', 'create')).toBe(true);
    expect(hasRealMethodCall(noteCall, 'ConvertibleNote', 'create')).toBe(true);
    expect(hasRealMethodCall(commentOnly, 'SAFE', 'create')).toBe(false);
    expect(hasRealMethodCall(commentOnly, 'ConvertibleNote', 'create')).toBe(false);
  });
});
