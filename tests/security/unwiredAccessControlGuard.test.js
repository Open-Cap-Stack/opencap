'use strict';

/**
 * Issue #1284 — `services/security/*` is an unwired 2,155-line module, and one
 * of its four files would authorize with NO tenant boundary if wired in.
 *
 * WHY THIS IS A GUARD AND NOT JUST A COMMENT
 *
 * The keep-or-delete decision on #1284 is a product call and is still open, so
 * this does not delete anything. But the risk is not untidiness:
 *
 *     grep -ci companyid services/security/accessControlService.js  ->  0
 *
 * `hasPermission(userId, permission, options)` decides access from a
 * user -> role -> permission map with no company in the signature, the body,
 * or the policy evaluation. Wiring it in as an authorization layer would
 * silently undo #970 / #984 / #1007 / #1008 / #1060 for every resource it
 * covered — a one-commit path, in a file that does not look dangerous: a
 * confident name, 671 lines, four passing test suites.
 *
 * Those suites pass because they test the module's own model, in which tenancy
 * does not exist. That is the #1147 shape, where green tests read as
 * "reviewed", and it is exactly why a comment alone is insufficient: the next
 * reader's evidence that this file is safe would be four green suites.
 *
 * So this suite asserts the two facts that make the module safe TODAY — it is
 * unreferenced, and it carries the warning — and fails the moment either stops
 * being true. A wire-up then fails here, with the reason, rather than shipping.
 *
 * WHAT TO DO WHEN THIS FAILS
 *
 *   "is referenced from production code" fails
 *       -> someone wired it in. Do not fix this test. Either give
 *          accessControlService a real tenant boundary (and delete the
 *          corresponding assertion here), or route the caller through
 *          middleware/companyScope.js, which already has one.
 *
 *   "carries the #1284 warning" fails
 *       -> the warning was removed or the file was deleted. If deleted, delete
 *          this suite too and close #1284. If the warning was merely dropped,
 *          put it back: it is load-bearing.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const MODULE_DIR = 'services/security';
const ACCESS_CONTROL = `${MODULE_DIR}/accessControlService.js`;

/** Directories where a reference would mean the module is live. */
const PRODUCTION_DIRS = ['controllers', 'services', 'routes', 'middleware', 'models', 'utils'];

const walk = (dir) => {
  const out = [];
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...walk(rel));
    } else if (entry.name.endsWith('.js')) {
      out.push(rel);
    }
  }
  return out;
};

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('#1284 — services/security/* must stay unwired while it has no tenancy', () => {
  it('the module still exists (if deleted, delete this suite and close #1284)', () => {
    // Pinned so the suite cannot pass vacuously after a deletion — the #1355
    // failure mode, where a test asserts nothing because its subject moved.
    expect(fs.existsSync(path.join(ROOT, ACCESS_CONTROL))).toBe(true);
  });

  it('is NOT referenced from any production code', () => {
    // The fact that makes the no-tenancy defect latent rather than live.
    const referrers = [];

    for (const dir of PRODUCTION_DIRS) {
      for (const file of walk(dir)) {
        if (file.startsWith(MODULE_DIR)) continue;  // its own internals
        if (/require\([^)]*services\/security/.test(read(file))) referrers.push(file);
      }
    }
    if (/require\([^)]*services\/security/.test(read('app.js'))) referrers.push('app.js');

    expect(referrers).toEqual([]);
  });

  it('accessControlService genuinely has no company concept', () => {
    // Asserting the DEFECT, not desirable behaviour. If this starts failing
    // because someone added real tenancy, that is good news: remove this
    // assertion and the warning together, and say so on #1284.
    const src = read(ACCESS_CONTROL);

    const mentions = (src.match(/companyId/gi) || []).length;
    const inWarning = (src.slice(0, src.indexOf('*/')).match(/companyId/gi) || []).length;

    // Every occurrence is inside the #1284 header warning, none in the code.
    expect(mentions - inWarning).toBe(0);
  });

  it('its decision function takes no company argument', () => {
    // More specific than the grep: the signature itself.
    const src = read(ACCESS_CONTROL);

    expect(src).toMatch(/hasPermission\(userId, permission, options = \{\}\)/);
  });

  it('carries the #1284 warning, naming the tenancy gap and the live owners', () => {
    // The warning is the only thing between the next reader and a wire-up, so
    // its presence is a checked property rather than a courtesy.
    const src = read(ACCESS_CONTROL);

    expect(src).toMatch(/#1284/);
    expect(src).toMatch(/DO NOT USE THIS FOR AUTHORIZATION/);
    expect(src).toMatch(/NO TENANT BOUNDARY/i);
    // and points at the things that DO have one
    expect(src).toMatch(/middleware\/companyScope\.js/);
    expect(src).toMatch(/rbacMiddleware/);
  });

  it('the warning is in the file HEADER, where a reader starts', () => {
    // A note 400 lines down is not a warning. Must be in the first block.
    const src = read(ACCESS_CONTROL);

    expect(src.slice(0, 3200)).toMatch(/#1284/);
  });

  it('records the module size, so a partial deletion is visible', () => {
    // If someone removes three of the four files and leaves one, the counts
    // move and this says so rather than letting the ledger drift into fiction.
    const files = walk(MODULE_DIR).sort();

    expect(files).toEqual([
      'services/security/accessControlService.js',
      'services/security/auditLoggingService.js',
      'services/security/encryptionService.js',
      'services/security/index.js',
      'services/security/securityMonitoringService.js',
    ]);
  });

  it('encryptionService is NOT tarred with the same brush', () => {
    // Said explicitly so this suite is not read as "all four are bad". The
    // prior audit on #1284 found encryptionService sound, and it is: it
    // refuses a missing or short master key rather than defaulting one, which
    // is the property that matters most in a crypto helper.
    const src = read(`${MODULE_DIR}/encryptionService.js`);

    expect(src).toMatch(/aes-256-gcm/);
    expect(src).toMatch(/pbkdf2/i);
    // no hardcoded or defaulted master secret
    expect(src).not.toMatch(/masterKey\s*=\s*['"][^'"]{8,}['"]/);
  });
});
