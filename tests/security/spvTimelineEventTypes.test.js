'use strict';

/**
 * Issue #2088: `SPVTimeline.VALID_TYPES` did not contain the types its only
 * writers actually write, so three live audit events had NEVER been recorded.
 *
 *   controllers/SPVWire.js:190      type: 'funding'   wire instructions updated
 *   controllers/SPVWire.js:433      type: 'funding'   WIRE FUNDS RECEIVED
 *   controllers/SPVInvestor.js:947  type: 'investor'  LP COMMITMENT SUBMITTED
 *
 * `create` throws on an out-of-enum type (models/SPVTimeline.js:58, an explicit
 * `validators.isValidType` — not base-model schema enforcement, which is off).
 * Every one of the three sites wraps the call in `try { } catch { /* Non-critical. *\/ }`,
 * so the throw was swallowed with no log and the event silently vanished.
 *
 * WHAT WAS LOST, not merely delayed. `confirmWireReceived` mutates a CUMULATIVE
 * `wiredAmount` in place, so after two tranches there is no per-tranche record
 * of either and no record of which administrator confirmed them. The timeline
 * entry carried the amount, the actor and the time, and was the only audit
 * trail for it. Same for a commitment: `committedAmount`/`status` are
 * overwritten, and the timeline entry was the only history of the transition.
 *
 * WHY THE EXISTING SUITES WERE GREEN. Both controller suites mock the model as
 * `jest.mock('.../SPVTimeline', () => ({ create: jest.fn() }))`. A bare
 * `jest.fn()` accepts any arguments and validates nothing, so it accepts
 * exactly the payload the real model rejects. Same shape as #2084.
 *
 * So this suite does two things no existing test does: it drives the REAL
 * `create` with each type the production code writes, and it RATCHETS — a
 * static sweep asserting every `type:` literal handed to `SPVTimeline.create`
 * anywhere in the tree is a declared member. The root failure is that an enum
 * and its only writers lived in separate files with nothing reconciling them
 * (the #2050 shape), and only the ratchet fixes that class rather than this
 * instance.
 */

const fs = require('fs');
const path = require('path');

jest.mock('../../services/zerodbService');

const zerodbService = require('../../services/zerodbService');
const SPVTimeline = require('../../models/SPVTimeline');

const REPO_ROOT = path.join(__dirname, '..', '..');

/**
 * Accept a write and record it, so a rejection is distinguishable from a no-op
 * — the distinction the production `catch` destroys and this suite exists to
 * restore. `create` goes through `insertRow` (singular); `insertRows` is
 * `insertMany`'s path and is stubbed too so a future change of either cannot
 * make this suite silently observe nothing.
 */
function installTransport() {
  const inserted = [];
  const record = (doc) => {
    inserted.push(...(Array.isArray(doc) ? doc : [doc]));
    return { data: doc };
  };
  zerodbService.insertRow = jest.fn(async (table, doc) => record(doc));
  zerodbService.insertRows = jest.fn(async (table, docs) => record(docs));
  zerodbService.queryTable = jest.fn(async () => ({ data: [] }));
  zerodbService.createTable = jest.fn(async () => ({}));
  zerodbService.listTables = jest.fn(async () => ({ data: [{ name: 'spv_timeline' }] }));
  return inserted;
}

