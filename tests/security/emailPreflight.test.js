'use strict';

/**
 * Issue #1923 — the email preflight must distinguish the two causes that look
 * identical today, and must never leak the provider credential.
 *
 * WHAT #1900 ACTUALLY WAS, because it drives every assertion here
 *
 * The sender domain was unverified at Resend. Mail was ACCEPTED by the
 * transport and then dropped. The credential was present and valid, SMTP auth
 * succeeded, `sendMail` resolved — and nobody received anything. It took
 * multiple real registrations and someone checking a mailbox to diagnose.
 *
 * So the useless version of this suite asserts `verify()` was called. That
 * passes whether or not the result is ever interpreted, and it would have been
 * green throughout #1900. These tests instead assert:
 *
 *   - a FAILING transport is reported as failing, with a code
 *   - a PASSING transport plus a MISSING sender domain is still `ok: false`
 *     — the #1900 state exactly, and the one a naive check calls healthy
 *   - the two are distinguishable from each other in the output
 *   - a non-Resend transport does NOT report a missing DKIM record
 *   - the credential appears in no output, under any failure
 *
 * NO NETWORK. `nodemailer` and `dns` are both mocked. A preflight suite that
 * opens real sockets fails for reasons unrelated to the code (#1512's lesson),
 * and would make this file's result depend on whoever's DNS is answering.
 */

const dns = require('dns').promises;
const nodemailer = require('nodemailer');

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));
jest.mock('dns', () => ({ promises: { resolveTxt: jest.fn() } }));

const SECRET = 're_SUPERSECRET_KEY_do_not_leak_0123456789';

/** Fresh module per case: the module reads process.env at call time. */
function loadPreflight() {
  let mod;
  jest.isolateModules(() => {
    // eslint-disable-next-line global-require
    mod = require('../../services/emailPreflight');
  });
  return mod;
}

function setEnv({ from, host, pass, port } = {}) {
  process.env.EMAIL_FROM = from === undefined ? 'noreply@news.ainative.studio' : from;
  process.env.EMAIL_HOST = host === undefined ? 'smtp.resend.com' : host;
  if (pass === null) {
    delete process.env.EMAIL_PASS;
    delete process.env.RESEND_API_KEY;
  } else {
    process.env.EMAIL_PASS = pass === undefined ? SECRET : pass;
  }
  if (port) process.env.EMAIL_PORT = port;
}

/** Make the mocked transport verify resolve or reject. */
function transportVerify(result) {
  const verify = result instanceof Error
    ? jest.fn().mockRejectedValue(result)
    : jest.fn().mockResolvedValue(result);
  nodemailer.createTransport.mockReturnValue({ verify, close: jest.fn() });
  return verify;
}

/** Make the mocked DKIM lookup succeed or fail with a DNS code. */
function dkim(resultOrCode) {
  if (typeof resultOrCode === 'string') {
    const err = new Error(`queryTxt ENOTFOUND`);
    err.code = resultOrCode;
    dns.resolveTxt.mockRejectedValue(err);
    return;
  }
  dns.resolveTxt.mockResolvedValue(resultOrCode);
}

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.EMAIL_PREFLIGHT_AT_BOOT;
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_PASS;
  delete process.env.EMAIL_PORT;
});

