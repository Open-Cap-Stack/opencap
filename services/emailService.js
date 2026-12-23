'use strict';

/**
 * Email Service
 *
 * Single authoritative transactional email service for OpenCap Stack.
 * All email flows — auth, invite, 409A — route through here via Resend SMTP.
 *
 * Transport: Resend SMTP (smtp.resend.com:465)
 * Env vars:  EMAIL_PASS or RESEND_API_KEY (required to actually send)
 *            EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_FROM (optional overrides)
 *            FRONTEND_URL (base URL for action links)
 */

const nodemailer = require('nodemailer');

/**
 * Issue #1938 — the ONE definition of what this service sends as, and through.
 *
 * `services/emailPreflight.js` (#1923) reports on the sender and transport at
 * boot and on `GET /health/email`. It previously duplicated both defaults, and
 * nothing asserted the two copies agreed. A preflight that reports on a
 * DIFFERENT configuration than the send path uses does not go stale — it
 * reports healthy while mail is broken, and it is believed precisely because
 * it was built to be. That is worse than #1900's original silence, which was
 * merely invisible.
 *
 * Same resolution #1917 reached one layer along: `valuation409AEmailService.js`
 * held a byte-for-byte copy of the old `send()`, so the silent-delivery bug had
 * to be found twice. It now delegates rather than carrying a second copy. And
 * `utils/numericField.js`'s docblock records the general lesson — three
 * independent rediscoveries of one fact, the #984/#1148 drift this codebase
 * keeps paying for.
 *
 * FUNCTIONS, NOT CONSTANTS, and that is load-bearing. `GET /health/email` must
 * report the CURRENT environment, and the preflight tests set env per case, so
 * a value frozen at require time would be wrong in both. `send()` calls
 * `resolveFrom()` at send time for the same reason — it is used in exactly one
 * place (`:149`), so there is no snapshot semantics to preserve.
 */
function resolveFrom() {
  return process.env.EMAIL_FROM || 'noreply@opencapstack.com';
}

function resolveHost() {
  return process.env.EMAIL_HOST || 'smtp.resend.com';
}

function resolvePort() {
  return parseInt(process.env.EMAIL_PORT || '465', 10);
}

function resolveUser() {
  return process.env.EMAIL_USER || 'resend';
}

/** The provider credential, or undefined when none is configured. */
function resolvePass() {
  return process.env.EMAIL_PASS || process.env.RESEND_API_KEY;
}

const APP_URL = process.env.FRONTEND_URL || 'https://opencapstack.com';

/**
 * Escape HTML special characters before interpolating untrusted input into an
 * email template. Required for any value an unauthenticated caller controls —
 * see sendCompanyClaimInvite, whose company_name/agent_id come straight from
 * POST /api/v1/agents/provision-company with no prior auth, unlike the other
 * templates in this file where the equivalent fields come from an
 * already-authenticated admin inviting their own employee.
 */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ─── Transport ────────────────────────────────────────────────────────────────

function getTransporter() {
  return nodemailer.createTransport({
    // Issue #1938: through the shared resolvers, so emailPreflight reports on
    // the same transport this actually opens.
    host: resolveHost(),
    port: resolvePort(),
    secure: resolvePort() === 465,
    auth: {
      user: resolveUser(),
      pass: resolvePass(),
    },
  });
}

// ─── Branded HTML layout ──────────────────────────────────────────────────────