describe('#2088 the types production writes are all accepted', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  /**
   * The three that were silently rejected, named individually rather than
   * looped, so a regression names the flow it breaks rather than an index.
   */
  it.each([
    ['funding', 'SPVWire.setWireInstructions / confirmWireReceived'],
    ['investor', 'SPVInvestor commitment audit trail'],
  ])('accepts type %p, written by %s', async (type) => {
    const inserted = installTransport();

    await SPVTimeline.create({
      spvId: 'spv_1',
      companyId: 'ainative-studio',
      type,
      description: 'd',
      message: 'm',
    });

    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ type });
  });

  it('still accepts the types that already worked', async () => {
    for (const type of ['document', 'system', 'status_change', 'lp_activity', 'wizard']) {
      const inserted = installTransport();
      // eslint-disable-next-line no-await-in-loop
      await SPVTimeline.create({ spvId: 'spv_1', companyId: 'c1', type });
      expect(inserted[0]).toMatchObject({ type });
    }
  });

  it('still REJECTS a type nobody declares, so the enum is not merely widened', async () => {
    // The fix must stay an enum. Dropping the check would make every call site
    // "work" and lose the only thing keeping a timeline UI's filters meaningful.
    const inserted = installTransport();

    await expect(
      SPVTimeline.create({ spvId: 'spv_1', companyId: 'c1', type: 'not_a_type' })
    ).rejects.toThrow(/Invalid type/i);

    expect(inserted).toHaveLength(0);
  });
});

describe('#2088 ratchet: every type written anywhere is a declared member', () => {
  /**
   * THE RATCHET, and the reason this file is in tests/security rather than
   * beside the model.
   *
   * Fixing the two members is this instance. The CLASS is that the enum and its
   * writers live in different files and nothing reconciled them — so the next
   * SPV flow to record an event type can reintroduce exactly this bug, silently,
   * because the swallow is still there and still correct for its own purpose.
   *
   * Static rather than runtime, deliberately: the broken sites were unreachable
   * from any existing test precisely because the throw was swallowed. A sweep of
   * the source cannot be fooled by a catch.
   */
  const SOURCE_DIRS = ['controllers', 'services', 'models', 'middleware', 'routes', 'jobs'];

  function jsFilesUnder(dir) {
    const abs = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(abs)) return [];
    const out = [];
    const walk = (d) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) out.push(full);
      }
    };
    walk(abs);
    return out;
  }

  /**
   * Find `SPVTimeline.create({ ... })` calls and pull the `type:` literal out
   * of each object. Scoped to the braces that follow the call so a `type:` on
   * an unrelated neighbouring object cannot be mistaken for this one's.
   */
  function timelineTypeLiterals(source) {
    const found = [];
    const callRe = /SPVTimeline\s*\.\s*create\s*\(\s*\{/g;
    let match = callRe.exec(source);
    while (match) {
      // Walk from the opening brace to its match, so nested objects are included
      // and the next statement is not.
      let depth = 0;
      let i = match.index + match[0].length - 1;
      const start = i;
      for (; i < source.length; i += 1) {
        if (source[i] === '{') depth += 1;
        else if (source[i] === '}') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      const body = source.slice(start, i + 1);
      const typeRe = /(^|[\s,{])type\s*:\s*(['"`])([^'"`]*)\2/g;
      let t = typeRe.exec(body);
      while (t) {
        found.push(t[3]);
        t = typeRe.exec(body);
      }
      match = callRe.exec(source);
    }
    return found;
  }

  it('finds the known writers, so a passing sweep is not an empty sweep', () => {
    // Anti-vacuity. A regex that matches nothing would make every assertion
    // below trivially true — which is how a ratchet quietly stops ratcheting.
    const all = [];
    for (const dir of SOURCE_DIRS) {
      for (const file of jsFilesUnder(dir)) {
        all.push(...timelineTypeLiterals(fs.readFileSync(file, 'utf8')));
      }
    }
    expect(all.length).toBeGreaterThanOrEqual(5);
    expect(all).toContain('funding');
    expect(all).toContain('investor');
    expect(all).toContain('document');
  });

  it('every literal type written to SPVTimeline.create is in VALID_TYPES', () => {
    const offenders = [];

    for (const dir of SOURCE_DIRS) {
      for (const file of jsFilesUnder(dir)) {
        const rel = path.relative(REPO_ROOT, file);
        for (const type of timelineTypeLiterals(fs.readFileSync(file, 'utf8'))) {
          if (!SPVTimeline.VALID_TYPES.includes(type)) {
            offenders.push(`${rel}: type '${type}'`);
          }
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
