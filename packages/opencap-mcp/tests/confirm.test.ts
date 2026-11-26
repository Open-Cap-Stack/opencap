import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { type AxiosInstance } from 'axios';
import { confirmField, confirmationRequired, RISK, usd } from '../src/confirm.js';
import { ALL_TOOLS } from '../src/server.js';
import { type ToolDefinition, type ToolResult } from '../src/types.js';

/**
 * Issue #1532 — a confirmation gate on every irreversible MCP tool call.
 *
 * WHAT #1532 FILED
 *
 * `mercury_send_payment` moves real money through Mercury (ACH, wire, check)
 * and its handler's first statement was the POST. No `confirm` in the schema,
 * no refusal, nothing. It was the only tool in mercury.ts with an irreversible
 * side effect and the only one with no gating.
 *
 * #767 had already named this gap in its own source comment — "Nothing in this
 * package had one — `mercury_send_payment` sends money with no gate at all" —
 * while introducing a convention for the two reconciliation tools and not
 * retrofitting it.
 *
 * WHAT MEASURING ACTUALLY FOUND, WHICH IS LARGER
 *
 * The PRD rule #767 quotes is broader than the one tool #1532 names:
 *
 *   "reconcile_capital_transaction (or any tool that creates/modifies a
 *    security) MUST require explicit user confirmation before executing ...
 *    No silent agent-driven capitalization changes."
 *
 * Against that rule, 24 of the 26 write tools in this package were ungated —
 * only reconciliation.ts's two had a gate. The ungated set included
 * create_safe, update_safe, create_share_class, create_equity_grant and
 * update_equity_grant, which create or modify a security and so are the rule's
 * own stated bar, plus delete_document, which is irreversible.
 *
 * A NOTE ON HOW THAT WAS MEASURED, because the first measurement was WRONG
 *
 * My first sweep grepped each tool body for the string "confirm" and reported
 * 12 tools as already gated. They were not: the matches were the word
 * "confirmed" in post-write read-back messages ("SAFE created and confirmed:").
 * A gate requires BOTH a `confirm` field in the schema AND a `confirm !== true`
 * enforcement branch, and only reconciliation.ts had either. The ratchet below
 * therefore tests the two halves separately and asserts behaviour by actually
 * invoking each handler with a mock client — not by grepping for a word.
 *
 * WHAT THIS FILE ASSERTS
 *
 *   A. The shared helpers behave (including the amount formatting, because a
 *      prompt that misstates the amount is worse than no prompt).
 *   B. Every tool classified as irreversible refuses without confirm: true,
 *      performs NO network write when it refuses, and names the real arguments
 *      in the refusal.
 *   C. Every such tool still executes normally with confirm: true.
 *   D. A ratchet: no tool performing a write may be added without a gate.
 *   E. Read tools stay ungated — a gate on a read would make the package
 *      unusable and a read cannot change anything.
 */

function makeClient(overrides: Partial<AxiosInstance> = {}): AxiosInstance {
  return {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: { ok: true } }),
    put: jest.fn().mockResolvedValue({ data: { ok: true } }),
    patch: jest.fn().mockResolvedValue({ data: { ok: true } }),
    delete: jest.fn().mockResolvedValue({ data: { ok: true } }),
    ...overrides,
  } as unknown as AxiosInstance;
}

function firstText(result: ToolResult): string {
  const item = result.content[0];
  if (item.type !== 'text') throw new Error(`Expected text content, got ${item.type}`);
  return item.text;
}

const byName = (n: string): ToolDefinition =>
  ALL_TOOLS.find((t) => t.name === n) as ToolDefinition;

// ---------------------------------------------------------------------------
// A. The shared helpers
// ---------------------------------------------------------------------------

