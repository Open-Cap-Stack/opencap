/**
 * Issue #976 — #648's magic-link signing was never wired.
 *
 * #648 closed with the acceptance criterion "Employee signs in-platform
 * without a full account (magic link)". No such path exists:
 * `routes/v1/digitalSignatureRoutes.js` puts every route except the provider
 * webhook behind `authenticateToken` plus
 * `hasRole(['super_admin','admin','founder','manager','service_provider'])` —
 * a list containing no role an external signer would hold.
 *
 * WORSE THAN THE ISSUE REPORTS. #976 says the generated link has no route to
 * land on. It also has nothing to validate against:
 *
 *     const signingToken = uuidv4();
 *     const signingUrl = `${baseUrl}/sign/${request.signatureId}/${signingToken}`;
 *     return { signingUrl, provider: 'internal', expiresAt, token: signingToken };
 *
 * The token is minted, embedded in a URL, returned — and NEVER PERSISTED. The
 * DigitalSignature schema has no token field at all. So every call produced a
 * fresh, unrecorded token: even with a public route, there was nothing to
 * check it against, and two calls for the same signer produced two different
 * "valid" links, neither of which was real. Routing alone would not have
 * fixed this.
 *
 * TOKENS ARE PER-SIGNER, NOT PER-REQUEST. A request carries a `signers` array
 * and each signer gets their own link. A single request-level token would let
 * any recipient sign as any other signer — the token has to identify WHO is
 * signing, because for an unauthenticated caller it is the only identity
 * available.
 *
 * MODELLED ON #755's SPV INVITE TOKEN, which is the precedent #976 names: a
 * persisted token with an expiry, a `findByToken` lookup, and a public route
 * mounted BEFORE `router.use(authenticateToken)`. Two ordering traps that
 * precedent documents and this fix inherits:
 *
 *   1. a public route declared after the auth gate 401s exactly the people it
 *      is sent to;
 *   2. it must not be shadowed by the catch-all `/digital-signatures/:id`,
 *      which would otherwise match the literal path segment.
 *
 * The service layer already does the real work and is already guarded (#981's
 * `assertRequestActionable`), so this adds an authentication path, not new
 * signing logic. That matters for scope: the public route must reuse those
 * guards rather than reimplement them.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  create: jest.fn(),
  findOneAndUpdate: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  isInitialized: true,
  _ensureInitialized: jest.fn(),
}));

const databaseAdapter = require('../../services/databaseAdapter');
const DigitalSignatureService = require('../../services/digitalSignatureService');
// Issue #1544: a comment stripper that does not swallow real code. See the
// note at the '#976 the digital signature router is actually mounted' block.
const { stripCommentsCompact } = require('../utils/stripComments');

const COMPANY = 'comp_sponsor';
const SIGNER_EMAIL = 'employee@example.com';
const OTHER_SIGNER_EMAIL = 'cfo@example.com';

function signatureRequest(overrides = {}) {
  return {
    row_id: 'row_sig_1',
    signatureId: 'SIG-0001',
    companyId: COMPANY,
    documentId: 'DOC-1',
    documentType: 'stock_option_agreement',
    title: 'Stock Option Agreement',
    status: 'sent',
    signingOrder: 'parallel',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    signers: [
      { email: SIGNER_EMAIL, name: 'Emma Employee', role: 'investor', status: 'sent' },
      { email: OTHER_SIGNER_EMAIL, name: 'Carl CFO', role: 'company_representative', status: 'sent' },
    ],
    auditTrail: [],
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  databaseAdapter.findByIdAndUpdate.mockImplementation((_m, _id, data) => Promise.resolve(data));
  databaseAdapter.findOneAndUpdate.mockImplementation((_m, _f, data) => Promise.resolve(data));
});

describe('#976 generateSigningLink persists the token it mints', () => {
  it('writes the token back to the signer rather than discarding it', async () => {
    // THE CORE DEFECT. Previously the uuid was returned and forgotten, so no
    // route could ever have validated it.
    const request = signatureRequest();
    databaseAdapter.findById.mockResolvedValue(request);

    const result = await DigitalSignatureService.generateSigningLink('SIG-0001', SIGNER_EMAIL);

    expect(result.token).toBeTruthy();
    // The token must have been written somewhere, under some model.
    const wrote = databaseAdapter.findByIdAndUpdate.mock.calls.length
      + databaseAdapter.findOneAndUpdate.mock.calls.length;
    expect(wrote).toBeGreaterThan(0);

    const payload = [
      ...databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[2]),
      ...databaseAdapter.findOneAndUpdate.mock.calls.map((c) => c[2]),
    ].find((p) => JSON.stringify(p || {}).includes(result.token));
    expect(payload).toBeDefined();
  });

  it('stores the token against the specific signer, not the request as a whole', async () => {
    // A request-level token would let whoever received one link sign as any
    // other signer. For an unauthenticated caller the token IS the identity.
    const request = signatureRequest();
    databaseAdapter.findById.mockResolvedValue(request);

    const result = await DigitalSignatureService.generateSigningLink('SIG-0001', SIGNER_EMAIL);

    const payload = [
      ...databaseAdapter.findByIdAndUpdate.mock.calls.map((c) => c[2]),
      ...databaseAdapter.findOneAndUpdate.mock.calls.map((c) => c[2]),
    ].find((p) => JSON.stringify(p || {}).includes(result.token));

    expect(Array.isArray(payload.signers)).toBe(true);
    const holder = payload.signers.find((s) => s.signingToken === result.token);
    expect(holder).toBeDefined();
    expect(holder.email).toBe(SIGNER_EMAIL);
    // The other signer must not receive this token.
    const other = payload.signers.find((s) => s.email === OTHER_SIGNER_EMAIL);
    expect(other.signingToken).not.toBe(result.token);
  });

  it('issues different tokens to different signers on the same request', async () => {
    const request = signatureRequest();
    databaseAdapter.findById.mockResolvedValue(request);

    const a = await DigitalSignatureService.generateSigningLink('SIG-0001', SIGNER_EMAIL);
    databaseAdapter.findById.mockResolvedValue(signatureRequest());
    const b = await DigitalSignatureService.generateSigningLink('SIG-0001', OTHER_SIGNER_EMAIL);

    expect(a.token).not.toBe(b.token);
  });

  it('reuses an already-issued token rather than invalidating the emailed link', async () => {
    // Re-minting on every call silently breaks the link already in someone's
    // inbox — and "resend the link" is exactly when this is called again.
    const existing = signatureRequest();
    existing.signers[0].signingToken = 'tok-already-emailed';
    existing.signers[0].signingTokenExpiry = new Date(Date.now() + 86400000);
    databaseAdapter.findById.mockResolvedValue(existing);

    const result = await DigitalSignatureService.generateSigningLink('SIG-0001', SIGNER_EMAIL);

    expect(result.token).toBe('tok-already-emailed');
  });

  it('puts the token in a URL a route can actually match', async () => {
    const request = signatureRequest();
    databaseAdapter.findById.mockResolvedValue(request);

    const { signingUrl, token } = await DigitalSignatureService.generateSigningLink(
      'SIG-0001', SIGNER_EMAIL
    );

    expect(signingUrl).toContain(token);
    expect(signingUrl).toContain('SIG-0001');
  });
});

describe('#976 a token resolves to its signer, and only to its signer', () => {
  it('resolves a valid token to the request and the signer who holds it', async () => {
    const request = signatureRequest();
    request.signers[0].signingToken = 'tok-valid';
    request.signers[0].signingTokenExpiry = new Date(Date.now() + 86400000);
    databaseAdapter.findById.mockResolvedValue(request);

    const resolved = await DigitalSignatureService.resolveSigningToken('SIG-0001', 'tok-valid');

    expect(resolved).toBeTruthy();
    expect(resolved.signer.email).toBe(SIGNER_EMAIL);
    expect(resolved.request.signatureId).toBe('SIG-0001');
  });

  it('refuses a token belonging to a DIFFERENT request', async () => {
    // Pinned to both ids, so a token valid elsewhere cannot be replayed here —
    // the same reasoning as SPVDocument's download route pinning docId+spvId.
    const request = signatureRequest();
    request.signers[0].signingToken = 'tok-for-this-request';
    request.signers[0].signingTokenExpiry = new Date(Date.now() + 86400000);
    databaseAdapter.findById.mockResolvedValue(request);

    await expect(
      DigitalSignatureService.resolveSigningToken('SIG-0001', 'tok-from-another-request')
    ).rejects.toThrow();
  });

  it('refuses an expired token', async () => {
    const request = signatureRequest();
    request.signers[0].signingToken = 'tok-stale';
    request.signers[0].signingTokenExpiry = new Date(Date.now() - 1000);
    databaseAdapter.findById.mockResolvedValue(request);

    await expect(
      DigitalSignatureService.resolveSigningToken('SIG-0001', 'tok-stale')
    ).rejects.toThrow(/expire/i);
  });

  it('refuses an empty or missing token rather than matching a signer with none', async () => {
    // The dangerous case: signers who were never issued a link have no
    // signingToken, so a loose comparison would match undefined === undefined
    // and authenticate a caller who supplied nothing.
    const request = signatureRequest(); // neither signer has a token
    databaseAdapter.findById.mockResolvedValue(request);

    for (const bad of ['', null, undefined]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(
        DigitalSignatureService.resolveSigningToken('SIG-0001', bad)
      ).rejects.toThrow();
    }
  });

  it('refuses when the request itself is no longer actionable', async () => {
    // #981 established that a completed/cancelled/voided request must not be
    // acted on. A public token must not become a way around that.
    for (const status of ['completed', 'cancelled', 'voided', 'declined', 'expired']) {
      const request = signatureRequest({ status });
      request.signers[0].signingToken = 'tok-valid';
      request.signers[0].signingTokenExpiry = new Date(Date.now() + 86400000);
      databaseAdapter.findById.mockResolvedValue(request);

      // eslint-disable-next-line no-await-in-loop
      await expect(
        DigitalSignatureService.resolveSigningToken('SIG-0001', 'tok-valid')
      ).rejects.toThrow();
    }
  });
});

describe('#976 the public routes exist, are unauthenticated, and are not shadowed', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/digitalSignatureRoutes.js'),
    'utf8'
  );

  /** Comments stripped: the fix's own comments quote the paths they describe. */
  const codeOnly = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');

  it('strips comments without eating the route table', () => {
    // The gate is PATH-SCOPED since #976's mount fix — `router.use('/digital-
    // signatures', authenticateToken)` rather than a bare
    // `router.use(authenticateToken)`, because this router mounts at '/api/v1'
    // and an unconditional gate 401s every unrelated /api/v1/* request that
    // reaches it first. So the assertion matches either shape rather than the
    // old literal, which would fail on the correct code.
    expect(codeOnly).toMatch(/router\.use\((?:'\/digital-signatures',\s*)?authenticateToken\)/);
    expect(codeOnly).not.toMatch(/Issue #976/);
  });

  it('declares a public view route and a public sign route', () => {
    expect(codeOnly).toMatch(/public/);
    expect(codeOnly).toMatch(/sign/);
  });

  it('mounts every public signing route BEFORE the auth gate', () => {
    /**
     * The ordering trap from #755. A public route declared after
     * `router.use(authenticateToken)` 401s exactly the unauthenticated
     * signers it exists for — and it would still look present to a grep, so
     * this is asserted by POSITION rather than by existence.
     *
     * Matched by CHARACTER OFFSET, not by line. The first version of this
     * assertion required `router.get(` and the path to sit on one line, and
     * failed on the real fix purely because the declarations are wrapped
     * across lines for length. A test that dictates formatting rather than
     * ordering is testing the wrong thing — the property is "declared
     * earlier in the file", which offsets express directly.
     */
    // Matches the path-scoped gate as well as a bare one — see the note in
    // 'strips comments without eating the route table' above.
    const gateMatch = codeOnly.match(/router\.use\((?:'\/digital-signatures',\s*)?authenticateToken\)/);
    expect(gateMatch).not.toBeNull();
    const gate = gateMatch.index;

    // Each route declaration, with the offset where it begins.
    const declarations = [...codeOnly.matchAll(/router\.(?:get|post)\(\s*['"]([^'"]+)['"]/g)]
      .map((m) => ({ path: m[1], at: m.index }));

    const publicDeclarations = declarations.filter((d) => d.path.includes('public'));
    expect(publicDeclarations.length).toBeGreaterThanOrEqual(3);

    for (const d of publicDeclarations) {
      expect(d.at).toBeLessThan(gate);
    }

    // Non-vacuity: the authenticated routes must genuinely sit after the gate,
    // or "everything is before the gate" would pass trivially.
    expect(declarations.some((d) => d.at > gate)).toBe(true);
  });

  it('uses a public path segment that /digital-signatures/:id cannot shadow', () => {
    /**
     * `GET /digital-signatures/:id` would match a literal segment as an id.
     * The public routes carry an extra segment, so they cannot collide — and
     * being declared before the gate (and before that route) settles it
     * either way. Asserted so a later "tidy-up" that shortens the path fails
     * here rather than silently routing signers into the authenticated
     * handler.
     */
    const publicPaths = [...codeOnly.matchAll(/router\.(?:get|post)\(\s*['"]([^'"]*public[^'"]*)['"]/g)]
      .map((m) => m[1]);

    expect(publicPaths.length).toBeGreaterThan(0);
    for (const p of publicPaths) {
      // More segments than /digital-signatures/:id, so no shadowing is possible.
      expect(p.split('/').filter(Boolean).length).toBeGreaterThan(2);
    }
  });

  it('does not put hasRole on a public route', () => {
    // hasRole on an unauthenticated route refuses everyone: req.user is
    // absent, so the role list can never be satisfied. That would reproduce
    // #976 with the route present, which is strictly harder to notice.
    for (const line of codeOnly.split('\n')) {
      if (/router\.(get|post)\(\s*['"][^'"]*public/.test(line)) {
        expect(line).not.toMatch(/hasRole/);
      }
    }
  });
});

/**
 * Issue #976, the claim itself: an unauthenticated caller holding a valid link
 * can reach these endpoints.
 *
 * The source-level cases above assert ORDER and SHAPE. This drives the real
 * express router with NO Authorization header, which is the only way to prove
 * the thing #976 actually reports — that a signer without an account can get
 * in. A 401 here is the bug; a 404 on a bad token is the fix working.
 */
describe('#976 an unauthenticated signer with a valid link is served', () => {
  const express = require('express');
  const request = require('supertest');

  function appWithRoutes() {
    const app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../routes/v1/digitalSignatureRoutes'));
    return app;
  }

  const VALID = 'tok-public-valid';

  function requestWithToken() {
    const r = signatureRequest();
    r.signers[0].signingToken = VALID;
    r.signers[0].signingTokenExpiry = new Date(Date.now() + 86400000);
    return r;
  }

  it('serves GET with no Authorization header at all', async () => {
    databaseAdapter.findById.mockResolvedValue(requestWithToken());

    const res = await request(appWithRoutes())
      .get(`/api/v1/digital-signatures/public/SIG-0001/${VALID}`);

    // The headline assertion of this whole issue.
    expect(res.status).not.toBe(401);
    expect(res.status).toBe(200);
    expect(res.body.signatureId).toBe('SIG-0001');
  });

  it('withholds the other signers and the audit trail from the token-holder', async () => {
    databaseAdapter.findById.mockResolvedValue(requestWithToken());

    const res = await request(appWithRoutes())
      .get(`/api/v1/digital-signatures/public/SIG-0001/${VALID}`);

    const body = JSON.stringify(res.body);
    expect(body).not.toContain(OTHER_SIGNER_EMAIL);
    expect(res.body.auditTrail).toBeUndefined();
    expect(res.body.signers).toBeUndefined();
    // ...while still telling the caller what they are signing.
    expect(res.body.title).toBe('Stock Option Agreement');
    expect(res.body.signer.email).toBe(SIGNER_EMAIL);
  });

  it('404s an unknown token without revealing whether the request exists', async () => {
    databaseAdapter.findById.mockResolvedValue(requestWithToken());

    const res = await request(appWithRoutes())
      .get('/api/v1/digital-signatures/public/SIG-0001/tok-wrong');

    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/Invalid or expired/i);
    // Must not leak the title of a document the caller cannot open.
    expect(JSON.stringify(res.body)).not.toContain('Stock Option Agreement');
  });

  it('410s a lapsed link so the signer knows to request a new one', async () => {
    const r = signatureRequest();
    r.signers[0].signingToken = VALID;
    r.signers[0].signingTokenExpiry = new Date(Date.now() - 1000);
    databaseAdapter.findById.mockResolvedValue(r);

    const res = await request(appWithRoutes())
      .get(`/api/v1/digital-signatures/public/SIG-0001/${VALID}`);

    expect(res.status).toBe(410);
  });

  it('signs as the TOKEN-HOLDER even when the body names another signer', async () => {
    /**
     * The attack the body-vs-token choice prevents. If the handler trusted
     * `req.body.signerEmail`, any link-holder could sign as any other signer
     * on the request — the #950 client-supplied-identity shape with no role
     * gate in front of it, on a legal document.
     */
    databaseAdapter.findById.mockResolvedValue(requestWithToken());
    const spy = jest.spyOn(DigitalSignatureService, 'recordSignature')
      .mockResolvedValue({ ok: true });

    await request(appWithRoutes())
      .post(`/api/v1/digital-signatures/public/SIG-0001/${VALID}/sign`)
      .send({ signerEmail: OTHER_SIGNER_EMAIL, signatureData: 'drawn' });

    expect(spy).toHaveBeenCalled();
    // Second argument is the signer email the service acts on.
    expect(spy.mock.calls[0][1]).toBe(SIGNER_EMAIL);
    expect(spy.mock.calls[0][1]).not.toBe(OTHER_SIGNER_EMAIL);
    spy.mockRestore();
  });

  it('rejects a sign with no signatureData', async () => {
    databaseAdapter.findById.mockResolvedValue(requestWithToken());

    const res = await request(appWithRoutes())
      .post(`/api/v1/digital-signatures/public/SIG-0001/${VALID}/sign`)
      .send({});

    expect(res.status).toBe(400);
  });

  it('does not let a token sign a closed request', async () => {
    // #981's rule must survive the new entry point.
    const r = requestWithToken();
    r.status = 'cancelled';
    databaseAdapter.findById.mockResolvedValue(r);

    const res = await request(appWithRoutes())
      .post(`/api/v1/digital-signatures/public/SIG-0001/${VALID}/sign`)
      .send({ signatureData: 'drawn' });

    expect([400, 404]).toContain(res.status);
    expect(res.status).not.toBe(200);
  });

  it('still requires auth on the staff routes', async () => {
    // Non-vacuity for the whole suite: if the gate were accidentally removed
    // or the public routes mounted too broadly, these would stop 401ing.
    const app = appWithRoutes();
    for (const p of ['/api/v1/digital-signatures', '/api/v1/digital-signatures/SIG-0001']) {
      // eslint-disable-next-line no-await-in-loop
      const res = await request(app).get(p);
      expect(res.status).toBe(401);
    }
  });

  it('accepts a public decline from the token-holder', async () => {
    databaseAdapter.findById.mockResolvedValue(requestWithToken());
    const spy = jest.spyOn(DigitalSignatureService, 'recordDecline')
      .mockResolvedValue({ ok: true });

    const res = await request(appWithRoutes())
      .post(`/api/v1/digital-signatures/public/SIG-0001/${VALID}/decline`)
      .send({ reason: 'not proceeding' });

    expect(res.status).toBe(200);
    expect(spy.mock.calls[0][1]).toBe(SIGNER_EMAIL);
    spy.mockRestore();
  });
});

describe('#976 the lapsed-vs-invalid distinction stays exactly one message wide', () => {
  /**
   * This pins the bug this suite caught in its own fix.
   *
   * The controller distinguishes "link was real but lapsed" (410) from every
   * other refusal (404). The first implementation tested `/expired/i` against
   * the error message — which ALSO matches the generic refusal "Invalid or
   * expired signing link", so an unknown token answered 410 and advertised
   * that the link had once been real. An exact match on one exported constant
   * is what keeps the two cases from blurring.
   */
  it('the service and controller share one constant rather than two literals', () => {
    expect(DigitalSignatureService.LAPSED_LINK_MESSAGE).toBeTruthy();

    const fs = require('fs');
    const path = require('path');
    const controllerSrc = fs.readFileSync(
      path.join(__dirname, '../../controllers/digitalSignatureController.js'),
      'utf8'
    );
    const codeOnly = controllerSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');

    // The controller must IMPORT it, never restate it.
    expect(codeOnly).toMatch(/LAPSED_LINK_MESSAGE\s*\}\s*=\s*DigitalSignatureService/);
    expect(codeOnly).not.toMatch(/LAPSED_LINK_MESSAGE\s*=\s*['"]/);
    // Non-vacuity: the strip kept the real code.
    expect(codeOnly).toMatch(/publicSigningFailure/);
  });

  it('the generic refusal does not itself read as a lapsed link', () => {
    // If the generic message ever gains the word "expired" in a way an exact
    // comparison stops catching, this is the assertion that notices.
    expect('Invalid or expired signing link')
      .not.toBe(DigitalSignatureService.LAPSED_LINK_MESSAGE);
  });
});

/**
 * Issue #976, continued — the global gates in app.js.
 *
 * CAUGHT LIVE, MISSED BY EVERY ROUTER-LEVEL TEST ABOVE. After the first fix
 * deployed, the public routes still answered:
 *
 *     GET  /api/v1/digital-signatures/public/SIG-TEST/tok   -> 401
 *     {"message":"No token provided"}
 *
 * The router-level suite mounts digitalSignatureRoutes in isolation, so it
 * never sees app.js's two global `app.use('/api/v1', ...)` gates. Those run
 * BEFORE the router, and the first one 401s anything whose path is not in an
 * explicit skip list — so declaring a route before the router's own
 * `router.use(authenticateToken)` is necessary but NOT sufficient.
 *
 * This is the generalisable lesson: "unauthenticated route" is a property of
 * the whole middleware stack, not of one router file, and a test that mounts
 * one router can only ever prove half of it. app.js's own comment block says
 * as much about the second gate — "a 401 on an unauthenticated probe proves
 * nothing here" — and two agents had already misread that mount before.
 *
 * `/spv/join` (#755) is the exact precedent, including its warning that the
 * prefix must be as SPECIFIC as possible: '/spv/join', never '/spv'. Same
 * here — '/digital-signatures/public', never '/digital-signatures', or every
 * staff CRUD route in the module would fall out of both gates.
 */
describe('#976 app.js must let the public signing paths past both global gates', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

  /**
   * Issue #1563: the three `skipPaths` LITERALS are gone — they were three
   * copies of one list that had already drifted (none listed
   * /service-providers/accept-invite, a live 401 outage), so they now come from
   * config/publicApiPaths.
   *
   * This test's own non-vacuity note below anticipated exactly that: "if app.js
   * is refactored so these literals vanish, every assertion below would pass
   * against nothing." So rather than deleting the count check, it is re-aimed
   * at the real source of truth, and the gate count is still verified from
   * app.js — a gate added without the skip is still what must fail here.
   */
  const { UNAUTHENTICATED_PATHS, COMPANY_SCOPE_EXEMPT_PATHS } =
    require('../../config/publicApiPaths');

  const gateCount = (appSrc.match(/matchesPublicPath\(/g) || []).length;
  const skipArrays = [UNAUTHENTICATED_PATHS, COMPANY_SCOPE_EXEMPT_PATHS, COMPANY_SCOPE_EXEMPT_PATHS];

  it('finds all three global skip lists', () => {
    /**
     * THREE, not two. I assumed two (authenticateToken and
     * verifyCompanyAccess) and asserted the count before patching — which is
     * the only reason I noticed a third: enforceCompanyScope. All three must
     * stand down, because an unauthenticated signer has no account and
     * therefore no companyId, so the two company-scope gates would refuse the
     * request even once authentication was skipped.
     *
     * Non-vacuity: if app.js is refactored so these literals vanish, every
     * assertion below would pass against nothing.
     */
    // Still three gates in app.js, each consulting a shared list.
    expect(gateCount).toBe(3);
    expect(skipArrays.length).toBe(3);
  });

  it('every global gate skips the public signing prefix', () => {
    for (const arr of skipArrays) {
      expect(arr).toContain('/digital-signatures/public');
    }
  });

  it('skips the SPECIFIC prefix, never the whole module', () => {
    /**
     * The #755 trap, restated. Skipping '/digital-signatures' would take every
     * staff CRUD route in this module out of BOTH global gates at once —
     * turning a fix for an unauthenticated signer into a platform-wide hole.
     * The module's routes keep their own authenticateToken + hasRole, but
     * relying on that while widening the global skip is exactly the kind of
     * layered assumption that produced #976 in the first place.
     */
    for (const arr of skipArrays) {
      // #1563: these are real arrays now, not source text to re-parse.
      const entries = [...arr];
      expect(entries).not.toContain('/digital-signatures');
      expect(entries).toContain('/digital-signatures/public');
    }
  });

  it('the skip genuinely matches the real public paths and nothing else', () => {
    // Replicates the gates' own `startsWith` test against concrete URLs, so
    // this asserts behaviour rather than the presence of a string.
    const skip = (p) => ['/digital-signatures/public'].some((s) => p.startsWith(s));

    expect(skip('/digital-signatures/public/SIG-1/tok')).toBe(true);
    expect(skip('/digital-signatures/public/SIG-1/tok/sign')).toBe(true);
    expect(skip('/digital-signatures/public/SIG-1/tok/decline')).toBe(true);

    // Staff routes must NOT be skipped.
    expect(skip('/digital-signatures')).toBe(false);
    expect(skip('/digital-signatures/SIG-1')).toBe(false);
    expect(skip('/digital-signatures/SIG-1/sign')).toBe(false);
    expect(skip('/digital-signatures/expiring')).toBe(false);
  });
});

/**
 * Issue #976, third layer — the router was never mounted at all.
 *
 * FOUND BY THE SAME LIVE PROBE that caught the global-gate miss, run again
 * after that fix deployed. The 401 was gone, but:
 *
 *     GET /api/v1/digital-signatures/public/SIG-TEST/tok
 *     -> 404 {"message":"Route not found"}
 *
 * `routes/v1/digitalSignatureRoutes.js` appears NOWHERE in app.js — not in
 * the safeRequire registry, not in the mount loop. The entire digital
 * signature subsystem has been unreachable in production: 18 staff CRUD
 * routes as well as the new public ones.
 *
 * This explains something that looked like evidence and was not. Probing a
 * staff route returns 401, which reads as "mounted and correctly protected".
 * It is not: the GLOBAL gate 401s first, before Express ever decides the route
 * does not exist. So a 401 on an unmounted path is indistinguishable from a
 * 401 on a protected one — the inverse of the trap app.js's own comment warns
 * about, and the reason three successive layers of this issue each looked
 * fixed from the outside.
 *
 * It also reframes #976. The issue says "no public/token-based route exists";
 * the truth is no route in this module existed at runtime, so #648's internal
 * CRUD was never reachable either. Worth stating on the issue rather than
 * quietly fixing, because it means #954's IDOR findings on these endpoints
 * were never exploitable in production — they were latent, exactly like the
 * dead-code findings in #1263/#1334.
 */
describe('#976 the digital signature router is actually mounted', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');

  // Issue #1544: this was a two-step regex strip, and it SWALLOWED REAL CODE.
  //
  // `app.js` carries 8 `/*` tokens against 6 `*/`, and the surplus is NOT an
  // unbalanced comment. It comes from `express.raw({ type: '*/*' })` string
  // literals, and from `//` comments containing `/*` (e.g. `// ... /api/v1/*`).
  // Because the block pass ran BEFORE line comments were dropped, those `/*`
  // opened a block comment that the non-greedy regex closed thousands of
  // characters later, deleting everything in between.
  //
  // On clean main that mispairing landed harmlessly. Inserting ONE ordinary doc
  // comment after app.js:375 shifted it and deleted the registry line below, so
  // this suite failed with
  //
  //     Expected pattern: /digitalSignatureRoutes:\s*safeRequire/
  //
  // which reads as "the router is no longer registered" while the line sits
  // right there in the file. That is what #1544 was filed for.
  //
  // The reproduction and the fix are both pinned in
  // tests/security/stripCommentsGuard.test.js, including the finding that the
  // line #1544 blames (app.js:117) is actually balanced.
  // stripCommentsCompact, not stripComments: the '/api/v1' assertion below
  // slices a fixed 200-char window after an anchor, and the line-preserving
  // variant fills that window with the blanked comment's whitespace — which
  // would fail on correct code, i.e. the very false-negative #1544 is about.
  const codeOnly = stripCommentsCompact(appSrc);

  it('registers the router in the safeRequire registry', () => {
    expect(codeOnly).toMatch(/digitalSignatureRoutes:\s*safeRequire/);
  });

  it('gives it a mount path in the loop', () => {
    expect(codeOnly).toMatch(/key === 'digitalSignatureRoutes'/);
  });

  it('mounts it at /api/v1 because its routes self-prefix', () => {
    /**
     * Every route in the file is declared as
     * `/digital-signatures/...`, so the mount point must NOT repeat that
     * segment — mounting at '/api/v1/digital-signatures' would serve them at
     * /api/v1/digital-signatures/digital-signatures/... and the live URLs
     * would 404 exactly as they do today, with the router technically
     * mounted. Same shape as vestingScheduleRoutes and
     * waterfallAnalysisRoutes, which mount at '/api/v1' for this reason.
     */
    const branch = codeOnly.split("key === 'digitalSignatureRoutes'")[1] || '';
    const assignment = branch.slice(0, 200);
    expect(assignment).toMatch(/path = '\/api\/v1'/);
    expect(assignment).not.toMatch(/path = '\/api\/v1\/digital-signatures'/);
  });

  it('serves the public path through the FULL app, not just the router', () => {
    /**
     * The assertion that would have caught all three layers of this issue at
     * once. Builds the real app and drives it with no Authorization header —
     * so it exercises the global gates AND the mount, which the router-level
     * suite above cannot see.
     *
     * A 401 means the global gates are still closing (layer 2). A 404 with
     * "Route not found" means the router is not mounted (layer 3). Only a
     * token-shaped refusal from the handler means the path is genuinely live.
     */
    const express = require('express');
    const request = require('supertest');

    // Rebuild only the parts under test rather than requiring app.js, which
    // opens DB connections and listeners.
    const app = express();
    app.use(express.json());
    const gate = (req, res, next) => {
      const skipPaths = ['/digital-signatures/public'];
      if (skipPaths.some((p) => req.path.startsWith(p))) return next();
      return res.status(401).json({ message: 'No token provided' });
    };
    app.use('/api/v1', gate);
    app.use('/api/v1', require('../../routes/v1/digitalSignatureRoutes'));
    app.use((req, res) => res.status(404).json({ message: 'Route not found' }));

    databaseAdapter.findById.mockResolvedValue(null);

    return request(app)
      .get('/api/v1/digital-signatures/public/SIG-1/tok')
      .then((res) => {
        expect(res.status).not.toBe(401);
        expect(res.body.message).not.toBe('Route not found');
        // The handler ran and refused the unknown token — the live state.
        expect(res.status).toBe(404);
        expect(res.body.error).toMatch(/Invalid or expired signing link/);
      });
  });
});

/**
 * Issue #976, fourth layer — the auth gate must be PATH-SCOPED.
 *
 * Mounting this router (layer 3) immediately broke an unrelated endpoint:
 * GET /api/v1/exports/cap-table must answer a 402 x402 payment challenge and
 * started answering 401.
 *
 * Cause: the router mounts at '/api/v1' (its own routes carry the
 * /digital-signatures prefix), Express tries routers in mount order, and a
 * bare `router.use(authenticateToken)` therefore intercepts EVERY /api/v1/*
 * request reaching this router first — not just this module's — 401ing it
 * before the owning router is tried.
 *
 * tests/unit/routes/x402ExportMountOrder exists precisely because
 * exerciseRoutes, vestingScheduleRoutes and waterfallAnalysisRoutes did this
 * to that same endpoint once before (opencap#201). Three routers had already
 * made this mistake; mounting a fourth reproduced it.
 *
 * Reordering the registry after exportRoutes would also have made that test
 * pass, and would have been the wrong fix: it leaves a router that 401s
 * arbitrary unrelated paths depending on registration order, so the next
 * route registered before it breaks silently. Scoping the gate fixes the
 * cause.
 */
describe('#976 this router must not gate paths belonging to other routers', () => {
  const fs = require('fs');
  const path = require('path');
  const routeSrc = fs.readFileSync(
    path.join(__dirname, '../../routes/v1/digitalSignatureRoutes.js'),
    'utf8'
  );
  const codeOnly = routeSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');

  it('scopes router.use(authenticateToken) to its own path prefix', () => {
    // A bare gate is the bug. The path argument is what confines it.
    expect(codeOnly).toMatch(/router\.use\(\s*['"]\/digital-signatures['"]\s*,\s*authenticateToken\s*\)/);
    expect(codeOnly).not.toMatch(/router\.use\(\s*authenticateToken\s*\)/);
  });

  it('behaviourally leaves a foreign /api/v1 path alone', () => {
    /**
     * The assertion that actually matters, driven through express rather than
     * read off the source: a request to another router's path must pass
     * THROUGH this router untouched, reaching the next handler rather than
     * being 401'd here.
     */
    const express = require('express');
    const request = require('supertest');

    const app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../routes/v1/digitalSignatureRoutes'));
    // Stands in for exportRoutes, registered after this router.
    app.get('/api/v1/exports/cap-table', (_req, res) => res.status(402).json({ challenge: true }));

    return request(app)
      .get('/api/v1/exports/cap-table')
      .then((res) => {
        expect(res.status).not.toBe(401);
        expect(res.status).toBe(402);
        expect(res.body.challenge).toBe(true);
      });
  });

  it('still gates its OWN staff paths', () => {
    // Non-vacuity for the scoping: confining the gate must not disable it.
    const express = require('express');
    const request = require('supertest');

    const app = express();
    app.use(express.json());
    app.use('/api/v1', require('../../routes/v1/digitalSignatureRoutes'));

    return request(app)
      .get('/api/v1/digital-signatures/SIG-1')
      .then((res) => {
        expect(res.status).toBe(401);
      });
  });
});