function layout(body, title) {
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>${title}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background:#f9fafb; margin:0; padding:20px; color:#111827; }
  .card { max-width:560px; margin:0 auto; background:#fff; border-radius:8px; overflow:hidden; box-shadow:0 1px 4px rgba(0,0,0,0.08); }
  .header { background:#1e40af; padding:24px 32px; }
  .header h1 { color:#fff; margin:0; font-size:20px; font-weight:700; }
  .header p  { color:#bfdbfe; margin:4px 0 0; font-size:13px; }
  .body   { padding:28px 32px; }
  .body p  { font-size:14px; line-height:1.6; margin:0 0 14px; }
  .highlight { background:#eff6ff; border-left:4px solid #1e40af; padding:12px 16px; border-radius:4px; margin:16px 0; font-size:14px; }
  .highlight .big { font-size:22px; font-weight:700; color:#1e40af; }
  .btn { display:inline-block; background:#1e40af; color:#fff !important; text-decoration:none; padding:11px 22px; border-radius:6px; font-size:14px; font-weight:600; margin:16px 0; }
  .footer { padding:16px 32px; border-top:1px solid #f3f4f6; font-size:11px; color:#9ca3af; }
</style>
</head>
<body>
<div class="card">
  <div class="header"><h1>OpenCap Stack</h1><p>Equity Management Platform</p></div>
  <div class="body">${body}</div>
  <div class="footer">OpenCap Stack · This is an automated message. Please do not reply.</div>
</div>
</body>
</html>`;
}

// ─── Test/disposable recipient gate (#2138) ───────────────────────────────────

/**
 * Issue #2138: QA probes were hard-bouncing on the SHARED Resend account.
 *
 * The suppression list picked up ~8 OpenCapStack-originated hard bounces in one
 * QA session (`ocs1825probe@opencapstack.com`, `ocs-probe-*@ainative.studio`,
 * …). Hard-bounce rate is a sending-reputation signal against the shared
 * `ainative.studio` domain, which is also what core's password resets and
 * verification mail depend on, so our invented mailboxes degrade someone else's
 * deliverability.
 *
 * ───────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS DELIBERATELY NARROW, and must stay narrow.
 *
 * core#11165 is the same gate built the other way round. A pattern that matched
 * "test" loosely swallowed NINE real gmail users' password resets, and it did
 * so SILENTLY, so the drop was invisible until the users complained. A missed
 * bounce costs reputation points; a dropped password reset costs a user their
 * account. The asymmetry sets the design rules:
 *
 *   1. Match on STRUCTURE, never on a substring of the whole address. A
 *      disposable domain matches the domain (or a subdomain of it) exactly, so
 *      `mailinator-partners.com` and `notmailinator.com` are untouched.
 *   2. Harness localparts are recognised only on OUR OWN domains, and only in
 *      the shapes our harnesses actually generate (`*probe*`, `ocs-probe-*`).
 *      A `probe` inside someone's surname on a third-party domain is theirs.
 *   3. PLUS-ADDRESSED ANYTHING PASSES, unconditionally. `*+toby@…`,
 *      `*+developer@…` and `name+tag@gmail.com` are deliverable mailboxes and
 *      this project's own documented QA convention. This rule is checked
 *      FIRST, before any block list, and it is the rule that keeps #11165 from
 *      happening here.
 *   4. Fail OPEN on anything unparseable. A gate that blocks what it cannot
 *      understand is #11165 with extra steps; `send()` and the transport
 *      already surface a genuinely invalid address loudly (#1900).
 *   5. Production only. A developer or CI harness sending to its own throwaway
 *      mailbox is not the problem, and gating it would only teach people to
 *      route around the gate.
 *
 * Widening this is how the outage happens. If a new probe shape bounces, change
 * the probe — the issue's own QA-convention note says to use the plus-addressed
 * real inboxes, which deliver — or add an exact entry to
 * EMAIL_BLOCKED_RECIPIENT_PATTERNS. Do not loosen the patterns below.
 *
 * Pinned by tests/security/emailTestRecipientGate.test.js, whose negative
 * controls (real inboxes, plus-addresses, and substring traps like
 * `protests@gmail.com` / `kate.probert@acme.com`) go red if anyone does.
 */

/** Domains that exist to hand out throwaway inboxes; mail there is never real. */
const DISPOSABLE_DOMAINS = [
  'mailinator.com',
  'temp-mail.org',
  'tempmail.com',
  'guerrillamail.com',
  'sharklasers.com',
  'yopmail.com',
  '10minutemail.com',
  'trashmail.com',
  'dispostable.com',
  'getnada.com',
  'mailtothis.com',
  'throwawaymail.com',
  'maildrop.cc',
  'fakeinbox.com',
  'mintemail.com',
];

/** Domains we own, and so can recognise our own harness mailboxes on. */
const OWN_DOMAINS = ['opencapstack.com', 'ainative.studio'];

/**
 * Localpart shapes our QA harnesses generate for mailboxes that DO NOT EXIST.
 * Only applied on OWN_DOMAINS — on a domain we do not control, a localpart
 * containing "probe" belongs to a person.
 */
const HARNESS_LOCALPARTS = [
  /probe/, // ocs1825probe, ocs-probe-1126, qa-probe-7, probe
  /^smoke[-_.]?test/,
  /^harness[-_.]?/,
];

/** Split once, defensively; returns null for anything that is not an address. */
function splitAddress(raw) {
  if (typeof raw !== 'string') return null;
  const addr = raw.trim().toLowerCase();
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return null;
  const localpart = addr.slice(0, at);
  const domain = addr.slice(at + 1);
  if (!domain.includes('.')) return null;
  return { addr, localpart, domain };
}

/** True when `domain` is `suffix` or a subdomain of it — never a substring. */
function domainMatches(domain, suffix) {
  return domain === suffix || domain.endsWith(`.${suffix}`);
}

/**
 * Operator-configured extras, read at send time so a redeploy is not needed to
 * change them. Each comma-separated entry is either a bare domain or an exact
 * address — never a substring and never a regex, so a config typo cannot widen
 * into real mailboxes.
 */
function extraBlockedEntries() {
  return (process.env.EMAIL_BLOCKED_RECIPIENT_PATTERNS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0 && s.includes('.'));
}

/**
 * Why a recipient is refused, as a sentence for the log line, or `null` when it
 * is allowed. Separate from the boolean so the refusal log can say WHICH rule
 * fired — #11165's real cost was a drop with no trace.
 */
function blockedRecipientReason(raw) {
  const parsed = splitAddress(raw);
  if (!parsed) return null; // rule 4: fail open on anything unparseable
  const { addr, localpart, domain } = parsed;

  // Rule 3, checked FIRST: a plus-addressed inbox is a real inbox.
  if (localpart.includes('+')) return null;

  if (DISPOSABLE_DOMAINS.some((d) => domainMatches(domain, d))) {
    return `${domain} is a known disposable-inbox domain`;
  }

  if (OWN_DOMAINS.some((d) => domainMatches(domain, d))
      && HARNESS_LOCALPARTS.some((re) => re.test(localpart))) {
    return `"${localpart}" is a test-harness mailbox shape on our own domain ${domain}`;
  }

  for (const entry of extraBlockedEntries()) {
    if (entry === addr) return `${addr} is blocked by EMAIL_BLOCKED_RECIPIENT_PATTERNS`;
    if (!entry.includes('@') && domainMatches(domain, entry)) {
      return `${domain} is blocked by EMAIL_BLOCKED_RECIPIENT_PATTERNS`;
    }
  }

  return null;
}

/** Boolean form of blockedRecipientReason, for callers that only need the gate. */
function isBlockedTestRecipient(raw) {
  return blockedRecipientReason(raw) !== null;
}

// ─── Core send (graceful skip when no key) ────────────────────────────────────

/**
 * Summarises a nodemailer rejection into one log/error line.
 *
 * `rejectedErrors` carries the per-recipient SMTP reply when the transport
 * provides one (Resend does); plain SMTP transports may only populate
 * `rejected`. Handle both so the message is useful either way.
 */
function describeRejection(info) {
  const detail = (info.rejectedErrors || [])
    .map((e) => {
      const who = e?.recipient || 'recipient';
      const reply = e?.response || e?.message || `code ${e?.responseCode}`;
      return `${who}: ${reply}`;
    })
    .join('; ');
  return detail || `rejected: ${(info.rejected || []).join(', ')}`;
}

/**
 * Issue #1900: this swallowed total delivery failure and reported success.
 *
 * `transporter.sendMail` does NOT reject when the SMTP server accepts the
 * envelope but refuses the recipients — that is a RESOLVED promise carrying
 * `{ accepted: [], rejected: [addr], rejectedErrors: [...] }`. nodemailer only
 * rejects when the whole transaction fails (connection refused, EAUTH on a bad
 * key, and so on). This function awaited `sendMail` and then discarded the
 * result entirely, so an all-recipients-rejected send logged `[Email] Sent …`
 * and resolved — indistinguishable from a delivered message.
 *
 * What that cost, end to end: registerUser gates account activation on this
 * send and already has the right fallback — `catch` → activate the account so
 * the signup is never stranded (#514, #851), and report
 * `verificationStatus: 'send_failed'` so the open gate is attributable (#1488).
 * That fallback is correct and it could simply never fire, because nothing ever
 * threw. Registration answered `verificationEmailSent: true,
 * verificationStatus: 'sent'` while delivering nothing, leaving the account
 * `pending` forever: login returns 401 EMAIL_NOT_VERIFIED, and the only way to
 * clear that is the email that never arrives. Reproduced against production on
 * 2026-11-26 — 7 accounts across two receivable domains, every response
 * `"sent"`, zero mail delivered.
 *
 * Note #1488's own post-mortem already described this exact SMTP reply —
 * Resend refusing an address with `550 Invalid 'to' field` — and concluded the
 * fallback "worked correctly" and only the response wording needed fixing. It
 * did not: a 550 arrives inside a RESOLVED sendMail, so the fallback was not
 * running at all. The diagnosis was right about the SMTP reply and wrong about
 * who saw it.
 *
 * Treat zero accepted recipients as a failure and throw, which is the signal
 * every caller in this file was already written to expect. A PARTIAL rejection
 * (some accepted, some not) is logged but not thrown: the message did go out,
 * and callers like sendAccountantQueueNotification fan out per address, so
 * failing the whole call would misreport the recipients that succeeded.
 *
 * Why the existing unit suite never caught this: its nodemailer mock resolves
 * `{ messageId: 'mock-id' }`, a shape with no `accepted`/`rejected` at all. The
 * `accepted.length` check below is written to tolerate that absence (an
 * undefined `accepted` is not a rejection), so those tests still pass, and the
 * new suite asserts the real shapes nodemailer actually returns.
 */
async function send(to, subject, html) {
  if (!resolvePass()) {
    console.warn(`[Email] No RESEND_API_KEY set — skipping: ${subject} to ${to}`);
    return;
  }
  // #2138: refuse clearly-test-shaped recipients in production before they can
  // hard-bounce on the shared Resend account. LOUDLY, and as a throw — per
  // #1900/#1917 a non-send must never return success-shaped, and per core#11165
  // a silent skip is how nine real password resets went missing unnoticed. The
  // `testRecipientRefused` flag keeps a gate refusal distinguishable from a
  // transport rejection below, so logs can tell a block from a bounce.
  if (process.env.NODE_ENV === 'production') {
    const blockedReason = blockedRecipientReason(to);
    if (blockedReason) {
      const message =
        `Refused to send "${subject}" to ${to} — ${blockedReason}. ` +
        'Test probes must use a plus-addressed real inbox (e.g. ' +
        'developer+probe@ainative.studio), which delivers, instead of an ' +
        'invented mailbox on a real domain, which hard-bounces and costs the ' +
        'shared sending domain reputation.';
      console.error(`[Email] BLOCKED test-shaped recipient: ${message}`);
      const err = new Error(message);
      err.testRecipientRefused = true;
      throw err;
    }
  }

  const transporter = getTransporter();
  const info = await transporter.sendMail({ from: resolveFrom(), to, subject, html });

  const rejected = (info && info.rejected) || [];
  if (rejected.length > 0) {
    // `accepted` is absent on transports (and mocks) that do not report it;
    // only an explicitly EMPTY accepted list proves nothing was delivered.
    const accepted = (info && info.accepted) || [];
    if (accepted.length === 0) {
      /**
       * Issue #1488 item (2): carry the PERMANENCE on the error, so callers can
       * decide policy without parsing this message.
       *
       * A 5xx SMTP reply is permanent — the recipient does not exist or the
       * address is invalid, and it will never become deliverable. A 4xx is
       * transient (greylisting, over quota, try again later), and so is a
       * rejection carrying no code at all.
       *
       * That distinction is the whole of item (2). `controllers/authController`
       * refuses a signup on a permanent rejection — there is no mailbox to
       * strand, so #514/#851's "do not create an unreachable account" reasoning
       * INVERTS — while a transient failure still takes the activate-anyway
       * fallback, because the address may well work on the next attempt.
       *
       * A FLAG rather than a parsed string: `err.message.includes('550')` would
       * match a 550 appearing anywhere, including inside an address or a
       * provider's prose, and would silently stop working if this message is
       * ever reworded. The code is read from `rejectedErrors`, where nodemailer
       * actually puts it (#1900 established that shape).
       *
       * UNKNOWN DEFAULTS TO TRANSIENT, deliberately. Treating an unrecognised
       * rejection as permanent would refuse signups on any failure shape this
       * code has not seen, which is a far wider behaviour change than #1488
       * asks for and the opposite of #514's conclusion. Only an explicit 5xx
       * refuses.
       */
      const err = new Error(
        `Email delivery refused for "${subject}" to ${to} — ${describeRejection(info)}`
      );
      const codes = (info.rejectedErrors || [])
        .map((e) => Number(e && e.responseCode))
        .filter((c) => Number.isFinite(c));
      // EVERY reported code must be permanent before the send is called
      // permanent: a mixed set means at least one recipient might succeed later.
      err.permanentRejection = codes.length > 0 && codes.every((c) => c >= 500 && c < 600);
      if (codes.length > 0) [err.responseCode] = codes;
      throw err;
    }
    console.error(
      `[Email] Partially delivered "${subject}": accepted ${accepted.join(', ')}; ${describeRejection(info)}`
    );
  }

  console.log(`[Email] Sent "${subject}" to ${to}`);
}

// ─── 1. Password reset ────────────────────────────────────────────────────────

async function sendPasswordReset({ to, resetUrl }) {
  const html = layout(`
    <p>Hi there,</p>
    <p>You requested a password reset for your OpenCap Stack account.</p>
    <div class="highlight">
      <div>Click the button below to set a new password. This link expires in 24 hours.</div>
    </div>
    <a class="btn" href="${resetUrl}">Reset Password →</a>
    <p>If you didn't request this, you can safely ignore this email — your password won't change.</p>
  `, 'OpenCap Stack — Password Reset');
  await send(to, 'OpenCap Stack — Password Reset', html);
}

// ─── 1a. AINative account-link confirmation (#2369) ───────────────────────────

async function sendAinativeLinkConfirmation({ to, confirmUrl }) {
  const html = layout(`
    <p>Hi there,</p>
    <p>Someone signed in with AINative using this email address and asked to link it to your existing OpenCap Stack account.</p>
    <div class="highlight">
      <div>If this was you, click below to confirm the link. This link expires in 10 minutes.</div>
    </div>
    <a class="btn" href="${confirmUrl}">Confirm Account Link →</a>
    <p>If you didn't request this, you can safely ignore this email — nothing will be linked without your confirmation.</p>
  `, 'OpenCap Stack — Confirm AINative Account Link');
  await send(to, 'OpenCap Stack — Confirm AINative Account Link', html);
}

// ─── 2. Email verification ────────────────────────────────────────────────────

async function sendEmailVerification({ to, firstName, verificationUrl }) {
  const name = firstName || 'there';
  const html = layout(`
    <p>Hi ${name},</p>
    <p>Thanks for registering with OpenCap Stack. Please verify your email address to activate your account.</p>
    <div class="highlight">
      <div>Click the button below to verify your email. This link expires in 24 hours.</div>
    </div>
    <a class="btn" href="${verificationUrl}">Verify Email Address →</a>
    <p>If you didn't create an account, you can safely ignore this email.</p>
  `, 'Verify your OpenCap Stack email');
  await send(to, 'Verify your OpenCap Stack email address', html);
}

// ─── 3. Welcome email (role-aware) ────────────────────────────────────────────

async function sendWelcome({ to, firstName, role }) {
  const name = firstName || 'there';

  let roleSection;
  if (role === 'employee') {
    roleSection = `
      <p>As an employee, you can view your equity grants, vesting schedule, and the current fair market value of your shares — all in one place.</p>
      <a class="btn" href="${APP_URL}/dashboard">View Your Equity Dashboard →</a>
    `;
  } else if (role === 'service_provider') {
    roleSection = `
      <p>As a service provider, you have scoped access to the cap table data and documents relevant to your engagement. You can review your permissions from your dashboard.</p>
      <a class="btn" href="${APP_URL}/dashboard">Open Your Dashboard →</a>
    `;
  } else {
    roleSection = `
      <p>You now have access to OpenCap Stack's full suite of equity management tools — cap table management, 409A valuations, document storage, and more.</p>
      <a class="btn" href="${APP_URL}/dashboard">Go to Dashboard →</a>
    `;
  }

  const html = layout(`
    <p>Hi ${name},</p>
    <p>Welcome to <strong>OpenCap Stack</strong> — your account has been created and you're ready to go.</p>
    ${roleSection}
    <p>If you have any questions, reply to this email or reach out to your company administrator.</p>
  `, 'Welcome to OpenCap Stack');

  await send(to, 'Welcome to OpenCap Stack', html);
}

// ─── 4. Employee invite ───────────────────────────────────────────────────────

async function sendEmployeeInvite({ to, firstName, companyName, inviteToken }) {
  const acceptUrl = `${APP_URL}/accept-invite?token=${inviteToken}`;
  const company = companyName || 'your company';

  const html = layout(`
    <p>Hi ${firstName},</p>
    <p>You've been invited to join <strong>${company}</strong> on OpenCap Stack to view your equity grants, vesting schedule, and share value.</p>
    <div class="highlight">
      <div>Click the button below to set your password and activate your account.</div>
      <div style="margin-top:8px;font-size:12px;color:#6b7280;">This link expires in 72 hours.</div>
    </div>
    <a class="btn" href="${acceptUrl}">Accept Invite &amp; Set Password →</a>
    <p>Once you're set up, you'll be able to see your equity grants, vesting timeline, and what your shares are worth at the current valuation.</p>
    <p>If you weren't expecting this invite, you can safely ignore this email.</p>
  `, "You've been invited to OpenCap Stack");

  await send(to, `You've been invited to join ${company} on OpenCap Stack`, html);
}

// ─── Board member added ──────────────────────────────────────────────────────

// A notification, not an account invite: there is no link to accept and nothing
// here grants access.
async function sendBoardMemberAdded({ to, firstName, companyName, boardRole }) {
  const company = companyName || 'a company';
  const role = boardRole || 'Director';
  const html = layout(`
    <p>Hi ${escapeHtml(firstName || 'there')},</p>
    <p>You've been added to the board of <strong>${escapeHtml(company)}</strong> on OpenCap Stack as <strong>${escapeHtml(role)}</strong>.</p>
    <p>There is nothing you need to do. If you weren't expecting this, please contact the company directly.</p>
  `, "You've been added to a board");

  await send(to, `You've been added to the board of ${company}`, html);
}

// ─── 5. Service provider invite ───────────────────────────────────────────────

async function sendServiceProviderInvite({ to, firstName, companyName, engagementType, inviteToken }) {
  const acceptUrl = `${APP_URL}/accept-service-invite?token=${inviteToken}`;
  const company = companyName || 'a company';
  const engagementLabel = engagementType
    ? engagementType.charAt(0).toUpperCase() + engagementType.slice(1)
    : 'Service Provider';

  const html = layout(`
    <p>Hi ${firstName},</p>
    <p>You've been invited to access <strong>${company}</strong>'s cap table data on OpenCap Stack as a <strong>${engagementLabel}</strong> service provider.</p>
    <div class="highlight">
      <div>Click the button below to set your password and activate your account.</div>
      <div style="margin-top:8px;font-size:12px;color:#6b7280;">This link expires in 72 hours.</div>
    </div>
    <a class="btn" href="${acceptUrl}">Accept Invite &amp; Set Password →</a>
    <p>Your access is scoped to the documents and data relevant to your engagement. You can review those permissions after logging in.</p>
    <p>If you weren't expecting this invite, you can safely ignore this email.</p>
  `, `You've been invited to access ${company} on OpenCap Stack`);

  await send(to, `You've been invited to access ${company}'s cap table data`, html);
}

// ─── 6. 409A report released ──────────────────────────────────────────────────

async function sendReportReleased({ to, companyId, valuationId, fmv, signedBy }) {
  const url = `${APP_URL}/valuations/${valuationId}`;
  const html = layout(`
    <p>Hi there,</p>
    <p>Great news — your 409A Valuation Report has been reviewed, signed off by a licensed accountant, and is now available in your dashboard.</p>
    <div class="highlight">
      <div>Company: <strong>${companyId}</strong></div>
      <div class="big">$${Number(fmv || 0).toFixed(4)}</div>
      <div style="font-size:12px;color:#374151;">Fair Market Value per Common Share</div>
      ${signedBy ? `<div style="margin-top:6px;font-size:12px;color:#059669;">✓ Reviewed &amp; signed by ${signedBy}</div>` : ''}
    </div>
    <p>You can view the full report and download a PDF from your dashboard:</p>
    <a class="btn" href="${url}">View Your 409A Report →</a>
    <p>This valuation is valid for 12 months from the effective date, or until a material event (new financing round, acquisition, etc.).</p>
  `, '409A Valuation Report Ready');
  await send(to, 'Your 409A Valuation Report is ready', html);
}

// ─── 7. Accountant queue notification ────────────────────────────────────────

async function sendAccountantQueueNotification({ accountantEmails, companyId, valuationId, fmv }) {
  if (!accountantEmails?.length) return;
  const url = `${APP_URL}/accountant`;
  const html = layout(`
    <p>A new AI-generated 409A valuation is ready for your review.</p>
    <div class="highlight">
      <div>Company: <strong>${companyId}</strong></div>
      <div class="big">$${Number(fmv || 0).toFixed(4)}</div>
      <div style="font-size:12px;color:#374151;">AI-computed Fair Market Value per Common Share</div>
    </div>
    <p>Please log in to the accountant dashboard to claim and review this valuation. Your review and digital sign-off is required before the report can be released to the company.</p>
    <a class="btn" href="${url}">Open Accountant Dashboard →</a>
  `, 'New 409A Ready for Review');
  for (const email of accountantEmails) {
    await send(email, `New 409A valuation ready for review — ${companyId}`, html);
  }
}

// ─── 8. Payment confirmed ─────────────────────────────────────────────────────

async function sendPaymentConfirmed({ to, companyId, valuationId, fmv }) {
  const url = `${APP_URL}/valuations/${valuationId}`;
  const html = layout(`
    <p>Hi there,</p>
    <p>Your payment for the <strong>409A Valuation Report</strong> has been confirmed. Our AI agent is now analyzing your company data.</p>
    <div class="highlight">
      <div>Company: <strong>${companyId}</strong></div>
      <div>Valuation ID: <code>${valuationId}</code></div>
    </div>
    <p>You can track the progress of your valuation in real time:</p>
    <a class="btn" href="${url}">View Valuation Status →</a>
    <p>The AI analysis typically completes within 5–10 minutes. A licensed accountant will then review and sign off — usually within 2–3 business days.</p>
  `, 'Payment Confirmed — AI Analysis Starting');
  await send(to, 'Payment confirmed — your 409A analysis is starting', html);
}

// ─── 9. Clerky document sync notification ───────────────────────────────────

async function sendClerkyDocumentNotification({ to, companyId, documentName, recordsQueued }) {
  const url = `${APP_URL}/data-rooms`;
  const count = recordsQueued || 0;
  const html = layout(`
    <p>Hi there,</p>
    <p>A new document has been synced from Clerky to your OpenCap Stack data room.</p>
    <div class="highlight">
      <div>Document: <strong>${documentName || 'Unknown'}</strong></div>
      <div class="big">${count} record${count !== 1 ? 's' : ''}</div>
      <div style="font-size:12px;color:#374151;">ready for review</div>
    </div>
    <p>Please review the extracted records in your data room and approve or reject them.</p>
    <a class="btn" href="${url}">Review Extracted Records →</a>
  `, 'New Document Synced from Clerky');
  await send(to, `New document synced from Clerky — ${count} record${count !== 1 ? 's' : ''} ready for review`, html);
}

// ─── 10. 83(b) election deadline reminder ───────────────────────────────────

async function send83bDeadlineReminder(email, name, grantDetails, daysRemaining, deadline) {
  const deadlineStr = new Date(deadline).toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const grantDateStr = new Date(grantDetails.grantDate).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const companyName = grantDetails.companyName || 'your company';
  const shares = Number(grantDetails.shares || 0).toLocaleString();
  const isUrgent = daysRemaining <= 7;

  const urgencyBanner = isUrgent
    ? `<div style="background:#dc2626;color:#fff;padding:12px 16px;border-radius:4px;margin:16px 0;font-weight:700;text-align:center;">
        URGENT: Only ${daysRemaining} day${daysRemaining !== 1 ? 's' : ''} remaining to file your 83(b) election
      </div>`
    : '';

  const html = layout(`
    <p>Hi ${name || 'there'},</p>
    <p>This is a reminder that your <strong>83(b) election deadline</strong> is approaching for your equity grant at <strong>${companyName}</strong>.</p>
    ${urgencyBanner}
    <div class="highlight">
      <div>Shares: <strong>${shares}</strong></div>
      <div>Grant Date: <strong>${grantDateStr}</strong></div>
      <div style="margin-top:8px;">Filing Deadline:</div>
      <div class="big">${deadlineStr}</div>
      <div style="font-size:12px;color:#374151;margin-top:4px;">${daysRemaining} day${daysRemaining !== 1 ? 's' : ''} remaining</div>
    </div>
    <p><strong>What is an 83(b) election?</strong></p>
    <p>An 83(b) election lets you pay taxes on your equity at its current fair market value rather than at vesting, which can result in significant tax savings if the value increases.</p>
    <p><strong>Steps to file:</strong></p>
    <ol style="font-size:14px;line-height:1.8;">
      <li>Complete the 83(b) election form</li>
      <li>Mail the signed form to the IRS via certified mail within 30 days of your grant date</li>
      <li>Keep the certified mail receipt as proof of timely filing</li>
      <li>Attach a copy of the election to your federal income tax return for the year</li>
      <li>Send a copy of the filed election to ${companyName}</li>
    </ol>
    <a class="btn" href="${APP_URL}/equity-grants">View Your Equity Grants &rarr;</a>
    <p style="font-size:12px;color:#6b7280;margin-top:16px;">This deadline is critical and cannot be extended. Failure to file within 30 days of the grant date means you lose the right to make this election permanently.</p>
  `, `83(b) Election Deadline — ${daysRemaining} Days Remaining`);

  await send(
    email,
    `Action Required: 83(b) Election Due in ${daysRemaining} Day${daysRemaining !== 1 ? 's' : ''} — ${companyName}`,
    html
  );
}

// ─── 11. Onboarding completion ──────────────────────────────────────────────

async function sendOnboardingComplete({ to, firstName, companyName }) {
  const name = firstName || 'there';
  const company = companyName || 'your company';
  const html = layout(`
    <p>Hi ${name},</p>
    <p>You're all set! <strong>${company}</strong> is now live on OpenCap Stack.</p>
    <div class="highlight">
      <div>Here's what you can do next:</div>
    </div>
    <ol style="font-size:14px;line-height:1.8;">
      <li><strong>Add stakeholders</strong> — founders, investors, employees</li>
      <li><strong>Create share classes</strong> — Common, Preferred, SAFEs</li>
      <li><strong>Upload documents</strong> — bylaws, stock purchase agreements</li>
      <li><strong>Run a 409A valuation</strong> — AI-powered, accountant-reviewed</li>
    </ol>
    <a class="btn" href="${APP_URL}/dashboard">Open Your Dashboard →</a>
    <p>Questions? Reply to this email or use the chat widget on the site.</p>
  `, 'Onboarding Complete — You\'re Live');
  await send(to, `${company} is live on OpenCap Stack — here's what to do next`, html);
}

// ─── 12. Onboarding abandonment reminder ────────────────────────────────────

async function sendOnboardingReminder({ to, firstName, daysAgo }) {
  const name = firstName || 'there';
  const html = layout(`
    <p>Hi ${name},</p>
    <p>You signed up for OpenCap Stack ${daysAgo} day${daysAgo !== 1 ? 's' : ''} ago but haven't finished setting up your company yet.</p>
    <div class="highlight">
      <div>It only takes 30 seconds to get started — just add your company name and type.</div>
    </div>
    <a class="btn" href="${APP_URL}/company-setup">Finish Setup →</a>
    <p>Once you're set up, you'll have access to cap table management, equity grants, 409A valuations, and more.</p>
    <p>If you need help, reply to this email or use the chat widget on our site.</p>
  `, 'Complete Your OpenCap Stack Setup');
  await send(to, `${name}, finish setting up your OpenCap Stack account`, html);
}

// ─── 13. Agent-provisioned company claim invite ─────────────────────────────

/**
 * Sent when an AI assistant provisions a company account on a human's behalf.
 *
 * The recipient has no prior relationship with OpenCap Stack, so this email has
 * to do more work than a normal invite: it must say plainly that an AI agent
 * created the account, name the agent if one was reported, and make clear that
 * nothing is active until the recipient claims it. The "ignore this" escape
 * hatch is prominent for exactly that reason.
 */
async function sendCompanyClaimInvite({ to, companyName, claimUrl, expiresInDays, agentName }) {
  // Both fields come from an unauthenticated caller (provision-company's
  // request body) — escape before interpolating into HTML, unlike firstName/
  // companyName elsewhere in this file, which come from an already-
  // authenticated admin.
  const company = companyName ? escapeHtml(companyName) : 'your company';
  const days = expiresInDays || 7;
  const whoSetItUp = agentName
    ? `An AI assistant (<strong>${escapeHtml(agentName)}</strong>)`
    : 'An AI assistant';

  const html = layout(`
    <p>Hi there,</p>
    <p>${whoSetItUp} set up an OpenCap Stack cap table account for <strong>${company}</strong> on your behalf, and asked us to send you the link to claim it.</p>
    <div class="highlight">
      <div>The account is reserved but <strong>not active yet</strong>. Claiming it lets you set your own password and become its owner.</div>
      <div style="margin-top:8px;font-size:12px;color:#6b7280;">This link expires in ${days} days and can only be used once.</div>
    </div>
    <a class="btn" href="${claimUrl}">Claim This Account &rarr;</a>
    <p>Once you've claimed it, you'll be the account's administrator — you can add stakeholders, create share classes, upload documents, and run a 409A valuation.</p>
    <p><strong>Didn't ask for this?</strong> You can safely ignore this email. Nobody has access to the account, no data has been shared with anyone, and the reservation expires on its own in ${days} days.</p>
  `, `Claim your OpenCap Stack account for ${company}`);

  await send(to, `Claim your OpenCap Stack cap table account for ${company}`, html);
}

/* ───────────────────────────────────────────────────────────────────────────
 * SPV LP lifecycle emails — Issue #752
 *
 * Every value interpolated below is escaped with escapeHtml. Unlike the
 * employee-invite templates above, where the fields come from an authenticated
 * admin inviting their own employee, SPV LP fields reach these templates from
 * an investor's self-service commitment (`lpName` is attacker-controllable on
 * an invite-link join) and from free-text wire/SPV fields. The LP recipient is
 * an outside counterparty, so markup injected into their inbox is a real
 * phishing vector, not a cosmetic bug.
 *
 * Money is formatted, not interpolated raw, so a template never renders
 * "undefined" or a 17-decimal float into a figure an LP might act on.
 * ─────────────────────────────────────────────────────────────────────────── */

/**
 * Format an amount for display in an email. Returns null for anything that is
 * not a finite number, so callers can omit the line entirely rather than show
 * a broken figure where a dollar amount belongs.
 */
function formatMoney(amount) {
  // null, undefined and '' must NOT become 0. Number(null) is 0 and Number('')
  // is 0, so a bare Number()+isFinite check renders a MISSING amount as "$0" —
  // and "$0" in an email telling an LP what they committed, or what is
  // outstanding, reads as a definite figure rather than as absent data. The
  // caller's intent for a missing value is to omit the line.
  if (amount === null || amount === undefined || amount === '') return null;
  if (typeof amount === 'boolean') return null;
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  return `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

/**
 * SPV lifecycle status -> what an LP is actually being told.
 * Keyed on models/SPV.js's VALID_STATUSES. 'draft' and 'in_review' are
 * deliberately absent: those are pre-launch internal states and an LP must not
 * be emailed about them.
 */
const SPV_STATUS_COPY = {
  raising: {
    subject: (s) => `${s} is now open for commitments`,
    body: 'is now open for commitments. You can review the deal terms and submit your commitment from your investor dashboard.',
  },
  closing: {
    subject: (s) => `${s} is closing — action may be required`,
    body: 'is closing. If you intend to participate and have not yet submitted your commitment or sent your funds, please do so now.',
  },
  wired: {
    subject: (s) => `${s} has closed and been funded`,
    body: 'has closed and been fully funded. No further action is needed from you; your position will appear in your portfolio.',
  },
  // Issue #2066: a fund that ran its course and was closed down. Plain and
  // factual on purpose: it states the status change and where the records
  // are, and makes no claim about distributions or amounts, which this
  // notice has no figures for. Must never read like `canceled` below — that
  // one tells LPs their money is coming back.
  wound_up: {
    subject: (s) => `${s} has been wound up`,
    body: 'has been wound up and is now closed. No further activity is expected for this SPV. Your records for this investment remain available on your investor dashboard.',
  },
  canceled: {
    subject: (s) => `${s} has been canceled`,
    body: 'has been canceled and will not proceed. Any funds you sent will be returned by the fund administrator.',
  },
};

/**
 * LP lifecycle: invited to an SPV.
 * Carries the invite token link so the recipient — who has no account yet —
 * lands on the token-gated join page.
 */
async function sendSPVInvite({ to, lpName, spvName, inviterName, message, inviteToken }) {
  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'an SPV');
  const inviter = escapeHtml(inviterName || 'A fund lead');
  const joinUrl = inviteToken
    ? `${APP_URL}/spv/join/${encodeURIComponent(inviteToken)}`
    : `${APP_URL}/dashboard`;

  const html = layout(`
    <p>Hi ${name},</p>
    <p>${inviter} has invited you to participate as a limited partner in <strong>${spv}</strong>.</p>
    ${message ? `<div class="highlight"><div>${escapeHtml(message)}</div></div>` : ''}
    <p>Review the deal terms, memo and allocation, then submit your commitment:</p>
    <a class="btn" href="${joinUrl}">Review the Deal &rarr;</a>
    <p>This invitation is for you specifically — please don't forward it.</p>
  `, `Invitation to invest in ${spv}`);

  await send(to, `You're invited to invest in ${spvName || 'an SPV'}`, html);
}

/**
 * LP lifecycle: commitment received.
 * #752 asks for wire instructions to be included in the commitment
 * confirmation. They are included only when the caller passes them — the
 * instructions may not be published yet at commitment time, and this template
 * must not imply an LP can wire when there is nowhere to wire to.
 */
async function sendSPVCommitmentConfirmed({
  to, lpName, spvName, committedAmount, wireInstructions, paymentReference,
}) {
  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'the SPV');
  const amount = formatMoney(committedAmount);

  const wireBlock = wireInstructions && wireInstructions.accountNumber
    ? `
      <p><strong>Wire instructions</strong></p>
      <div class="highlight">
        <div>Bank: ${escapeHtml(wireInstructions.bankName || '')}</div>
        <div>Beneficiary: ${escapeHtml(wireInstructions.beneficiaryName || '')}</div>
        ${wireInstructions.routingNumber ? `<div>Routing / ABA: ${escapeHtml(wireInstructions.routingNumber)}</div>` : ''}
        <div>Account: ${escapeHtml(wireInstructions.accountNumber)}</div>
        ${wireInstructions.swiftCode ? `<div>SWIFT: ${escapeHtml(wireInstructions.swiftCode)}</div>` : ''}
        ${paymentReference ? `<div style="margin-top:8px;"><strong>Reference: ${escapeHtml(paymentReference)}</strong></div>` : ''}
      </div>
      <p style="font-size:12px;color:#6b7280;">Include the reference above on your wire so your funds can be matched to your commitment. If anything about these details looks wrong, do not send funds — contact the fund administrator through the platform first.</p>
    `
    : `
      <p>Wire instructions have not been published for this SPV yet. We'll email them to you as soon as they are available.</p>
    `;

  const html = layout(`
    <p>Hi ${name},</p>
    <p>Your commitment to <strong>${spv}</strong> has been recorded${amount ? ` at <strong>${amount}</strong>` : ''}.</p>
    ${wireBlock}
    <a class="btn" href="${APP_URL}/dashboard">View Your Commitment &rarr;</a>
  `, `Commitment confirmed — ${spv}`);

  await send(to, `Your commitment to ${spvName || 'the SPV'} is confirmed`, html);
}

/**
 * LP lifecycle: wire instructions published/updated for an already-committed LP.
 */
async function sendSPVWireInstructions({
  to, lpName, spvName, committedAmount, wireInstructions, paymentReference,
}) {
  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'the SPV');
  const amount = formatMoney(committedAmount);

  const details = wireInstructions && wireInstructions.accountNumber
    ? `
      <div class="highlight">
        <div>Bank: ${escapeHtml(wireInstructions.bankName || '')}</div>
        <div>Beneficiary: ${escapeHtml(wireInstructions.beneficiaryName || '')}</div>
        ${wireInstructions.routingNumber ? `<div>Routing / ABA: ${escapeHtml(wireInstructions.routingNumber)}</div>` : ''}
        <div>Account: ${escapeHtml(wireInstructions.accountNumber)}</div>
        ${wireInstructions.swiftCode ? `<div>SWIFT: ${escapeHtml(wireInstructions.swiftCode)}</div>` : ''}
        ${paymentReference ? `<div style="margin-top:8px;"><strong>Reference: ${escapeHtml(paymentReference)}</strong></div>` : ''}
      </div>
    `
    // Deliberately does NOT put the account number in the email when the
    // caller withheld it — the dashboard is then the only place it appears.
    : `<div class="highlight"><div>Wire instructions are now available on your investor dashboard.</div>
       ${paymentReference ? `<div style="margin-top:8px;"><strong>Your payment reference: ${escapeHtml(paymentReference)}</strong></div>` : ''}</div>`;

  const html = layout(`
    <p>Hi ${name},</p>
    <p>Wire instructions for <strong>${spv}</strong> are now available${amount ? ` for your commitment of <strong>${amount}</strong>` : ''}.</p>
    ${details}
    <a class="btn" href="${APP_URL}/dashboard">Open Your Dashboard &rarr;</a>
    <p style="font-size:12px;color:#6b7280;">Always confirm wire details against the platform before sending funds. We will never email you a change of bank account.</p>
  `, `Wire instructions — ${spv}`);

  await send(to, `Wire instructions for ${spvName || 'your SPV commitment'}`, html);
}

/**
 * LP lifecycle: funds received (full or partial).
 */
async function sendSPVWireReceived({
  to, lpName, spvName, amount, totalWired, committedAmount, fullyFunded,
}) {
  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'the SPV');
  const received = formatMoney(amount);
  const total = formatMoney(totalWired);
  const committed = formatMoney(committedAmount);
  const outstanding = formatMoney(Math.max(0, Number(committedAmount || 0) - Number(totalWired || 0)));

  const html = layout(`
    <p>Hi ${name},</p>
    <p>We've received your wire for <strong>${spv}</strong>${received ? ` of <strong>${received}</strong>` : ''}.</p>
    <div class="highlight">
      ${total ? `<div>Total received: <span class="big">${total}</span></div>` : ''}
      ${committed ? `<div style="margin-top:6px;">Your commitment: ${committed}</div>` : ''}
      ${!fullyFunded && outstanding ? `<div style="margin-top:6px;">Still outstanding: <strong>${outstanding}</strong></div>` : ''}
    </div>
    <p>${fullyFunded
      ? 'Your commitment is now fully funded. Nothing further is needed from you.'
      : 'Please send the outstanding balance using the same wire instructions and payment reference.'}</p>
    <a class="btn" href="${APP_URL}/dashboard">View Your Commitment &rarr;</a>
  `, `Funds received — ${spv}`);

  await send(
    to,
    fullyFunded
      ? `Funds received — your ${spvName || 'SPV'} commitment is fully funded`
      : `Partial payment received for ${spvName || 'your SPV commitment'}`,
    html
  );
}

/**
 * LP lifecycle: the SPV itself changed status.
 * Returns without sending for a status an LP should not be told about
 * (draft/in_review), rather than sending a blank or confusing email.
 */
async function sendSPVStatusChange({ to, lpName, spvName, status }) {
  const copy = SPV_STATUS_COPY[status];
  if (!copy) return;

  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'the SPV');

  const html = layout(`
    <p>Hi ${name},</p>
    <p><strong>${spv}</strong> ${copy.body}</p>
    <a class="btn" href="${APP_URL}/dashboard">Open Your Dashboard &rarr;</a>
  `, copy.subject(spvName || 'Your SPV'));

  await send(to, copy.subject(spvName || 'Your SPV'), html);
}

/**
 * LP lifecycle: capital call notice.
 */
async function sendSPVCapitalCall({ to, lpName, spvName, amount, dueDate, paymentReference, note }) {
  const name = escapeHtml(lpName || 'there');
  const spv = escapeHtml(spvName || 'the SPV');
  const called = formatMoney(amount);

  const html = layout(`
    <p>Hi ${name},</p>
    <p>A capital call has been issued for <strong>${spv}</strong>.</p>
    <div class="highlight">
      ${called ? `<div>Amount called: <span class="big">${called}</span></div>` : ''}
      ${dueDate ? `<div style="margin-top:6px;">Due by: <strong>${escapeHtml(dueDate)}</strong></div>` : ''}
      ${paymentReference ? `<div style="margin-top:6px;">Payment reference: <strong>${escapeHtml(paymentReference)}</strong></div>` : ''}
    </div>
    ${note ? `<p>${escapeHtml(note)}</p>` : ''}
    <p>Wire instructions and your outstanding balance are on your investor dashboard.</p>
    <a class="btn" href="${APP_URL}/dashboard">View Capital Call &rarr;</a>
  `, `Capital call — ${spv}`);

  await send(to, `Capital call for ${spvName || 'your SPV commitment'}`, html);
}

// ─── Operator alerts ──────────────────────────────────────────────────────────

/**
 * The one place an operator-facing alert is addressed.
 *
 * Issue #1985: `stripeConnectWebhookController.handlePayoutFailed` called
 * `emailService.sendAlert(...)` behind `typeof ... === 'function'`, and no
 * `sendAlert` is defined anywhere in the repo — so the guard evaluated false
 * on every `payout.failed` event and the alert was unreachable BY
 * CONSTRUCTION. Real money failing to reach someone's bank account produced
 * one `console.error` line nobody is paged on, and no alert, ever.
 *
 * Deliberately NOT added to `valuation409AEmailService`, which is where the
 * broken call pointed. That module is three 409A-specific templates; it was
 * reached only because the handler required it while naming the local
 * variable `emailService`, which is also how a call-site audit first
 * attributed the bug to the wrong module. An operator alert about Stripe
 * payouts has nothing to do with 409A valuations, and #1917 already paid for
 * the duplicate-send-path version of this mistake.
 */
function resolveOperatorAlertRecipients() {
  const raw = process.env.OPS_ALERT_EMAIL || '';
  return raw
    .split(',')
    .map((addr) => addr.trim())
    .filter(Boolean);
}

/**
 * Send an operator alert, or throw saying why it could not be sent.
 *
 * THROWS rather than returning on an unconfigured recipient, and that is the
 * whole point of the fix. #1985's defect was not a missing function — it was a
 * money-movement alert that failed SILENTLY, and the two ways to reproduce
 * that while "fixing" it are:
 *
 *   1. `if (!recipients.length) return;` — the `typeof` guard again, one layer
 *      along. An unset OPS_ALERT_EMAIL would mean no alerts and no signal,
 *      which is exactly the state being fixed.
 *   2. Letting the caller's catch swallow it to `console.warn`. The caller
 *      must not die on a mail failure (it is a webhook handler), so the catch
 *      stays — but it has to log at `error` and name the alert that was lost,
 *      so "the alert did not send" is distinguishable in logs from "no payout
 *      failed".
 *
 * Note `send()` itself already skips with a warning when no provider
 * credential is set (`:189`), which is correct for transactional mail during
 * local development. The recipient is different: a deployment with mail
 * configured but no alert address is a misconfiguration that nothing else
 * would ever surface.
 */
async function sendOperatorAlert({ subject, message, detail }) {
  const recipients = resolveOperatorAlertRecipients();
  if (recipients.length === 0) {
    throw new Error(
      `No operator alert recipient configured (set OPS_ALERT_EMAIL) — alert not sent: "${subject}"`
    );
  }

  // Alert bodies carry provider-supplied strings (Stripe `failure_message`,
  // account and payout ids), so escape them for the same reason
  // sendCompanyClaimInvite does: the values are not ours.
  const detailRows = Object.entries(detail || {})
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(
      ([k, v]) =>
        `<div style="margin-top:6px;">${escapeHtml(k)}: <strong>${escapeHtml(v)}</strong></div>`
    )
    .join('');

  const html = layout(
    `
    <p><strong>Operator alert</strong></p>
    <p>${escapeHtml(message)}</p>
    ${detailRows ? `<div class="highlight">${detailRows}</div>` : ''}
    <p>This alert was raised automatically and needs a human to look at it.</p>
  `,
    subject
  );

  // Fan out per address rather than one comma-joined `to`, matching
  // sendAccountantQueueNotification: one refused address must not take the
  // others down, and #1900's send() throws only when NOTHING was accepted.
  const failures = [];
  for (const to of recipients) {
    try {
      await send(to, subject, html);
    } catch (err) {
      failures.push(`${to}: ${err.message}`);
    }
  }

  if (failures.length === recipients.length) {
    throw new Error(
      `Operator alert "${subject}" reached no recipient — ${failures.join('; ')}`
    );
  }
  if (failures.length > 0) {
    console.error(
      `[Email] Operator alert "${subject}" partially delivered; failed for ${failures.join('; ')}`
    );
  }
}

// ─── Exports ──────────────────────────────────────────────────────────────────

module.exports = {
  /**
   * Issue #1938: the transport configuration resolvers, exported so
   * `services/emailPreflight.js` reports on the SAME sender and host this
   * service sends through, instead of duplicating the defaults. Pinned by
   * tests/security/emailPreflight.test.js, which asserts the fallback literals
   * live in this module only — parts 1 and 2 of that fix are undoable by the
   * next person who adds a default, so the guard is the part that holds.
   */
  resolveFrom,
  resolveHost,
  resolvePort,
  resolveUser,
  resolvePass,
  /**
   * Issue #2138: the recipient gate, exported so any future send path (or an
   * operator script) can ask the same question `send()` asks, rather than
   * growing a second, differently-worded copy of the patterns. The narrowness
   * rules are documented at the definition; read them before editing.
   */
  isBlockedTestRecipient,
  blockedRecipientReason,
  sendPasswordReset,
  sendAinativeLinkConfirmation,
  sendCompanyClaimInvite,
  sendEmailVerification,
  sendWelcome,
  sendEmployeeInvite,
  sendBoardMemberAdded,
  sendServiceProviderInvite,
  sendReportReleased,
  sendAccountantQueueNotification,
  sendPaymentConfirmed,
  sendClerkyDocumentNotification,
  send83bDeadlineReminder,
  sendOnboardingComplete,
  sendOnboardingReminder,
  // SPV LP lifecycle (#752)
  sendSPVInvite,
  sendSPVCommitmentConfirmed,
  sendSPVWireInstructions,
  sendSPVWireReceived,
  sendSPVStatusChange,
  sendSPVCapitalCall,
  // Issue #1985: operator alerts. `resolveOperatorAlertRecipients` is exported
  // for the same reason the transport resolvers are (#1938) — so a caller or a
  // preflight can ask whether alerting is configured without duplicating the
  // env-var name and its parsing, which is how the sender defaults drifted.
  sendOperatorAlert,
  resolveOperatorAlertRecipients,
  // Exported for tests and for callers that need to format a figure the same
  // way the templates do.
  _spvInternals: { formatMoney, SPV_STATUS_COPY },
  // Issue #1900: services/valuation409AEmailService.js had a byte-for-byte copy
  // of the old `send` — same discarded result, same silent delivery failure.
  // It delegates here rather than carrying a second copy of the fix, because a
  // duplicated send helper is exactly how the two drifted in the first place.
  // Its own `layout` stays local: that template's header says "409A Valuation
  // Platform", so the templates are genuinely different even though the
  // transport is not.
  _send: send,
};