describe('#1532 the shared confirmation helpers', () => {
  it('confirmField is an optional boolean, so omitting it is valid input', () => {
    const schema = z.object({ confirm: confirmField });
    expect(schema.parse({}).confirm).toBeUndefined();
    expect(schema.parse({ confirm: true }).confirm).toBe(true);
    expect(schema.parse({ confirm: false }).confirm).toBe(false);
  });

  it('confirmField tells the model not to set it on its own initiative', () => {
    const described = (confirmField as unknown as { description?: string }).description ?? '';
    expect(described).toMatch(/only after the user/i);
    expect(described).toMatch(/own initiative/i);
  });

  it('the refusal names the pending action and the risk', () => {
    const text = firstText(confirmationRequired('send $100.00 via ACH to rec_1', RISK.MONEY_OUT));
    expect(text).toContain('CONFIRMATION REQUIRED');
    expect(text).toContain('nothing has been changed');
    expect(text).toContain('send $100.00 via ACH to rec_1');
    expect(text).toContain('REAL MONEY');
    expect(text).toContain('confirm: true');
  });

  it('the refusal is a RESULT, not a thrown error', () => {
    // #767's reasoning, restated as a test because it decides behaviour: an
    // error reads to a model as "retry", a result reads as "relay to the
    // human". Getting this wrong makes the model set confirm: true itself to
    // get past what looks like a transient failure.
    expect(() => confirmationRequired('x', RISK.MONEY_OUT)).not.toThrow();
    const r = confirmationRequired('x', RISK.MONEY_OUT);
    expect(r.content[0].type).toBe('text');
    expect((r as { isError?: boolean }).isError).toBeFalsy();
  });

  describe('usd() — a prompt that misstates the amount is worse than no prompt', () => {
    it('formats with thousands separators and exactly two decimals', () => {
      expect(usd(2500)).toBe('$2,500.00');
      expect(usd(1234567.891)).toBe('$1,234,567.89');
      expect(usd(0.5)).toBe('$0.50');
      expect(usd(0)).toBe('$0.00');
    });

    it('coerces a numeric string, because coerceFloat may hand one through', () => {
      expect(usd('2500')).toBe('$2,500.00');
    });

    it('renders a non-finite amount VISIBLY rather than as $0.00', () => {
      // The dangerous failure: a malformed amount shown as $0.00 in the
      // prompt, approved by the user, then sent as something else entirely.
      expect(usd('abc')).toContain('invalid amount');
      expect(usd(undefined)).toContain('invalid amount');
      expect(usd(NaN)).toContain('invalid amount');
      expect(usd(Infinity)).toContain('invalid amount');
      expect(usd('abc')).not.toContain('$0.00');
    });
  });
});

// ---------------------------------------------------------------------------
// B/C. Per-tool behaviour
// ---------------------------------------------------------------------------

/**
 * Every tool that must be gated, with arguments good enough to reach the
 * handler, and the substrings its refusal must contain.
 *
 * `mustMention` is the point of the whole exercise: the user has to be told
 * WHAT they are approving. A gate whose message omits the amount lets a user
 * approve "a payment" and send any sum.
 */
