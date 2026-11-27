/**
 * Issue #1587 — an MCP tool's enum must not disagree with the model it writes to.
 *
 * ## The bug
 *
 * `create_board_resolution` declared
 * `status: ['draft','proposed','approved','rejected','tabled'].default('draft')`.
 * The real set is `RESOLUTION_STATUS = ['pending','passed','failed','withdrawn']`
 * (models/BoardResolution.js). NONE of the five overlapped — not even the default.
 *
 * Three things had to line up for that to persist, and all three did:
 *
 *   1. the route does `status: req.body.status || 'pending'`, so a caller that
 *      OMITS status gets the right value;
 *   2. zod's `.default('draft')` meant the tool never omitted it, and 'draft'
 *      is truthy, so the fallback never fired;
 *   3. `ZeroDBModel._applySchemaValidation` only THROWS on an enum violation
 *      when a model sets `enforceSchema: true`, which BoardResolution does not
 *      — so it logged a warning and wrote the row anyway.
 *
 * The result was a real governance record outside the status lifecycle:
 * invisible to `tallyVotes`, and unable to ever satisfy `recordResolutionVote`'s
 * `status === 'withdrawn'` precondition.
 *
 * ## Why these tests read the MODEL rather than restating its values
 *
 * A test asserting `expect(enum).toEqual(['pending',...])` would be a second
 * copy of the same list — #984's shape, and the thing that produced the bug.
 * So the expected values are PARSED OUT OF models/BoardResolution.js. If
 * someone adds a fifth status there, these tests see it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { boardTools } from '../../src/tools/board.js';

const REPO_ROOT = join(__dirname, '../../../..');

/** Read a `const NAME = ['a','b'];` array out of a real model file. */
function readModelArray(modelFile: string, constName: string): string[] {
  const src = readFileSync(join(REPO_ROOT, 'models', modelFile), 'utf8');
  const m = src.match(new RegExp(`const\\s+${constName}\\s*=\\s*\\[([^\\]]+)\\]`));
  if (!m) throw new Error(`${constName} not found in models/${modelFile}`);
  return m[1].split(',').map((s) => s.trim().replace(/^['"`]|['"`]$/g, '')).filter(Boolean);
}

/** The route file's `status: req.body.status || 'X'` default. */
function readRouteDefault(routeFile: string, field: string): string {
  const src = readFileSync(join(REPO_ROOT, 'routes/v1', routeFile), 'utf8');
  const m = src.match(new RegExp(`${field}:\\s*req\\.body\\.${field}\\s*\\|\\|\\s*'([^']+)'`));
  if (!m) throw new Error(`no '${field}: req.body.${field} || ...' default in ${routeFile}`);
  return m[1];
}

const tool = (name: string) => {
  const found = boardTools.find((t) => t.name === name);
  if (!found) throw new Error(`tool ${name} not found`);
  return found;
};

/** The keys a tool's zod object actually declares. */
function keysOf(toolName: string): string[] {
  const schema = tool(toolName).inputSchema as z.ZodObject<z.ZodRawShape>;
  return Object.keys(schema.shape);
}

/** What the schema produces for an EMPTY input — i.e. what defaults fire. */
function parseEmpty(toolName: string): Record<string, unknown> {
  const schema = tool(toolName).inputSchema as z.ZodTypeAny;
  const result = schema.safeParse({
    // Required fields, so parsing reaches the optional ones.
    title: 't',
    description: 'd',
    firstName: 'f',
    lastName: 'l',
    email: 'e@x.test',
    date: '2026-01-01',
  });
  return result.success ? (result.data as Record<string, unknown>) : {};
}

describe('#1587 the harness really is reading the model', () => {
  it('finds RESOLUTION_STATUS in models/BoardResolution.js', () => {
    // Non-vacuity: if this regex stops matching, every assertion below would
    // be comparing against an empty list and pass against nothing.
    const statuses = readModelArray('BoardResolution.js', 'RESOLUTION_STATUS');
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses).toContain('pending');
  });

  it('finds the route default, and it agrees with the model', () => {
    const routeDefault = readRouteDefault('boardResolutionRoutes.js', 'status');
    const statuses = readModelArray('BoardResolution.js', 'RESOLUTION_STATUS');
    expect(statuses).toContain(routeDefault);
  });
});

describe('#1587 create_board_resolution cannot create an invalid status', () => {
  it('does not declare a caller-settable status at all', () => {
    /**
     * The fix is omission, not correction. A resolution is only ever CREATED
     * as 'pending' — 'passed'/'failed' are outcomes of voting and 'withdrawn'
     * of withdrawal. Exposing the correct four values would let an agent
     * record a resolution as PASSED with no votes cast, which is worse than
     * the invalid-value bug this issue reported.
     */
    expect(keysOf('create_board_resolution')).not.toContain('status');
  });

  it('sends no status for a minimal call, so the route default applies', () => {
    // This is the exact mechanism of the bug: zod filled a value, the value
    // was truthy, and `|| 'pending'` never ran.
    const parsed = parseEmpty('create_board_resolution');
    expect(parsed.status).toBeUndefined();
    expect('status' in parsed).toBe(false);
  });

  it('whatever the route would default to is a value the model accepts', () => {
    const routeDefault = readRouteDefault('boardResolutionRoutes.js', 'status');
    const statuses = readModelArray('BoardResolution.js', 'RESOLUTION_STATUS');
    expect(statuses).toContain(routeDefault);
  });

  it('none of the five old values is reintroduced anywhere in the tool source', () => {
    // The specific regression. Named explicitly so re-adding the old enum
    // fails here rather than silently shipping again.
    const src = readFileSync(join(__dirname, '../../src/tools/board.ts'), 'utf8');
    // Narrow to the resolution tool so the test does not trip over the word
    // 'draft' appearing in unrelated prose.
    const from = src.indexOf("name: 'create_board_resolution'");
    const body = src.slice(from, src.indexOf('handler:', from));

    // Comments stripped first: the docblock explaining this fix necessarily
    // NAMES the stale values, and matching those would be the test failing on
    // its own rationale. The claim is about live code, so only live code is
    // scanned.
    const code = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');

    for (const stale of ['draft', 'proposed', 'approved', 'rejected', 'tabled']) {
      expect({ stale, presentInCode: new RegExp(`'${stale}'`).test(code) })
        .toEqual({ stale, presentInCode: false });
    }
  });

  it('writes resolutionType, the field the model declares — not `type`', () => {
    /**
     * Second drift, found while sweeping. The model's field is
     * `resolutionType` (BoardResolution.js:97); the tool sent `type`. The route
     * spreads the body, so `type` was stored as a key nothing reads while
     * `resolutionType` stayed empty.
     */
    const keys = keysOf('create_board_resolution');
    expect(keys).toContain('resolutionType');
    expect(keys).not.toContain('type');
  });

  it('does not constrain resolutionType, because the model does not either', () => {
    // The mirror-image mistake: inventing an enum the API does not enforce
    // would reject values it accepts. Verified against the model.
    const modelSrc = readFileSync(join(REPO_ROOT, 'models/BoardResolution.js'), 'utf8');
    expect(modelSrc).toMatch(/resolutionType:\s*\{\s*type:\s*'string'\s*\}/);

    const schema = tool('create_board_resolution').inputSchema as z.ZodObject<z.ZodRawShape>;
    const field = schema.shape.resolutionType as z.ZodTypeAny;
    expect(field.safeParse('some_future_type').success).toBe(true);
  });
});

describe('#1587 the sibling board tools the issue asked about', () => {
  /**
   * The issue explicitly flagged: "worth checking whether the analogous
   * create_board_meeting/other MCP board tools have the same kind of enum
   * drift against their own backing models". Checked — results pinned here.
   */

  it('create_board_meeting’s status default matches its route default', () => {
    // This one was already CORRECT: 'scheduled' is exactly what
    // boardMeetingRoutes defaults to, and no model constrains it further.
    const routeDefault = readRouteDefault('boardMeetingRoutes.js', 'status');
    const parsed = parseEmpty('create_board_meeting');
    expect(parsed.status).toBe(routeDefault);
  });

  it('create_board_member sends no defaulted boardRole', () => {
    /**
     * `boardRole` is read by NOTHING in this codebase — grep finds it only in
     * this package. The route stores it via its body spread but every reader
     * uses `role`, defaulted to 'Director'.
     *
     * So the field is kept (it is stored, and harmless) but its `.default()`
     * is gone: stamping 'member' on every agent-created member writes a value
     * no reader consults, and a silent default is precisely the mechanism that
     * made the status enum a real defect rather than a docs nit.
     */
    const parsed = parseEmpty('create_board_member');
    expect(parsed.boardRole).toBeUndefined();
  });

  it('an explicit boardRole still round-trips', () => {
    // Removing the default must not remove the capability.
    const schema = tool('create_board_member').inputSchema as z.ZodTypeAny;
    const ok = schema.safeParse({
      firstName: 'A', lastName: 'B', email: 'a@b.test', boardRole: 'chair',
    });
    expect(ok.success).toBe(true);
    expect(ok.success && (ok.data as Record<string, unknown>).boardRole).toBe('chair');
  });
});

describe('#1587 ratchet: no board tool silently defaults a status', () => {
  /**
   * The generalisation. The specific five-value enum is fixed; what must not
   * recur is the SHAPE — a zod `.default()` on a status-like field, which
   * guarantees the tool never omits it and so permanently shadows the route's
   * own `|| default` fallback.
   *
   * Scoped to status fields rather than all defaults, because defaults on
   * things like `format: 'json'` or `exitType: 'acquisition'` are read
   * straight back by the caller and harmless.
   */
  it('no tool in this file defaults a status-like field', () => {
    const src = readFileSync(join(__dirname, '../../src/tools/board.ts'), 'utf8');
    const offenders: string[] = [];

    const re = /(\w*[Ss]tatus)\s*:\s*z\s*\n?\s*\.enum\(\[[^\]]+\]\)((?:\s*\.\w+\([^)]*\))*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      if (/\.default\(/.test(m[2] ?? '')) offenders.push(m[1]);
    }

    // create_board_meeting's status default is verified-correct above, so it is
    // allowed by name rather than by the rule — an explicit exception, so a NEW
    // defaulted status has to be justified the same way.
    expect(offenders.filter((f) => f !== 'status' || !src.includes("default('scheduled')")))
      .toEqual([]);
  });

  it('every board tool posts to a route that exists', () => {
    /**
     * #768's lesson, applied here: a mocked axios client answers whatever URL
     * it is handed, so a tool can call an endpoint that does not exist and no
     * unit test notices. Checked against the real route files.
     */
    const src = readFileSync(join(__dirname, '../../src/tools/board.ts'), 'utf8');
    const urls = [...src.matchAll(/'(\/api\/v1\/[a-z0-9\-/]+)'/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);

    const mounts = readFileSync(join(REPO_ROOT, 'app.js'), 'utf8');
    for (const url of urls) {
      // The mount prefix, e.g. /api/v1/board-resolutions
      const prefix = url.split('/').slice(0, 4).join('/');
      expect({ url, mounted: mounts.includes(`'${prefix}'`) })
        .toEqual({ url, mounted: true });
    }
  });
});
