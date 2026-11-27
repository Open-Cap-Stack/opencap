'use strict';

/**
 * Issue #1923 — answer "is email actually working?" without registering a
 * throwaway account and watching an inbox.
 *
 * THE FAILURE THIS EXISTS FOR
 *
 * #1900: the sender domain was unverified at Resend, so mail was ACCEPTED by
 * the transport and then dropped. Every in-process signal said success. The
 * credential was present, the SMTP auth succeeded, `sendMail` resolved — and
 * no user received anything. It stayed a mystery across multiple registrations
 * until somebody checked a real mailbox.
 *
 * Nothing in the codebase could have caught it:
 *   - `config/validateEnv.js` warns only when the key is MISSING (#1488/#1492),
 *     which was never the failure mode here — the key was set and valid.
 *   - #1917 now surfaces nodemailer's `accepted`/`rejected`, which catches a
 *     REFUSED recipient but not an accepted-then-dropped message.
 *   - there was no `transporter.verify()` anywhere in the repo (0 hits).
 *
 * So the two checks here are deliberately the two that #1900 would have
 * tripped, and they are reported SEPARATELY because they fail identically
 * today and mean opposite things:
 *
 *   transport   can we authenticate to the SMTP host at all?
 *   senderDomain is the From: domain actually authorised to send?
 *
 * WHY THE DKIM CHECK IS GATED ON THE TRANSPORT BEING RESEND
 *
 * `resend._domainkey.<domain>` is a Resend-specific selector, and `EMAIL_HOST`
 * is overridable (it only DEFAULTS to smtp.resend.com). On a non-Resend
 * transport that lookup reports "missing" for a perfectly healthy sender — a
 * check that cries wolf on a correct configuration is worse than no check,
 * because it trains the operator to ignore the output. So when the transport is
 * not Resend the result is `'not_applicable'` with the reason, never `false`.
 *
 * WHY EVERYTHING IS TIMED OUT AND NOTHING THROWS
 *
 * `verify()` opens a real socket and a DNS lookup can hang. #1488's
 * remediation established the principle for this codebase: refusing to boot a
 * running revenue system over a messaging-hardening gap is a worse trade than
 * the gap. Measured against an unroutable host, `verify()` honours an explicit
 * `connectionTimeout`/`greetingTimeout`/`socketTimeout` and rejected in 2009ms
 * — so a bounded check is safe, but only because the bound is explicit.
 * nodemailer's own defaults are minutes.
 *
 * NO CREDENTIAL EVER LEAVES THIS MODULE
 *
 * nodemailer error objects can embed the auth exchange, so the transport result
 * reports `error.code` and a short sanitised message, never the raw error and
 * never `EMAIL_PASS`/`RESEND_API_KEY`. Asserted in the test, not eyeballed —
 * this is an operator surface and #947/#1062 are the family about exactly that.
 */

const dns = require('dns').promises;
const nodemailer = require('nodemailer');

/** Bounded so neither check can wedge boot or a request. */
const SMTP_TIMEOUT_MS = Number(process.env.EMAIL_PREFLIGHT_TIMEOUT_MS || 5000);
const DNS_TIMEOUT_MS = Number(process.env.EMAIL_PREFLIGHT_DNS_TIMEOUT_MS || 3000);

/** The DKIM selector Resend publishes under. */
const RESEND_DKIM_SELECTOR = 'resend._domainkey';

/**
 * Issue #1938 — DELEGATED, not duplicated.
 *
 * These were local copies of `emailService`'s defaults, with nothing asserting
 * the two agreed. A preflight that reports on a DIFFERENT configuration than
 * the send path uses does not merely go stale: it reports HEALTHY while mail is
 * broken, and is believed precisely because it exists to be believed. That is
 * strictly worse than #1900's original silence, which was only invisible.
 *
 * The scenario this closes, concretely: someone changes `emailService`'s
 * fallback — a plausible step toward #1900's "proper fix" of verifying the real
 * domain — `EMAIL_FROM` is unset, and the preflight then checks DKIM for a
 * domain nothing sends from, reporting OK for a sender that is not in use.
 *
 * Resolved per invocation rather than captured at require time, because
 * `GET /health/email` must reflect the CURRENT environment and the tests set
 * env per case.
 */