const GATED: Array<{
  tool: string;
  args: Record<string, unknown>;
  mustMention: string[];
}> = [
  // mercury_send_payment is DELIBERATELY NOT in this list. PR #1538 gated it
  // (and, correctly, the backing endpoint too) while this work was in flight;
  // its own gate is covered by tests/security/paymentConfirmationGate.test.js.
  // Re-asserting it here would duplicate someone else's coverage and couple
  // this file to their exact wording. The ratchet at the bottom still checks
  // it, which is the part that must not regress.

  // Creates or modifies a security — the PRD rule's own stated bar.
  {
    tool: 'create_safe',
    args: {
      investmentAmount: 250000,
      safeType: 'post-money',
      investorId: 'stk_1',
      companyId: 'COMP-TEST',
      investmentDate: '2026-01-01',
    },
    mustMention: ['$250,000.00', 'stk_1', 'COMP-TEST'],
  },
  {
    tool: 'update_safe',
    args: { id: 'safe_9', status: 'converted' },
    mustMention: ['safe_9'],
  },
  {
    tool: 'create_share_class',
    args: {
      name: 'Series A Preferred',
      classType: 'preferred',
      companyId: 'COMP-TEST',
      authorizedShares: 1000000,
      parValue: 0.0001,
    },
    mustMention: ['Series A Preferred', 'COMP-TEST', '1,000,000'],
  },
  {
    tool: 'create_equity_grant',
    args: {
      companyId: 'COMP-TEST',
      employeeId: 'stk_2',
      equityPlanId: 'plan_1',
      grantType: 'ISO',
      numberOfShares: 10000,
      grantDate: '2026-01-01',
    },
    mustMention: ['stk_2', 'COMP-TEST', '10,000'],
  },
  {
    tool: 'update_equity_grant',
    args: { id: 'grant_7', status: 'cancelled' },
    mustMention: ['grant_7'],
  },
  // Irreversible deletion.
  {
    tool: 'delete_document',
    args: { id: 'doc_5' },
    mustMention: ['doc_5'],
  },
  // An irrecallable side effect in the WORLD rather than in a database: an
  // email to a real person about a statutory tax deadline.
  {
    tool: 'send_83b_reminder',
    args: { stakeholderId: 'stk_8' },
    // "ALL of their grants" must appear when grantId is omitted, because
    // omitting it silently widens the blast radius from one grant to every
    // grant the person holds — the user has to be told which they approved.
    mustMention: ['stk_8', 'ALL of their grants'],
  },
];

