/**
 * Issue #1764: `services/websocketService.js` broadcasts document rows — file
 * bytes included — notifications, and user presence to EVERY connected client
 * with no company scoping. On a cap-table product that would push one tenant's
 * uploaded document to every other tenant's open session.
 *
 * It is not reachable, because the WebSocket server never starts in production.
 * This guard pins that, and ONLY that.
 *
 * WHAT THIS DOES NOT DO
 *
 * It does not fix the scoping and it does not delete the service. Whether this
 * feature is paused or abandoned is a product decision. The repo has already
 * converged on exactly that answer three times for the dormant Neo4j/graph
 * cluster (#1147, then two more agents on #1494), and
 * tests/security/cypherQueryEndpointDisabled.test.js records the reasoning:
 *
 *   "that issue explicitly declined to make the call unilaterally because
 *    whether the graph feature is abandoned or merely paused is a product
 *    decision."
 *
 * That applies identically here.
 *
 * WHY A GUARD IS WORTH ANYTHING AT ALL, THEN
 *
 * Because the existing suites read as a health signal and are not one:
 *
 *   tests/unit/controllers/eventStreamingController.test.js
 *   tests/unit/services/eventStreamingService.test.js
 *   tests/security/websocketRoomAuthorization.test.js
 *   tests/security/eventStreamingTenancy.test.js
 *   -> 4 suites, 81 tests, all passing
 *
 * 81 green tests, two of them named for security properties, certifying a
 * service that never runs. `websocketRoomAuthorization` is the sharp one: it
 * reads as proof that websocket access control works, and #1190/#1426 did make
 * the ROOM JOINS correct — but the `broadcastToAll` paths bypass rooms
 * entirely, so a broadcast never consults `canAccessRoom`. Its green is
 * therefore not evidence the broadcasts are scoped. Same false-clean shape as
 * #1494's green-tests-over-unloadable-code.
 *
 * This file inverts the signal, exactly as #1494 proposed for the graph stack:
 * today green means "assume working"; from here green means "confirmed
 * dormant", and it goes RED the day someone initializes the server. So when the
 * product decision is finally made, the failure points at the unscoped
 * broadcasts instead of letting them ship quietly.
 *
 * ## UPDATE — #1764 PART 2: THE BROADCASTS ARE NOW SCOPED
 *
 * The second describe block below used to pin the broadcast sites as STILL
 * UNSCOPED, and asked to be updated if anyone fixed them. They are fixed: the
 * five fan-out methods route through `broadcastToCompany`, which delegates to
 * the shared `isCompanyScopeSatisfied` predicate, and document payloads are
 * stripped of file bytes by `sanitizeForTransport`. Those cases now pin the
 * SCOPED shape, with inverse assertions so a revert fails here.
 *
 * THE DORMANCY PIN IS UNCHANGED AND IS STILL THE POINT OF THIS FILE. The
 * service remains unreachable — re-verified: `app.js` contains no
 * `websocketService` reference — and all four facts in the first block still
 * pass. Fixing the code did not revive it, and whether to delete or revive it
 * is still a separate product decision (#1147/#1494). The behavioural proof of
 * the scoping is tests/security/websocketBroadcastTenancy.test.js.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(repoRoot, p), 'utf8');

/** Strip comments so a mention in prose is not mistaken for a call. */
function codeOnly(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

describe('#1764 the WebSocket server is confirmed dormant, not confirmed working', () => {
  /**
   * Four independent facts, all pinned, so a PARTIAL rewiring cannot slip
   * through on the strength of the others still holding.
   */
  describe('the four facts that make the unscoped broadcasts unreachable', () => {
    it('app.js never references websocketService', () => {
      // The decisive one: there is no initialize() call anywhere in the app.
      expect(codeOnly(read('app.js'))).not.toMatch(/websocketService/);
    });

    it('the production start command is plain node app.js', () => {
      const pkg = JSON.parse(read('package.json'));
      expect(pkg.scripts.start).toBe('node app.js');
      // Railway runs scripts/start.sh, which must also land on app.js.
      expect(read('railway.toml')).toMatch(/startCommand\s*=\s*".*start\.sh"/);
      expect(read('scripts/start.sh')).toMatch(/node\s+(\/app\/)?app\.js/);
    });

    it('nothing outside the service itself handles an HTTP upgrade', () => {
      // A WebSocket needs the upgrade handshake. If any other file grows one,
      // the service may be reachable by a path app.js does not name.
      const offenders = [];
      const walk = (dir) => {
        for (const e of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
          const rel = `${dir}/${e.name}`;
          if (e.isDirectory()) {
            if (/node_modules|coverage|\.git|frontend|e2e|tests/.test(rel)) continue;
            walk(rel);
          } else if (e.name.endsWith('.js') && rel !== 'services/websocketService.js') {
            const src = codeOnly(read(rel));
            if (/handleUpgrade|on\(\s*['"]upgrade['"]/.test(src)) offenders.push(rel);
          }
        }
      };
      ['controllers', 'services', 'routes', 'middleware', 'scripts', 'jobs'].forEach((d) => {
        if (fs.existsSync(path.join(repoRoot, d))) walk(d);
      });
      // scripts/server-with-websocket.js is the known dead initializer; it is
      // covered by its own case below rather than excused here.
      expect(offenders.filter((f) => f !== 'scripts/server-with-websocket.js')).toEqual([]);
    });

    it('the only initializer, scripts/server-with-websocket.js, cannot load', () => {
      const file = path.join(repoRoot, 'scripts', 'server-with-websocket.js');
      if (!fs.existsSync(file)) return; // deleted is an even better outcome
      // Its `require('./app')` resolves from scripts/, where no app.js exists.
      expect(() => require(file)).toThrow(/Cannot find module '\.\/app'/);
    });
  });

  /**
   * The broadcast call sites. These were pinned as STILL UNSCOPED so that if
   * someone DID scope them, this guard would fail and tell them to update it —
   * rather than leaving behind a stale claim that the broadcasts are still
   * unscoped. A guard that misdescribes its own coverage is worse than no
   * guard (#1702).
   *
   * ## #1764 PART 2: THAT HAPPENED. TWO PINS ARE NOW INVERTED.
   *
   * The broadcasts are scoped as of this change: `broadcastDocumentEvent`,
   * `broadcastSPVEvent`, `broadcastActivity`, `broadcastNotification` and
   * `broadcastUserStatus` route through `broadcastToCompany`, which delegates
   * to `isCompanyScopeSatisfied` — the same shared predicate `canAccessRoom`
   * uses (#984). Document payloads are also run through
   * `sanitizeForTransport`, which strips the file bytes.
   *
   * So the two cases below now pin the SCOPED shape instead of the unscoped
   * one. That is the guard working exactly as its author intended, not a
   * weakening: the four DORMANCY facts above are untouched and all still pass,
   * and the behavioural proof of the scoping lives in
   * tests/security/websocketBroadcastTenancy.test.js (35 cases, red-first:
   * 20 failed / 15 passed before the fix).
   *
   * WHAT IS DELIBERATELY NOT CHANGED
   *
   * The dormancy pin itself. The service is STILL unreachable — app.js has no
   * `websocketService` reference, verified again on this tree — and the
   * fix-or-delete decision remains a separate product call (#1147/#1494). This
   * change made the code safe AS WRITTEN without reviving it, so "confirmed
   * dormant" is still the signal this file carries. The day someone wires the
   * server up, the four cases above go red as designed.
   */
  describe('the broadcast sites are now company-scoped (#1764 part 2)', () => {
    const wsSrc = read('services/websocketService.js');
    const docSrc = codeOnly(read('controllers/documentController.js'));

    it('broadcastDocumentEvent fans out via broadcastToCompany, not broadcastToAll', () => {
      // Anchored on the definition for the same reason as broadcastUserStatus
      // below: this one happens to have no in-file call site today, so a plain
      // indexOf works by luck rather than by construction.
      const at = wsSrc.indexOf('\n  broadcastDocumentEvent(eventType, documentData');
      expect(at).toBeGreaterThan(-1);
      const body = wsSrc.slice(at, at + 900);
      expect(body).toMatch(/broadcastToCompany\(documentData, message\)/);
      // The inverse assertion is what makes this a pin rather than a label: a
      // revert to the platform-wide fallback fails here.
      expect(body).not.toMatch(/broadcastToAll\(/);
      // And the bytes are stripped on BOTH branches, targetUsers included.
      expect(body).toMatch(/sanitizeForTransport\(documentData\)/);
    });

    it('all three document call sites still pass no targetUsers', () => {
      // UNCHANGED, and deliberately so. The fix derives tenancy from the ROW
      // rather than from a new parameter, precisely so these three sites did
      // not have to be touched — two arguments is now correct, not a defect.
      const calls = [...docSrc.matchAll(/broadcastDocumentEvent\(([^)]*)\)/g)].map((m) => m[1]);
      expect(calls.length).toBe(3);
      calls.forEach((args) => {
        expect(args.split(',').length).toBe(2);
      });
    });

    it('broadcastUserStatus no longer goes to every connected client', () => {
      // Anchor on the METHOD DEFINITION, not the first textual occurrence —
      // `broadcastUserStatus(` appears first as a CALL SITE at :140, and
      // slicing from there reads the wrong function's body entirely. (The
      // original version did exactly that and failed against correct code.)
      const at = wsSrc.indexOf('\n  broadcastUserStatus(userId, status)');
      expect(at).toBeGreaterThan(-1);
      const body = wsSrc.slice(at, at + 500);
      expect(body).toMatch(/broadcastToCompany\(userSession,/);
      expect(body).not.toMatch(/broadcastToAll\(/);
    });

    it('the scoping decision is delegated, not a local companyId comparison (#984)', () => {
      // The structural requirement. Eight local copies of this comparison is
      // what #984 is about, and six had missed the #970 alias fix — so a
      // hand-rolled `session.companyId === resource.companyId` anywhere in
      // this file is the regression to catch.
      const at = wsSrc.indexOf('\n  broadcastToCompany(resource, message');
      expect(at).toBeGreaterThan(-1);
      expect(wsSrc.slice(at, at + 900)).toMatch(/isCompanyScopeSatisfied\(/);
      expect(codeOnly(wsSrc)).not.toMatch(/session\.companyId\s*===/);
    });

    it('a document row can carry the file itself, which is what makes it matter', () => {
      // Without this the first finding reads as "metadata leak". It is not —
      // and this is why sanitizeForTransport exists, so the pin stays.
      expect(codeOnly(read('controllers/documentController.js'))).toMatch(
        /fileContentBase64\s*=\s*fileBuffer\.toString\('base64'\)/
      );
    });
  });

  /**
   * The anti-vacuity case. Every assertion above is a `not.toMatch` or a
   * structural read, and those are the easiest kind to make pass by accident —
   * a wrong path, a typo'd regex, and the file is green while checking nothing.
   */
  it('the files under examination were actually read', () => {
    expect(read('app.js').length).toBeGreaterThan(10000);
    expect(read('services/websocketService.js')).toMatch(/initialize\(server\)/);
    expect(read('controllers/documentController.js')).toMatch(/broadcastDocumentEvent/);
    // And prove codeOnly() really does strip, or the app.js assertion is a lie:
    // this very file mentions websocketService in prose constantly.
    expect(codeOnly('// websocketService\ncode;')).not.toMatch(/websocketService/);
    expect(codeOnly('/* websocketService */ code;')).not.toMatch(/websocketService/);
    expect(codeOnly('websocketService.initialize();')).toMatch(/websocketService/);
  });
});