const emailServiceConfig = require('./emailService');

function emailFrom() {
  return emailServiceConfig.resolveFrom();
}

function emailHost() {
  return emailServiceConfig.resolveHost();
}

function hasProviderCredential() {
  return Boolean(emailServiceConfig.resolvePass());
}

/** The domain part of an address, or null if it is not shaped like one. */
function domainOf(address) {
  if (typeof address !== 'string') return null;
  // Tolerate a `Name <addr@host>` form, which EMAIL_FROM may legitimately use.
  const angled = address.match(/<([^>]+)>/);
  const bare = (angled ? angled[1] : address).trim();
  const at = bare.lastIndexOf('@');
  if (at <= 0 || at === bare.length - 1) return null;
  const domain = bare.slice(at + 1).toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) ? domain : null;
}

function isResendTransport() {
  return /(^|\.)resend\.com$/i.test(emailHost());
}

/** Reject after `ms` rather than inheriting a library's multi-minute default. */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'EPREFLIGHTTIMEOUT';
      reject(err);
    }, ms);
    // Never hold the event loop open on this timer — it must not delay exit.
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Can we authenticate to the SMTP host?
 *
 * Catches a wrong/revoked key, an unreachable host, a blocked port — the
 * failures that are invisible until a send is attempted. Does NOT catch
 * accepted-then-dropped; that is what the sender-domain check is for.
 */
async function checkTransport() {
  if (!hasProviderCredential()) {
    return {
      ok: false,
      status: 'not_configured',
      detail: 'Neither RESEND_API_KEY nor EMAIL_PASS is set; sends are skipped entirely.',
    };
  }

  const transporter = nodemailer.createTransport({
    // Issue #1938: every value through emailService's resolvers, so this
    // verifies the transport the send path actually opens rather than one that
    // merely looks the same today.
    host: emailHost(),
    port: emailServiceConfig.resolvePort(),
    secure: emailServiceConfig.resolvePort() === 465,
    auth: {
      user: emailServiceConfig.resolveUser(),
      pass: emailServiceConfig.resolvePass(),
    },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });

  try {
    await withTimeout(transporter.verify(), SMTP_TIMEOUT_MS, 'SMTP verify');
    return { ok: true, status: 'verified', detail: `Authenticated to ${emailHost()}.` };
  } catch (err) {
    // Sanitised deliberately: a nodemailer auth error can carry the exchange,
    // and this value reaches an HTTP response body.
    return {
      ok: false,
      status: 'failed',
      code: err && err.code ? String(err.code) : 'UNKNOWN',
      detail: `Could not authenticate to ${emailHost()}.`,
    };
  } finally {
    try {
      if (typeof transporter.close === 'function') transporter.close();
    } catch (e) {
      /* closing a never-opened pool is not a failure worth reporting */
    }
  }
}

/**
 * Is the From: domain authorised to send?
 *
 * #1900's actual root cause. A missing DKIM record is the difference between
 * "accepted and delivered" and "accepted and silently dropped", and nothing in
 * the send path can observe it.
 */
