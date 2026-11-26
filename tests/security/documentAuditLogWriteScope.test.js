/**
 * Regression tests for #1265 — the WRITE half of the document-audit tenancy gap.
 *
 * #1214 (merged as #1259) scoped this file's three unscoped READ handlers. The
 * write path was not part of that issue and stayed live:
 *
 *   controllers/documentAuditController.js  logAuditEntry
 *     metadata: { ...metadata, companyId: metadata?.companyId || req.user?.companyId }
 *
 *   middleware/documentAuditMiddleware.js   buildMetadata
 *     companyId: req.body?.companyId || req.params?.companyId || req.user?.companyId
 *
 * `||` READS AS A FALLBACK AND IS NOT ONE. The client-supplied value WINS
 * whenever it is supplied, so the caller — any ordinary company-scoped role the
 * route gate admits, which since #1007/#1008 includes `admin` — chose which
 * tenant its audit entry was filed under. #1203's shape.
 *
 * #1214 MADE THIS WORSE RATHER THAN BETTER, which is the reason it is worth its
 * own issue rather than a footnote. `metadata.companyId` is now exactly the
 * field the read path scopes on (#1259's scopeEntriesToCompany), so a planted
 * entry:
 *
 *   - lands in the VICTIM's compliance trail — a forged audit record carrying a
 *     genuine, server-derived `actor` block, in a cap-table platform;
 *   - DISAPPEARS from the author's own scoped reads. The write is
 *     self-concealing. Before #1259 an unscoped read would at least have shown
 *     it.
 *
 * The middleware sibling is UNMOUNTED (required by nothing outside its own
 * tests), so it was a landmine and not a live exposure. Asserted separately
 * below and labelled as such, because conflating "fixed a landmine" with
 * "closed a live hole" is #1094's shape — a visible control that stops the
 * next reviewer looking for the real one.
 *
 * These tests assert on the object that actually reaches
 * DocumentAuditService.logAction, not on the controller's internals, so a fix
 * that computes a companyId and forgets to put it on the row still fails.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/zerodbService', () => ({
  queryTable: jest.fn().mockResolvedValue({ rows: [] }),
  insertRow: jest.fn().mockResolvedValue({ rows: [{}] }),
  query: jest.fn().mockResolvedValue({ results: [] }),
  createTable: jest.fn().mockResolvedValue({})
}));

jest.mock('../../services/documentAuditService', () => ({
  logAction: jest.fn().mockResolvedValue({ auditId: 'audit-1' }),
  getActionTypes: jest.fn().mockReturnValue(['viewed', 'edited', 'deleted', 'shared'])
}));

const controller = require('../../controllers/documentAuditController');
const auditMiddleware = require('../../middleware/documentAuditMiddleware');
const DocumentAuditService = require('../../services/documentAuditService');

const OWN = 'COMP-OWN-1265';
const VICTIM = 'COMP-VICTIM-1265';

// The roles routes/v1/documentAuditRoutes.js:95 admits that are NOT platform
// roles. `admin` belongs here: #1007/#1008 confined it to its own company.
const SCOPED_ROLES = ['admin', 'founder', 'manager', 'service_provider'];

const makeRes = () => {
  const res = {};
  res.json = jest.fn().mockReturnValue(res);
  res.status = jest.fn().mockReturnValue(res);
  return res;
};

const logReq = (role, { metadata = {}, companyId = OWN, body = {} } = {}) => ({
  params: {},
  query: {},
  body: { documentId: 'DOC-A', actionType: 'viewed', metadata, ...body },
  headers: { 'user-agent': 'jest', 'x-forwarded-for': '203.0.113.7' },
  ip: '203.0.113.7',
  originalUrl: '/api/v1/audit/log',
  user: companyId
    ? { _id: 'u', userId: 'u', id: 'u', email: 'u@x.test', name: 'U', role, companyId }
    : { _id: 'u', userId: 'u', id: 'u', email: 'u@x.test', name: 'U', role }
});

/** The metadata actually written onto the audit row. */
const writtenMetadata = () => {
  const calls = DocumentAuditService.logAction.mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][0].metadata;
};