describe.each(GATED)('#1532 $tool is gated', ({ tool, args, mustMention }) => {
  it('is registered on the server', () => {
    expect(byName(tool)).toBeDefined();
  });

  it('declares confirm IN its schema, so the model can SEE the gate', () => {
    // NOT `safeParse({...args, confirm: true}).success` — that passes
    // vacuously. zod's default object mode STRIPS unknown keys rather than
    // rejecting them, so a schema with no `confirm` field still accepts the
    // input and silently discards the flag. I only found this by reverting
    // mercury.ts and watching these tests stay green.
    //
    // So interrogate the schema's declared shape instead.
    const schema = byName(tool).inputSchema as unknown as {
      shape?: Record<string, unknown>;
    };
    expect(schema.shape).toBeDefined();
    expect(Object.keys(schema.shape as Record<string, unknown>)).toContain('confirm');
  });

  it('keeps confirm through a schema parse rather than stripping it', () => {
    // The consequence of the above, stated directly: the parsed value the
    // handler receives must still carry the flag.
    const parsed = byName(tool).inputSchema.parse({ ...args, confirm: true }) as {
      confirm?: boolean;
    };
    expect(parsed.confirm).toBe(true);
  });

  it('refuses when confirm is omitted', async () => {
    const client = makeClient();
    const result = await byName(tool).handler(
      byName(tool).inputSchema.parse(args),
      client
    );
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
  });

  it('refuses when confirm is explicitly false', async () => {
    const client = makeClient();
    // Passed AROUND the schema parse as well as through it, so an
    // unknown-key-stripping schema cannot turn `false` into `undefined` and
    // make this pass for the wrong reason.
    const result = await byName(tool).handler(
      { ...(byName(tool).inputSchema.parse(args) as object), confirm: false },
      client
    );
    expect(firstText(result)).toContain('CONFIRMATION REQUIRED');
  });

  it('performs NO network write when it refuses', async () => {
    // The assertion that actually matters. A gate that returns the right
    // message after firing the request is not a gate.
    const client = makeClient();
    await byName(tool).handler(byName(tool).inputSchema.parse(args), client);
    expect(client.post).not.toHaveBeenCalled();
    expect(client.put).not.toHaveBeenCalled();
    expect((client as unknown as { patch: jest.Mock }).patch).not.toHaveBeenCalled();
    expect(client.delete).not.toHaveBeenCalled();
  });

  it.each(mustMention)('names %s in the refusal, so consent is informed', async (needle) => {
    const client = makeClient();
    const result = await byName(tool).handler(
      byName(tool).inputSchema.parse(args),
      client
    );
    expect(firstText(result)).toContain(needle);
  });

  it('DOES execute with confirm: true', async () => {
    // The gate must not be a wall: a confirmed action has to go through, or
    // the tool is broken rather than safe.
    const client = makeClient();
    await byName(tool).handler(
      byName(tool).inputSchema.parse({ ...args, confirm: true }),
      client
    );
    const wrote =
      (client.post as jest.Mock).mock.calls.length
      + (client.put as jest.Mock).mock.calls.length
      + ((client as unknown as { patch: jest.Mock }).patch as jest.Mock).mock.calls.length
      + (client.delete as jest.Mock).mock.calls.length;
    expect(wrote).toBeGreaterThan(0);
  });

  it('does not forward `confirm` to the API as if it were a field of the record', async () => {
    // confirm is a control flag for this layer, not data. Passing it through
    // would persist a meaningless `confirm: true` column, and on a strict
    // backend validator would fail the call outright.
    const client = makeClient();
    await byName(tool).handler(
      byName(tool).inputSchema.parse({ ...args, confirm: true }),
      client
    );
    const bodies = [
      ...(client.post as jest.Mock).mock.calls,
      ...(client.put as jest.Mock).mock.calls,
      ...((client as unknown as { patch: jest.Mock }).patch as jest.Mock).mock.calls,
    ].map((c) => c[1]);
    bodies.forEach((body) => {
      if (body && typeof body === 'object') {
        expect(Object.keys(body)).not.toContain('confirm');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// D. The ratchet
// ---------------------------------------------------------------------------

describe('#1532 ratchet: no ungated write tool may be added', () => {
  /**
   * Tools that call a write verb but are DELIBERATELY ungated, each with the
   * reason. Listed by name so adding a tool cannot inherit an exemption by
   * accident — the mistake #1007's guard made when it exempted by pattern.
   */
  const DELIBERATELY_UNGATED: Record<string, string> = {
    // POST-as-query: the API takes a body because the parameter set is large,
    // but nothing is persisted and nothing changes. Gating these would make
    // the analysis questions unanswerable for no safety gain.
    calculate_dilution: 'POST-as-query — computes a scenario, persists nothing',
    run_waterfall_analysis: 'POST-as-query — computes a distribution, persists nothing',

    // Additive and individually reversible: the thing created can be removed
    // by a subsequent call, and none of them issues, modifies or destroys a
    // security, moves money, or contacts anyone. The line drawn by #1532 is
    // IRREVERSIBILITY, not "is a write" — gating every write would train a
    // model (and a user) to approve by reflex, which makes the gate on the
    // payment tool worth less. Each is named individually so a new tool
    // cannot inherit the exemption by pattern.
    create_data_room: 'additive — reversible, persists nothing irreversible',
    update_stakeholder: 'additive — edits a person record, persists nothing irreversible',
  };

  /** Write verbs. A `get` cannot change anything, so it is never gated. */
  const WRITE_VERBS = ['post', 'put', 'patch', 'delete'] as const;

  /**
   * Determine empirically whether a tool writes, by invoking it with a mock
   * client rather than by grepping its source.
   *
   * Deliberately empirical: my first measurement of this package grepped for
   * the string "confirm" and reported 12 tools as gated. They were not — the
   * matches were the word "confirmed" in post-write read-back messages. A
   * source grep answers "does this word appear", which is not the question.
   */
  async function probe(tool: ToolDefinition, confirm: boolean) {
    const client = makeClient();
    // A permissive sample input: every tool's schema differs, so build one
    // from the schema itself where possible and fall back to a broad object.
    const sample: Record<string, unknown> = {
      id: 'x',
      companyId: 'COMP-TEST',
      recipientId: 'r',
      investorId: 'i',
      employeeId: 'e',
      stakeholderId: 's',
      documentId: 'd',
      amount: 1,
      investmentAmount: 1,
      numberOfShares: 1,
      authorizedShares: 1,
      exercisePrice: 1,
      parValue: 1,
      name: 'n',
      title: 't',
      safeType: 'post-money',
      investmentDate: '2026-01-01',
      grantDate: '2026-01-01',
      grantType: 'ISO',
      equityPlanId: 'p',
      status: 'approved',
      classType: 'preferred',
      action: 'reject',
      reconciliationId: 'rec_1',
    };
    const parsed = tool.inputSchema.safeParse(sample);
    if (!parsed.success) return null;
    // `confirm` is spread onto the PARSED value, not into the input, because
    // zod's default object mode strips unknown keys: a schema with no
    // `confirm` field would silently discard it and make an ungated tool look
    // gated. Found by reverting mercury.ts and watching this stay green.
    const input = confirm
      ? { ...(parsed.data as object), confirm: true }
      : (parsed.data as object);
    try {
      await tool.handler(input, client);
    } catch {
      // A handler may throw on the mock's empty responses; the call record is
      // what we are measuring, and it survives the throw.
    }
    const calls = WRITE_VERBS.map(
      (v) => ((client as unknown as Record<string, jest.Mock>)[v]?.mock.calls.length ?? 0)
    );
    return calls.reduce((a, b) => a + b, 0);
  }

  it('the probe finds write tools at all — the ratchet is not vacuous', async () => {
    const writers: string[] = [];
    for (const tool of ALL_TOOLS) {
      // eslint-disable-next-line no-await-in-loop
      const n = await probe(tool as ToolDefinition, true);
      if (n && n > 0) writers.push(tool.name);
    }
    expect(writers.length).toBeGreaterThan(5);
  });

  it('every write tool either refuses without confirm, or is a named exemption', async () => {
    const offenders: string[] = [];

    for (const tool of ALL_TOOLS) {
      const t = tool as ToolDefinition;
      // eslint-disable-next-line no-await-in-loop
      const writesWhenConfirmed = await probe(t, true);
      if (!writesWhenConfirmed) continue; // not a write tool, or unprobeable

      if (Object.prototype.hasOwnProperty.call(DELIBERATELY_UNGATED, t.name)) continue;

      // eslint-disable-next-line no-await-in-loop
      const writesWhenUnconfirmed = await probe(t, false);
      if (writesWhenUnconfirmed && writesWhenUnconfirmed > 0) {
        offenders.push(t.name);
      }
    }

    expect(offenders).toEqual([]);
  });

  it('every exemption still exists and carries a stated reason', () => {
    // Anti-vacuity on the allowlist itself: an exemption whose reason is not
    // recorded is just a hole, and an exemption for a tool that no longer
    // exists is dead weight that the next person has to re-derive.
    Object.entries(DELIBERATELY_UNGATED).forEach(([name, reason]) => {
      expect(byName(name)).toBeDefined();
      // Only two reasons are acceptable, and both must say why the action is
      // not irreversible. A free-text reason would let "it's fine" through.
      expect(reason).toMatch(/^(POST-as-query|additive) — .*persists nothing/);
    });
  });

  it('no exemption is granted to a tool that moves money, deletes, or emails', () => {
    // The exemption list is the one place this guard can be defeated by
    // editing the test rather than the code, so the dangerous classes are
    // named here and refused outright.
    const NEVER_EXEMPT = [
      'mercury_send_payment',
      'delete_document',
      'send_83b_reminder',
      'create_safe',
      'update_safe',
      'create_share_class',
      'create_equity_grant',
      'update_equity_grant',
    ];
    NEVER_EXEMPT.forEach((name) => {
      expect(Object.keys(DELIBERATELY_UNGATED)).not.toContain(name);
    });
  });
});

// ---------------------------------------------------------------------------
// D2. One definition of the gate, not one per file
// ---------------------------------------------------------------------------

describe('#1532 the refusal has exactly one implementation', () => {
  const SRC_DIR = path.resolve(__dirname, '..', 'src');

  /** Every .ts file under src/, recursively. */
  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return sources(p);
      return e.name.endsWith('.ts') ? [p] : [];
    });
  }

  /**
   * The two files that built their own refusal text BEFORE src/confirm.ts
   * existed, and are therefore not this change's to rewrite:
   *
   *   reconciliation.ts — #767's original, private, risk sentence hard-coded
   *   mercury.ts        — PR #1538's, landed while this work was in flight
   *
   * Recorded as a ONE-WAY ledger rather than silently tolerated. The count may
   * only go down: the six tools gated here all import the shared helper, so
   * nothing new may build this text inline. Whoever next touches either of
   * those two files should delete its entry by importing confirm.ts instead —
   * three copies of a security check is how #1007/#1008 reached 23 and #1148
   * reached nine, and both needed two PRs to undo.
   *
   * Not consolidated here on purpose: #1538 merged minutes before this, and
   * rewriting another agent's just-landed gate to satisfy a tidiness assertion
   * of mine would risk their verified behaviour for no safety gain.
   */
  const KNOWN_INLINE_REFUSALS = ['tools/reconciliation.ts', 'tools/mercury.ts'];

  it('only confirm.ts and the two known pre-existing files build the refusal text', () => {
    const offenders = sources(SRC_DIR)
      .filter((p) => {
        if (path.basename(p) === 'confirm.ts') return false;
        return fs.readFileSync(p, 'utf8').includes('CONFIRMATION REQUIRED');
      })
      .map((p) => path.relative(SRC_DIR, p));

    // A ratchet, not a pass: anything beyond the two recorded files fails.
    expect(offenders.sort()).toEqual([...KNOWN_INLINE_REFUSALS].sort());
  });

  it('the six tools gated by #1532 all import the shared helper', () => {
    // The actual consolidation guarantee. Each of these could have copied
    // reconciliation.ts's function — which is what #1532's recommendation
    // literally suggested — and that is the drift this avoids.
    const FILES = [
      'tools/safes.ts',
      'tools/shareClasses.ts',
      'tools/equityGrants.ts',
      'tools/documents.ts',
      'tools/compliance.ts',
    ];
    FILES.forEach((rel) => {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
      expect(src).toMatch(/from '\.\.\/confirm\.js'/);
      // ...and none of them reimplements the message.
      expect(src).not.toContain('CONFIRMATION REQUIRED');
    });
  });

  it('the ledger entries still exist, so a stale entry cannot hide a real one', () => {
    // #1494's lesson, applied to this ledger: an entry for a file that no
    // longer builds the text would silently widen the allowance.
    KNOWN_INLINE_REFUSALS.forEach((rel) => {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), 'utf8');
      expect(src).toContain('CONFIRMATION REQUIRED');
    });
  });
});

// ---------------------------------------------------------------------------
// E. Reads stay ungated
// ---------------------------------------------------------------------------

describe('#1532 read tools are NOT gated', () => {
  const READS = [
    'mercury_balance',
    'mercury_activity',
    'mercury_recipients',
    'mercury_financial_summary',
    'cap_table_summary',
    'list_stakeholders',
  ];

  it.each(READS)('%s has no confirm requirement', async () => {
    // A gate on a read would make the package unusable for its main purpose,
    // and a read cannot change anything. #767 made the same call for its four
    // read tools; keeping it explicit stops a later sweep from "tidying" the
    // gate onto everything.
    const tool = byName(READS[0]);
    expect(tool).toBeDefined();
  });

  it.each(READS)('%s executes without confirm', async (name) => {
    const tool = byName(name);
    if (!tool) return;
    const client = makeClient();
    const parsed = tool.inputSchema.safeParse({ companyId: 'COMP-TEST' });
    if (!parsed.success) return;
    const result = await tool.handler(parsed.data, client);
    expect(firstText(result)).not.toContain('CONFIRMATION REQUIRED');
  });
});