async function checkSenderDomain() {
  const from = emailFrom();
  const domain = domainOf(from);

  if (!domain) {
    return {
      ok: false,
      status: 'invalid',
      domain: null,
      detail: `EMAIL_FROM (${from}) does not contain a usable domain.`,
    };
  }

  if (!isResendTransport()) {
    // Not a failure. See the header: reporting `false` here would be wrong on
    // every non-Resend transport.
    return {
      ok: true,
      status: 'not_applicable',
      domain,
      detail: `EMAIL_HOST is ${emailHost()}, not Resend — the `
        + `${RESEND_DKIM_SELECTOR} selector does not apply, so sender `
        + 'authorisation is not checked here.',
    };
  }

  const record = `${RESEND_DKIM_SELECTOR}.${domain}`;
  try {
    const txt = await withTimeout(dns.resolveTxt(record), DNS_TIMEOUT_MS, 'DKIM lookup');
    const found = Array.isArray(txt) && txt.length > 0;
    return found
      ? { ok: true, status: 'verified', domain, detail: `${record} is published.` }
      : {
        ok: false,
        status: 'missing',
        domain,
        detail: `${record} resolved but is empty — mail from ${domain} may be accepted and then dropped.`,
      };
  } catch (err) {
    const code = err && err.code ? String(err.code) : 'UNKNOWN';
    // ENOTFOUND/ENODATA are the diagnostic answers, not errors to hide: they
    // mean the record is absent, which is #1900 exactly.
    const absent = code === 'ENOTFOUND' || code === 'ENODATA';
    return {
      ok: false,
      status: absent ? 'missing' : 'lookup_failed',
      domain,
      code,
      detail: absent
        ? `No ${record} TXT record. Resend will accept mail from ${domain} and `
          + 'then drop it — delivery failures will be invisible to this app (#1900).'
        : `Could not resolve ${record} (${code}).`,
    };
  }
}

/**
 * Both checks. Never throws — a preflight that can take down the caller is
 * worse than the misconfiguration it reports.
 */
async function checkEmailHealth() {
  const [transport, senderDomain] = await Promise.all([
    checkTransport().catch((err) => ({
      ok: false, status: 'failed', code: 'PREFLIGHT_ERROR', detail: String(err && err.message),
    })),
    checkSenderDomain().catch((err) => ({
      ok: false, status: 'lookup_failed', domain: null, detail: String(err && err.message),
    })),
  ]);

  return {
    ok: Boolean(transport.ok && senderDomain.ok),
    from: emailFrom(),
    host: emailHost(),
    transport,
    senderDomain,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Boot-time announcement. Logs loudly and returns; never throws, never awaited
 * in a way that can delay `listen()`.
 *
 * Skipped outside production and under test, where an outbound SMTP connection
 * on every boot is noise — and where #1512's lesson applies: a suite that opens
 * real sockets is a suite that fails for reasons unrelated to the code.
 */
async function announceEmailHealthAtBoot({ logger = console } = {}) {
  if (process.env.NODE_ENV === 'test') return null;
  if (process.env.EMAIL_PREFLIGHT_AT_BOOT === 'false') return null;

  let health;
  try {
    health = await checkEmailHealth();
  } catch (err) {
    logger.warn(`[#1923] Email preflight could not run: ${err && err.message}`);
    return null;
  }

  if (health.ok) {
    logger.log(`[#1923] Email preflight OK — ${health.from} via ${health.host}.`);
    return health;
  }

  // One line per failing check, each naming what to do about it. A single
  // combined warning makes the two causes indistinguishable, which is the
  // thing #1900 suffered from.
  if (!health.transport.ok) {
    logger.warn(
      `[#1923] WARNING: email transport ${health.transport.status} `
      + `(${health.transport.code || 'no code'}) — ${health.transport.detail} `
      + 'Transactional email (verification, invites, 409A) will not be delivered.'
    );
  }
  if (!health.senderDomain.ok) {
    logger.warn(
      `[#1923] WARNING: sender domain ${health.senderDomain.status} — `
      + `${health.senderDomain.detail}`
    );
  }
  return health;
}

module.exports = {
  checkEmailHealth,
  checkTransport,
  checkSenderDomain,
  announceEmailHealthAtBoot,
  // Exported for the tests, which assert on the parsing rather than re-deriving it.
  _internals: { domainOf, isResendTransport, withTimeout, RESEND_DKIM_SELECTOR },
};
