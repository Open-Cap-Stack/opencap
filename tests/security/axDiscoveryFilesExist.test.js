'use strict';

/**
 * Issue #1842: every file `axDiscoveryRoutes` promises to serve must exist.
 *
 * 12 of 16 discovery paths returned 404 in production. Not a routing bug — the
 * router is mounted, every path resolves, and the handler runs. The files it
 * sends were simply never added to `public/`.
 *
 * A THIRD VARIANT of the route-reachability family, and the one no existing
 * guard covers:
 *
 *   unmounted                   #976, #1474, #1494 — file written, never required
 *   mounted elsewhere           #1336 — endpoint live via the controller
 *   mounted, reached, INERT     this one — the route runs and 404s anyway
 *
 * The two 404 shapes are distinguishable, which is what makes the diagnosis
 * unambiguous rather than a guess:
 *
 *   /robots.txt    {"error":{"code":"NOT_FOUND","message":"robots.txt not found"}}
 *                  ^ axDiscoveryRoutes' own sendFile error callback
 *   /api/nope      {"success":false,"error":{"message":"Route not found"}}
 *                  ^ the app's terminal 404
 *
 * `routeMountCoverageGuard` (widened in #1836) correctly reports this router
 * as MOUNTED. That guard is right; the gap is one level down, in what a
 * mounted route can actually deliver. This sits alongside it rather than
 * widening it — widening a correct guard to cover a different property leaves
 * both vague.
 *
 * WHY IT WENT UNNOTICED FOR SO LONG. These paths exist precisely because
 * nobody watches them: crawlers and agents consume them, not the UI. No
 * customer reports a missing `llms.txt` and no dashboard turns red. So a test
 * is the only thing that can notice.
 */

const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const ROUTES_FILE = path.join(repoRoot, 'routes/axDiscoveryRoutes.js');
const PUBLIC_DIR = path.join(repoRoot, 'public');

/**
 * Every filename this router hands to `res.sendFile`, read from the source.
 *
 * Parsed from the route file rather than hand-listed, deliberately: a
 * hand-maintained list is the #1748 Finding 3 shape — it would not cover the
 * route someone adds next week, which is exactly how these 12 appeared.
 */
const sentFiles = () => {
  const src = fs.readFileSync(ROUTES_FILE, 'utf8');

  // Strip comments first (#1590): this file's own docblocks name discovery
  // filenames, and a scanner that matches its own prose reports phantom
  // targets.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

  const found = new Set();

  // sendFile('name', 'content-type')
  for (const m of code.matchAll(/sendFile\(\s*'([^']+)'/g)) found.add(m[1]);
  // The two extensionless documents read their file directly rather than via
  // sendFile, so a sendFile-only scan would miss them.
  for (const m of code.matchAll(/readFileSync\(\s*\n?\s*path\.join\(PUBLIC_DIR,\s*'([^']+)'\)/g)) {
    found.add(m[1]);
  }

  return [...found].sort();
};

describe('#1842 every advertised discovery file exists on disk', () => {
  it('the scanner finds the route targets at all (anti-vacuity)', () => {
    /**
     * Without this, a regex that silently stopped matching would make the
     * real assertion below pass against an empty list — green because it
     * checked nothing. That is the #1590 failure mode and the reason this is
     * asserted first.
     */
    const files = sentFiles();
    expect(files.length).toBeGreaterThanOrEqual(14);
    // Spot-check both shapes the scanner has to handle.
    expect(files).toContain('robots.txt');                   // sendFile
    expect(files).toContain('.well-known/ucp');              // readFileSync
  });

  it('every file the router sends is present in public/', () => {
    const missing = sentFiles().filter(
      (f) => !fs.existsSync(path.join(PUBLIC_DIR, f))
    );

    // Reported as the list, not a count: the failure message should name the
    // files to add rather than requiring the reader to go and diff them.
    expect(missing).toEqual([]);
  });

  it('each one is non-empty and not a placeholder', () => {
    /**
     * A zero-byte file would satisfy `existsSync` and still serve nothing
     * useful — the guard would go green while `/llms.txt` returned an empty
     * 200, which is a worse signal than the 404 it replaced (a crawler caches
     * an empty document as the answer).
     */
    const empty = sentFiles()
      .filter((f) => fs.existsSync(path.join(PUBLIC_DIR, f)))
      .filter((f) => {
        const s = fs.statSync(path.join(PUBLIC_DIR, f));
        return s.size < 16;
      });

    expect(empty).toEqual([]);
  });

  it('the JSON documents parse', () => {
    // A malformed .json serves a 200 with a body no consumer can read, which
    // again fails open rather than closed.
    const bad = [];
    for (const f of sentFiles()) {
      const p = path.join(PUBLIC_DIR, f);
      if (!fs.existsSync(p)) continue;
      // The two extensionless documents are JSON despite having no suffix.
      const isJson = f.endsWith('.json') || f === '.well-known/ucp' || f === '.well-known/x402';
      if (!isJson) continue;
      try {
        JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch (e) {
        bad.push(`${f}: ${e.message}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