afterAll(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe('#1923 the #1900 state is reported as unhealthy', () => {
  it('a working transport with an UNVERIFIED sender domain is NOT ok', async () => {
    // This is #1900 exactly: auth succeeds, mail is accepted, delivery silently
    // fails. A check that only verified the transport would call this healthy —
    // which is the entire reason this issue exists.
    setEnv({ from: 'noreply@opencapstack.com' });
    transportVerify(true);
    dkim('ENOTFOUND');

    const health = await loadPreflight().checkEmailHealth();

    expect(health.transport.ok).toBe(true);
    expect(health.senderDomain.ok).toBe(false);
    expect(health.senderDomain.status).toBe('missing');
    expect(health.ok).toBe(false);
  });

  it('names the missing record and the consequence, not just a boolean', async () => {
    setEnv({ from: 'noreply@opencapstack.com' });
    transportVerify(true);
    dkim('ENOTFOUND');

    const { senderDomain } = await loadPreflight().checkEmailHealth();

    // The operator has to be able to act on this without reading the source.
    expect(senderDomain.detail).toContain('resend._domainkey.opencapstack.com');
    expect(senderDomain.detail).toContain('accept');
    expect(senderDomain.detail).toContain('drop');
    expect(senderDomain.domain).toBe('opencapstack.com');
  });

  it('a verified sender domain with a working transport is ok', async () => {
    setEnv({ from: 'noreply@news.ainative.studio' });
    transportVerify(true);
    dkim([['v=DKIM1; k=rsa; p=MIGf...']]);

    const health = await loadPreflight().checkEmailHealth();

    expect(health.ok).toBe(true);
    expect(health.transport.status).toBe('verified');
    expect(health.senderDomain.status).toBe('verified');
  });
});

describe('#1923 the two causes are distinguishable', () => {
  it('a failing transport reports a code and does not blame the domain', async () => {
    setEnv();
    const err = new Error('Invalid login: 535 Authentication failed');
    err.code = 'EAUTH';
    transportVerify(err);
    dkim([['v=DKIM1']]);

    const health = await loadPreflight().checkEmailHealth();

    expect(health.transport.ok).toBe(false);
    expect(health.transport.status).toBe('failed');
    expect(health.transport.code).toBe('EAUTH');
    // The domain is fine here; saying otherwise would send the operator to the
    // wrong place, which is #1900's whole cost.
    expect(health.senderDomain.ok).toBe(true);
    expect(health.ok).toBe(false);
  });

  it('an absent credential is "not_configured", not "failed"', async () => {
    // Distinct from a wrong key: nothing was attempted. validateEnv already
    // warns about this case (#1488/#1492), so it must not be reported as a
    // transport failure that an operator would go debugging.
    setEnv({ pass: null });
    dkim([['v=DKIM1']]);

    const health = await loadPreflight().checkEmailHealth();

    expect(health.transport.status).toBe('not_configured');
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
  });

  it('distinguishes a lookup failure from an absent record', async () => {
    // ESERVFAIL means "we could not tell", which is not the same claim as
    // "the record is missing" and must not be reported as one.
    setEnv();
    transportVerify(true);
    dkim('ESERVFAIL');

    const { senderDomain } = await loadPreflight().checkEmailHealth();

    expect(senderDomain.status).toBe('lookup_failed');
    expect(senderDomain.status).not.toBe('missing');
  });
});

describe('#1923 the DKIM check does not cry wolf on a non-Resend transport', () => {
  it('reports not_applicable rather than missing when EMAIL_HOST is not Resend', async () => {
    // `resend._domainkey` is a Resend-specific selector and EMAIL_HOST is
    // overridable. Reporting `false` here would be wrong on every healthy
    // non-Resend sender, and a check that false-alarms gets ignored.
    setEnv({ host: 'smtp.sendgrid.net' });
    transportVerify(true);

    const health = await loadPreflight().checkEmailHealth();

    expect(health.senderDomain.status).toBe('not_applicable');
    expect(health.senderDomain.ok).toBe(true);
    expect(health.ok).toBe(true);
    // And it must not have performed the irrelevant lookup at all.
    expect(dns.resolveTxt).not.toHaveBeenCalled();
  });

  it('still applies the check on a Resend subdomain host', async () => {
    setEnv({ host: 'smtp.resend.com' });
    transportVerify(true);
    dkim('ENOTFOUND');

    const health = await loadPreflight().checkEmailHealth();
    expect(health.senderDomain.status).toBe('missing');
    expect(dns.resolveTxt).toHaveBeenCalled();
  });

  it('reports an unusable EMAIL_FROM as invalid rather than guessing a domain', async () => {
    setEnv({ from: 'not-an-address' });
    transportVerify(true);

    const health = await loadPreflight().checkEmailHealth();
    expect(health.senderDomain.status).toBe('invalid');
    expect(health.senderDomain.domain).toBeNull();
    expect(health.ok).toBe(false);
  });

  it('parses a "Name <addr@host>" EMAIL_FROM, which is a legitimate form', async () => {
    setEnv({ from: 'OpenCap <noreply@news.ainative.studio>' });
    transportVerify(true);
    dkim([['v=DKIM1']]);

    const health = await loadPreflight().checkEmailHealth();
    expect(health.senderDomain.domain).toBe('news.ainative.studio');
    expect(health.ok).toBe(true);
  });
});

describe('#1923 the credential never appears in any output', () => {
  // This is an operator HTTP surface, and a nodemailer auth error can embed the
  // exchange. Asserted rather than eyeballed — #947/#1062 are the family.
  const everyFailureMode = [
    ['auth rejected with the secret in the message', () => {
      const e = new Error(`Invalid login for user resend pass ${SECRET}`);
      e.code = 'EAUTH';
      return e;
    }],
    ['connection refused', () => { const e = new Error('connect ECONNREFUSED'); e.code = 'ECONNREFUSED'; return e; }],
    ['timeout', () => { const e = new Error('Greeting never received'); e.code = 'ETIMEDOUT'; return e; }],
  ];

  it.each(everyFailureMode)('%s — the key is absent from the serialised result', async (_name, makeErr) => {
    setEnv();
    transportVerify(makeErr());
    dkim('ENOTFOUND');

    const health = await loadPreflight().checkEmailHealth();
    const serialised = JSON.stringify(health);

    expect(serialised).not.toContain(SECRET);
    // Not just the whole key — no recognisable prefix of it either.
    expect(serialised).not.toContain('re_SUPERSECRET');
    // ...while still being diagnostic.
    expect(health.transport.code).toBeTruthy();
  });

  it('does not echo the raw error object, only a code and a sanitised detail', async () => {
    setEnv();
    const e = new Error(`535 auth failed: ${SECRET}`);
    e.code = 'EAUTH';
    transportVerify(e);
    dkim([['v=DKIM1']]);

    const { transport } = await loadPreflight().checkEmailHealth();

    expect(Object.keys(transport).sort()).toEqual(['code', 'detail', 'ok', 'status']);
    expect(transport.detail).not.toContain(SECRET);
  });
});

describe('#1923 the preflight can never take down its caller', () => {
  it('resolves rather than throwing when the transport factory itself throws', async () => {
    setEnv();
    nodemailer.createTransport.mockImplementation(() => { throw new Error('bad transport config'); });
    dkim([['v=DKIM1']]);

    const health = await loadPreflight().checkEmailHealth();
    expect(health.ok).toBe(false);
    expect(health.transport.ok).toBe(false);
  });

  it('bounds a hanging verify instead of inheriting nodemailer defaults', async () => {
    // nodemailer's own defaults are minutes; a boot check must not wait that
    // long. Measured against an unroutable host, an explicit timeout rejects
    // in ~2s — but only because it is explicit.
    setEnv();
    process.env.EMAIL_PREFLIGHT_TIMEOUT_MS = '50';
    nodemailer.createTransport.mockReturnValue({
      verify: jest.fn(() => new Promise(() => {})), // never settles
      close: jest.fn(),
    });
    dkim([['v=DKIM1']]);

    const started = Date.now();
    const health = await loadPreflight().checkEmailHealth();
    const elapsed = Date.now() - started;

    expect(health.transport.ok).toBe(false);
    expect(elapsed).toBeLessThan(2000);
    delete process.env.EMAIL_PREFLIGHT_TIMEOUT_MS;
  });

  it('passes an explicit timeout to the transport, not just to the race', async () => {
    // Belt and braces: the race bounds the promise, but the socket options are
    // what stop a connection lingering after the race has been lost.
    setEnv();
    transportVerify(true);
    dkim([['v=DKIM1']]);

    await loadPreflight().checkEmailHealth();

    const opts = nodemailer.createTransport.mock.calls[0][0];
    expect(opts.connectionTimeout).toBeGreaterThan(0);
    expect(opts.greetingTimeout).toBeGreaterThan(0);
    expect(opts.socketTimeout).toBeGreaterThan(0);
  });

  it('the boot announcement warns and resolves, never rejects', async () => {
    setEnv({ from: 'noreply@opencapstack.com' });
    transportVerify(true);
    dkim('ENOTFOUND');
    const logger = { log: jest.fn(), warn: jest.fn() };

    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production'; // the boot check is skipped under test
    try {
      await expect(loadPreflight().announceEmailHealthAtBoot({ logger })).resolves.toBeTruthy();
    } finally {
      process.env.NODE_ENV = prev;
    }

    expect(logger.warn).toHaveBeenCalled();
    const warned = logger.warn.mock.calls.flat().join(' ');
    expect(warned).toContain('sender domain');
    expect(warned).not.toContain(SECRET);
  });

  it('is skipped under NODE_ENV=test so no suite opens a real socket', async () => {
    setEnv();
    const logger = { log: jest.fn(), warn: jest.fn() };
    const result = await loadPreflight().announceEmailHealthAtBoot({ logger });
    expect(result).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
  });
});

describe('#1938 the sender/host defaults are defined in ONE module', () => {
  const fs = require('fs');
  const path = require('path');
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, '../..', rel), 'utf8');

  /**
   * THIS is the assertion that closes #1938, and it is deliberately STRUCTURAL
   * rather than a value comparison.
   *
   * The useless version checks that the two modules currently compute the same
   * sender. That passes whether or not there is one definition — it passed in
   * the state #1938 describes, where both modules held their own copy of the
   * literal and happened to agree. It would keep passing if someone
   * re-duplicated the literal with the same value.
   *
   * What matters is that the preflight CANNOT disagree, which means it must not
   * own a fallback at all. A preflight reporting on a different configuration
   * than the send path uses does not go stale — it reports healthy while mail
   * is broken, and is believed because it exists to be believed.
   */
  const FALLBACK_LITERALS = [
    "'noreply@opencapstack.com'",
    "'smtp.resend.com'",
    "'resend'",
    "'465'",
  ];

  it.each(FALLBACK_LITERALS)('%s appears in emailService and NOT in emailPreflight', (literal) => {
    const service = read('services/emailService.js');
    const preflight = read('services/emailPreflight.js');

    // Present in the one module that owns it...
    expect(service).toContain(literal);

    // ...and absent from the consumer. Comments are checked too, deliberately:
    // a commented-out copy is how the next person reintroduces one.
    expect(preflight).not.toContain(literal);
  });

  it('the preflight reads process.env for the shared keys only through emailService', () => {
    const preflight = read('services/emailPreflight.js');
    for (const key of ['EMAIL_FROM', 'EMAIL_HOST', 'EMAIL_PORT', 'EMAIL_USER', 'EMAIL_PASS', 'RESEND_API_KEY']) {
      expect(preflight).not.toContain(`process.env.${key}`);
    }
    // Its OWN tuning knobs are still local, which is correct — they are not
    // part of the send path's contract.
    expect(preflight).toContain('EMAIL_PREFLIGHT_TIMEOUT_MS');
  });

  it('emailService exports the resolvers the preflight depends on', () => {
    const svc = require('../../services/emailService');
    for (const fn of ['resolveFrom', 'resolveHost', 'resolvePort', 'resolveUser', 'resolvePass']) {
      expect(typeof svc[fn]).toBe('function');
    }
  });

  it('resolvers read env at CALL time, not at require time', () => {
    // Load-bearing: GET /health/email must report the CURRENT environment, and
    // a value frozen at import would report a stale one.
    const svc = require('../../services/emailService');
    process.env.EMAIL_FROM = 'first@example.com';
    expect(svc.resolveFrom()).toBe('first@example.com');
    process.env.EMAIL_FROM = 'second@example.com';
    expect(svc.resolveFrom()).toBe('second@example.com');
  });

  it('the preflight reports the sender emailService would actually send as', () => {
    // The behavioural counterpart to the structural checks above.
    const svc = require('../../services/emailService');
    process.env.EMAIL_FROM = 'delegation-check@news.ainative.studio';
    transportVerify(true);
    dkim([['v=DKIM1']]);
    return loadPreflight().checkEmailHealth().then((health) => {
      expect(health.from).toBe(svc.resolveFrom());
      expect(health.host).toBe(svc.resolveHost());
    });
  });
});