describe('#1265 logAuditEntry cannot be told which tenant to file into', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(SCOPED_ROLES)('ignores a %s\'s client-supplied metadata.companyId', async (role) => {
    const res = makeRes();
    await controller.logAuditEntry(logReq(role, { metadata: { companyId: VICTIM } }), res);

    // The bug: this was VICTIM, because `||` let the client value win.
    expect(writtenMetadata().companyId).toBe(OWN);
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('ignores every tenancy ALIAS, not just the companyId spelling', async () => {
    // The read side resolves any of COMPANY_ID_ALIASES, so authoring any one
    // of them would be enough to retenant the row. stripTenancyFields removes
    // the whole list rather than the one obvious key.
    await controller.logAuditEntry(
      logReq('manager', {
        metadata: {
          company_id: VICTIM,
          ownerCompany: VICTIM,
          ownerCompanyId: VICTIM,
          ParentCompanyID: VICTIM,
          parentCompanyId: VICTIM
        }
      }),
      makeRes()
    );

    const written = writtenMetadata();
    expect(written.companyId).toBe(OWN);
    expect(written.company_id).toBeUndefined();
    expect(written.ownerCompany).toBeUndefined();
    expect(written.ownerCompanyId).toBeUndefined();
    expect(written.ParentCompanyID).toBeUndefined();
    expect(written.parentCompanyId).toBeUndefined();
  });

  it('ignores a top-level body companyId too', async () => {
    await controller.logAuditEntry(
      logReq('founder', { body: { companyId: VICTIM } }),
      makeRes()
    );

    expect(writtenMetadata().companyId).toBe(OWN);
  });

  it('refuses a scopeless caller instead of writing a company-less row', async () => {
    const res = makeRes();
    await controller.logAuditEntry(
      logReq('manager', { metadata: { companyId: VICTIM }, companyId: null }),
      res
    );

    // #1033: a row with no resolvable tenancy is invisible to every scoped
    // read, so writing one silently discards the record it claims to create.
    expect(DocumentAuditService.logAction).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('preserves the caller\'s non-tenancy metadata', async () => {
    // The fix must strip tenancy only. Dropping unrelated metadata would be a
    // regression dressed as a security fix.
    await controller.logAuditEntry(
      logReq('manager', {
        metadata: { companyId: VICTIM, sessionId: 'sess-9', tags: ['quarterly'] }
      }),
      makeRes()
    );

    const written = writtenMetadata();
    expect(written.companyId).toBe(OWN);
    expect(written.sessionId).toBe('sess-9');
    expect(written.tags).toEqual(['quarterly']);
  });

  it('still derives the actor from the token, not the body', async () => {
    // Guards the half that was already correct, so a refactor of this handler
    // cannot quietly make `actor` client-authored while fixing companyId.
    await controller.logAuditEntry(
      logReq('manager', { body: { actor: { userId: 'spoofed', role: 'super_admin' } } }),
      makeRes()
    );

    const actor = DocumentAuditService.logAction.mock.calls[0][0].actor;
    expect(actor.userId).toBe('u');
    expect(actor.role).toBe('manager');
  });
});

describe('#1265 a platform operator keeps the cross-tenant filing path', () => {
  beforeEach(() => jest.clearAllMocks());

  // resolveTargetCompanyId reads a LITERAL top-level companyId, while this
  // endpoint's operator target is NESTED at body.metadata.companyId (#1136's
  // key-source blind spot). A mechanical substitution that only reads the
  // top-level key would have silently REMOVED this capability — the
  // taxDocumentController/SPV.js trap. Asserted so it cannot regress either way.
  it('honours a nested metadata.companyId for super_admin', async () => {
    await controller.logAuditEntry(
      logReq('super_admin', { metadata: { companyId: VICTIM } }),
      makeRes()
    );

    expect(writtenMetadata().companyId).toBe(VICTIM);
  });

  it('honours a non-lowercase stored super_admin role', async () => {
    // Roles arrive from a DB user record, not a validated enum (#1007/#1252).
    await controller.logAuditEntry(
      logReq('Super_Admin', { metadata: { companyId: VICTIM } }),
      makeRes()
    );

    expect(writtenMetadata().companyId).toBe(VICTIM);
  });

  it('falls back to the operator\'s own company when none is named', async () => {
    await controller.logAuditEntry(logReq('super_admin'), makeRes());

    expect(writtenMetadata().companyId).toBe(OWN);
  });
});

describe('#1265 documentAuditMiddleware.buildMetadata (LANDMINE, not a live route)', () => {
  // This module is required by nothing outside its own tests — verified by
  // grep across routes/, controllers/ and app.js. So this is dead code with a
  // real bug inside (#1151/#1157/#1212/#1215's class), fixed because that is
  // what makes it safe to mount later, NOT because it was exploitable today.
  // Labelling the distinction rather than letting the fix imply a live hole
  // was closed.
  const metaReq = (role, { body = {}, params = {}, companyId = OWN } = {}) => ({
    body,
    params,
    query: {},
    headers: {},
    user: companyId ? { userId: 'u', role, companyId } : { userId: 'u', role }
  });

  it('is in fact unmounted, which is why this is a landmine', () => {
    const fs = require('fs');
    const path = require('path');
    const root = path.join(__dirname, '../..');

    const referrers = [];
    const scan = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (['node_modules', '.git', 'tests', 'e2e'].includes(entry.name)) continue;
          scan(full);
        } else if (entry.name.endsWith('.js') && full !== path.join(root, 'middleware/documentAuditMiddleware.js')) {
          // Match an actual REQUIRE, not any mention of the name. A first
          // draft used a bare substring test and flagged
          // services/documentAuditService.js, whose #1259 comment names
          // `documentAuditMiddleware.buildMetadata` in prose — a false
          // positive that would have had me reporting this module as live.
          // Checked by hand before narrowing the match, per the standing rule
          // that a verification which reports "clean" must be sanity-checked
          // against a known case before it is trusted.
          if (/require\([`'"][^`'"]*documentAuditMiddleware[`'"]\)/.test(fs.readFileSync(full, 'utf8'))) {
            referrers.push(path.relative(root, full));
          }
        }
      }
    };
    scan(root);

    // If this ever fails, the module became live and its bugs became real —
    // which is the signal to re-read this whole file rather than relax it.
    expect(referrers).toEqual([]);
  });

  it.each(SCOPED_ROLES)('pins a %s to their JWT company', (role) => {
    const meta = auditMiddleware.buildMetadata(
      metaReq(role, { body: { companyId: VICTIM }, params: { companyId: VICTIM } })
    );

    // The bug: TWO client sources sat ahead of the token here.
    expect(meta.companyId).toBe(OWN);
  });

  it('ignores a params companyId as well as a body one', () => {
    const meta = auditMiddleware.buildMetadata(
      metaReq('founder', { params: { companyId: VICTIM } })
    );

    expect(meta.companyId).toBe(OWN);
  });

  it('lets a platform role name another company', () => {
    const meta = auditMiddleware.buildMetadata(
      metaReq('super_admin', { body: { companyId: VICTIM } })
    );

    expect(meta.companyId).toBe(VICTIM);
  });

  it('yields no tenancy for a scopeless caller rather than a client-named one', () => {
    const meta = auditMiddleware.buildMetadata(
      metaReq('founder', { body: { companyId: VICTIM }, companyId: null })
    );

    expect(meta.companyId).toBeFalsy();
  });
});

describe('#1265 the fix is not a comment (#1002)', () => {
  // #1002 is open about comments claiming a fix the adjacent code does not
  // implement — it has hidden real bugs in this very file. Assert the
  // mechanism is present in source, so deleting the call while leaving the
  // explanation behind cannot pass.
  const fs = require('fs');
  const path = require('path');

  it('logAuditEntry no longer ORs a client companyId into the row', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../controllers/documentAuditController.js'),
      'utf8'
    );
    expect(src).not.toMatch(/companyId:\s*metadata\?\.companyId\s*\|\|/);
    expect(src).toContain('stripTenancyFields');
  });

  it('buildMetadata no longer ORs client sources ahead of the token', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '../../middleware/documentAuditMiddleware.js'),
      'utf8'
    );
    expect(src).not.toMatch(/companyId:\s*req\.body\?\.companyId\s*\|\|/);
    expect(src).toContain('resolveTargetCompanyId');
  });
});