describe('#1923 the endpoint is operator-gated and mounted', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../app.js'), 'utf8');

  it('GET /health/email exists', () => {
    expect(appSrc).toMatch(/app\.get\(\s*\n?\s*'\/health\/email'/);
  });

  it('requires authentication and an admin role — unlike /health and /health/zerodb', () => {
    // The body names the sender address and transport host, which is
    // configuration rather than liveness.
    const block = appSrc.slice(appSrc.indexOf("'/health/email'"));
    const decl = block.slice(0, block.indexOf('async (req, res)'));
    expect(decl).toContain('authenticateToken');
    expect(decl).toContain("hasRole(['super_admin', 'admin'])");
  });

  it('answers 503 when unhealthy, matching /health/zerodb', () => {
    const block = appSrc.slice(appSrc.indexOf("'/health/email'"), appSrc.indexOf("'/health/email'") + 1800);
    expect(block).toContain('503');
  });

  it('the boot announcement is wired after listen(), not awaited before it', () => {
    // A boot check that can delay the port opening is the failure #1488's
    // remediation was explicitly chosen to avoid.
    const listenAt = appSrc.indexOf('app.listen(PORT');
    const preflightAt = appSrc.indexOf('announceEmailHealthAtBoot');
    expect(listenAt).toBeGreaterThan(-1);
    expect(preflightAt).toBeGreaterThan(listenAt);
    // And it must be fire-and-forget with a catch, like zerodbReady above it.
    const after = appSrc.slice(preflightAt, preflightAt + 400);
    expect(after).toContain('.catch(');
  });
});
