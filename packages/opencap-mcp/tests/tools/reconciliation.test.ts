import { reconciliationTools } from '../../src/tools/reconciliation.js';
import { type AxiosInstance } from 'axios';
import { type ToolResult } from '../../src/types.js';

/**
 * Issue #767: MCP tools for capital reconciliation.
 *
 * Wraps #764's matching engine and #766's actions API so an agent can answer
 * things like "show financing transactions that haven't been reconciled" or
 * "find the OpenCap investment associated with this $250,000 deposit".
 *
 * THE RULE THIS FILE IS MOSTLY ABOUT:
 *
 *   "reconcile_capital_transaction (or any tool that creates/modifies a
 *    security) MUST require explicit user confirmation before executing ...
 *    No silent agent-driven capitalization changes."
 *
 * This is the third place that guarantee has to hold. #764's engine never
 * touches a capital record; #766 only lets a human decision link an existing
 * one. #767 is the riskiest of the three, because an LLM deciding on its own
 * that a $250k deposit "is probably" a given SAFE and calling confirm would be
 * exactly the silent agent-driven capitalization change the PRD forbids — and
 * unlike a UI click, nothing about a tool call is inherently a human act.
 *
 * There was no existing confirmation convention in this package (mercury's
 * send_payment has none), so one is introduced here and asserted below.
 */

function makeClient(overrides: Partial<AxiosInstance> = {}): AxiosInstance {
  return {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    ...overrides,
  } as unknown as AxiosInstance;
}

function firstText(result: ToolResult): string {
  const item = result.content[0];
  if (item.type !== 'text') throw new Error(`Expected text content, got ${item.type}`);
  return item.text;
}

const byName = (n: string) => reconciliationTools.find((t) => t.name === n)!;

const statusTool = byName('quickbooks_connection_status');
const syncTool = byName('sync_quickbooks');
const summaryTool = byName('get_capital_reconciliation_summary');
const listTool = byName('list_unreconciled_transactions');
const findTool = byName('find_capital_match');
const reconcileTool = byName('reconcile_capital_transaction');

describe('#767 all six tools from the spec exist and are registered', () => {
  const EXPECTED = [
    'quickbooks_connection_status',
    'sync_quickbooks',
    'get_capital_reconciliation_summary',
    'list_unreconciled_transactions',
    'find_capital_match',
    'reconcile_capital_transaction',
  ];

  it.each(EXPECTED)('%s is defined', (name) => {
    expect(byName(name)).toBeDefined();
  });

  it.each(EXPECTED)('%s is wired into the server tool list', (name) => {
    // A tool defined but never added to server.ts is a feature that silently
    // does not exist — the #1316 shape, in the MCP layer. ALL_TOOLS is not
    // exported, so this asserts against the source text rather than widening
    // the module's surface just for a test.
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '../../src/server.ts'), 'utf8'
    );
    expect(src).toContain('reconciliationTools');
    expect(reconciliationTools.find((t) => t.name === name)).toBeDefined();
  });

  it.each(EXPECTED)('%s has a non-trivial description', (name) => {
    // The description IS the interface for an LLM: it is how the model decides
    // whether this tool answers the question. A thin one makes the tool
    // unusable even when it works.
    expect(byName(name).description.length).toBeGreaterThan(60);
  });
});

describe('#768 every tool must call an endpoint that actually exists', () => {
  /**
   * Issue #768's self-review of #767 found `quickbooks_connection_status`
   * calling `/integrations/quickbooks/connection`, which DOES NOT EXIST — the
   * router serves only `/sync` and `/status`. The tool would have 404'd on
   * every call, and no test caught it because a mocked axios client answers
   * whatever URL it is handed.
   *
   * That is the generalisable trap: a mock client makes every URL look valid.
   * So this asserts each tool's URL against the REAL route files.
   */
  const fs = require('fs');
  const path = require('path');
  const repoRoot = path.join(__dirname, '../../../..');

  const toolSource = fs.readFileSync(
    path.join(__dirname, '../../src/tools/reconciliation.ts'), 'utf8'
  );
  const urls = Array.from(
    new Set((toolSource.match(/'\/api\/v1\/[a-z0-9/_-]+/g) || []).map((u: string) => u.slice(1)))
  );

  it('extracts the URLs it is going to check, so this cannot pass vacuously', () => {
    expect(urls.length).toBeGreaterThanOrEqual(4);
  });

  it.each(urls as string[])('%s is served by a real route', (url) => {
    if (url.startsWith('/api/v1/integrations/quickbooks')) {
      const src = fs.readFileSync(path.join(repoRoot, 'routes/v1/quickbooksRoutes.js'), 'utf8');
      const tail = url.replace('/api/v1/integrations/quickbooks', '') || '/';
      expect(src).toContain(`'${tail}'`);
      return;
    }
    if (url.startsWith('/api/v1/capital-reconciliation')) {
      const src = fs.readFileSync(path.join(repoRoot, 'routes/v1/capitalReconciliationRoutes.js'), 'utf8');
      const tail = url.replace('/api/v1/capital-reconciliation', '') || '/';
      expect(src).toContain(`'${tail}'`);
      return;
    }
    throw new Error(`No route file known for ${url} — add one to this check`);
  });
});

describe('#767 read tools', () => {
  it('quickbooks_connection_status reads the real status endpoint', async () => {
    const get = jest.fn().mockResolvedValue({ data: { connected: true, provider: 'quickbooks' } });
    const result = await statusTool.handler({}, makeClient({ get }));

    expect(get).toHaveBeenCalledWith('/api/v1/integrations/quickbooks/status');
    expect(firstText(result)).toContain('quickbooks');
  });

  it('get_capital_reconciliation_summary reads the summary endpoint', async () => {
    const get = jest.fn().mockResolvedValue({
      data: { success: true, data: { total: 5, REVIEW_REQUIRED: 2, reviewRequired: 2 } },
    });
    const result = await summaryTool.handler({}, makeClient({ get }));

    expect(get).toHaveBeenCalledWith('/api/v1/capital-reconciliation/summary');
    expect(firstText(result)).toContain('REVIEW_REQUIRED');
  });

  it('list_unreconciled_transactions filters to the states a human must act on', async () => {
    // "Show financing transactions that haven't been reconciled" must not
    // return RECONCILED or IGNORED rows — those are settled, and including
    // them would make the agent report resolved work as outstanding.
    const get = jest.fn().mockResolvedValue({ data: { success: true, data: [] } });
    await listTool.handler({}, makeClient({ get }));

    const url = String(get.mock.calls[0][0]);
    expect(url).toContain('/api/v1/capital-reconciliation');
    expect(url).toMatch(/REVIEW_REQUIRED|UNMATCHED|status=/);
  });

  it('list_unreconciled_transactions honours an explicit status', async () => {
    const get = jest.fn().mockResolvedValue({ data: { success: true, data: [] } });
    await listTool.handler({ status: 'UNMATCHED' }, makeClient({ get }));

    expect(String(get.mock.calls[0][0])).toContain('UNMATCHED');
  });

  it('find_capital_match surfaces the engine\'s reasoning, not just a score', async () => {
    // "Find the OpenCap investment associated with this $250,000 deposit."
    // #764 stores matchSignals precisely so a sub-HIGH suggestion is
    // reviewable; a tool that returned a bare number would strip the only
    // thing that makes it checkable.
    const get = jest.fn().mockResolvedValue({
      data: {
        success: true,
        data: [{
          reconciliationId: 'rec_1',
          accountingTransactionId: 'acctx_1',
          capitalRecordType: 'safe',
          capitalRecordId: 'safe_1',
          confidenceScore: 0.72,
          status: 'REVIEW_REQUIRED',
          // The real shape #764 writes: it always includes
          // transactionAmount/transactionCounterparty (service line 171), which
          // is what this tool filters on. My first fixture omitted them and the
          // filter correctly matched nothing — a fixture bug, not a tool bug.
          matchSignals: {
            amount: 'exact', entity: 'approx', date: 'exact',
            transactionAmount: 250000, candidateAmount: 250000,
            transactionCounterparty: 'Acme Ventures', candidateEntityName: 'Acme Ventures LLC',
          },
        }],
      },
    });

    const result = await findTool.handler({ amount: 250000 }, makeClient({ get }));
    const text = firstText(result);

    expect(text).toContain('matchSignals');
    expect(text).toContain('0.72');
  });

  it('returns nothing rather than a wrong row when signals lack the amount', async () => {
    // Defensive: a legacy row written before #764's signals existed has no
    // transactionAmount. Matching it anyway would hand the agent a candidate
    // the filter never actually verified.
    const get = jest.fn().mockResolvedValue({
      data: { success: true, data: [{ reconciliationId: 'rec_old', matchSignals: {} }] },
    });

    const result = await findTool.handler({ amount: 250000 }, makeClient({ get }));
    expect(firstText(result)).toContain('"total": 0');
  });

  it('matches on counterparty alone when no amount is given', async () => {
    const get = jest.fn().mockResolvedValue({
      data: { success: true, data: [{
        reconciliationId: 'rec_1',
        matchSignals: { transactionCounterparty: 'Acme Ventures', transactionAmount: 250000 },
      }] },
    });

    const result = await findTool.handler({ counterparty: 'Acme' }, makeClient({ get }));
    expect(firstText(result)).toContain('rec_1');
  });
});

describe('#767 sync is a write and must be confirmed', () => {
  it('refuses to sync without confirm: true', async () => {
    const post = jest.fn();
    const result = await syncTool.handler({}, makeClient({ post }));

    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toMatch(/confirm/i);
  });

  it('syncs when confirmed', async () => {
    const post = jest.fn().mockResolvedValue({ data: { synced: 12 } });
    await syncTool.handler({ confirm: true }, makeClient({ post }));

    expect(post).toHaveBeenCalled();
  });
});

describe('#767 reconcile_capital_transaction — NO silent capitalization changes', () => {
  // The rule the issue states in capitals. Every one of these asserts the
  // request was NOT sent, not merely that the response said no: a tool that
  // warns and acts anyway is worse than one that just acts.
  it('refuses without confirm: true', async () => {
    const post = jest.fn();
    const result = await reconcileTool.handler(
      { reconciliationId: 'rec_1', action: 'confirm' },
      makeClient({ post })
    );

    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toMatch(/confirm/i);
  });

  it('refuses with confirm: false', async () => {
    const post = jest.fn();
    await reconcileTool.handler(
      { reconciliationId: 'rec_1', action: 'confirm', confirm: false },
      makeClient({ post })
    );

    expect(post).not.toHaveBeenCalled();
  });

  it('refuses every action without confirmation, not just the confirm verb', async () => {
    // reject/ignore/link all write to the audit trail on a cap-table record.
    // Gating only `confirm` would let an agent silently mark real financing
    // as IGNORED, which removes it from the human queue entirely — arguably
    // worse than a wrong link, because nobody is prompted to look again.
    for (const action of ['confirm', 'reject', 'ignore', 'link'] as const) {
      const post = jest.fn();
      // eslint-disable-next-line no-await-in-loop
      await reconcileTool.handler(
        { reconciliationId: 'rec_1', action, capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
        makeClient({ post })
      );
      expect(post).not.toHaveBeenCalled();
    }
  });

  it('tells the caller exactly what it would do, so a human can approve it', async () => {
    // A refusal that does not say what was going to happen cannot be approved
    // intelligently — the user would be consenting to an unnamed action.
    const result = await reconcileTool.handler(
      { reconciliationId: 'rec_1', action: 'ignore' },
      makeClient({ post: jest.fn() })
    );
    const text = firstText(result);

    expect(text).toContain('rec_1');
    expect(text).toMatch(/ignore/i);
  });

  it('executes the right endpoint once confirmed', async () => {
    for (const action of ['confirm', 'reject', 'ignore'] as const) {
      const post = jest.fn().mockResolvedValue({ data: { success: true } });
      // eslint-disable-next-line no-await-in-loop
      await reconcileTool.handler(
        { reconciliationId: 'rec_1', action, confirm: true },
        makeClient({ post })
      );

      expect(post).toHaveBeenCalledWith(
        `/api/v1/capital-reconciliation/rec_1/${action}`,
        expect.anything()
      );
    }
  });

  it('passes a manual link through with its record reference', async () => {
    const post = jest.fn().mockResolvedValue({ data: { success: true } });
    await reconcileTool.handler(
      {
        reconciliationId: 'rec_1',
        action: 'link',
        capitalRecordType: 'safe',
        capitalRecordId: 'safe_1',
        confirm: true,
      },
      makeClient({ post })
    );

    const [url, body] = post.mock.calls[0];
    expect(url).toBe('/api/v1/capital-reconciliation/rec_1/link');
    expect(body).toMatchObject({ capitalRecordType: 'safe', capitalRecordId: 'safe_1' });
  });

  it('requires a record reference for link, even when confirmed', async () => {
    const post = jest.fn();
    const result = await reconcileTool.handler(
      { reconciliationId: 'rec_1', action: 'link', confirm: true },
      makeClient({ post })
    );

    expect(post).not.toHaveBeenCalled();
    expect(firstText(result)).toMatch(/capitalRecord/i);
  });

  it('never sends matchedBy, even if the model supplies one', async () => {
    // #766 takes the actor from the token. An agent-supplied actor would be a
    // forged attribution on a cap-table decision, and the schema must not give
    // the model a field that invites it.
    const post = jest.fn().mockResolvedValue({ data: { success: true } });
    await reconcileTool.handler(
      { reconciliationId: 'rec_1', action: 'confirm', confirm: true, notes: 'ok' } as never,
      makeClient({ post })
    );

    expect(JSON.stringify(post.mock.calls[0][1])).not.toContain('matchedBy');
  });
});

describe('#767 the confirmation gate is visible in the schema and description', () => {
  // An LLM only knows a gate exists if the tool says so. A `confirm` flag the
  // description never mentions gets discovered by trial and error — i.e. by
  // the model calling it once without confirmation, which is the thing being
  // prevented.
  it.each(['sync_quickbooks', 'reconcile_capital_transaction'])(
    '%s documents the confirmation requirement',
    (name) => {
      expect(byName(name).description.toLowerCase()).toContain('confirm');
    }
  );

  it.each(['sync_quickbooks', 'reconcile_capital_transaction'])(
    '%s has confirm in its input schema',
    (name) => {
      const shape = (byName(name).inputSchema as never as { shape: Record<string, unknown> }).shape;
      expect(Object.keys(shape)).toContain('confirm');
    }
  );

  it('read tools do NOT require confirmation', () => {
    // Gating reads would make the tools unusable for the natural-language
    // questions the issue lists, and reads cannot change capitalization.
    for (const name of [
      'quickbooks_connection_status',
      'get_capital_reconciliation_summary',
      'list_unreconciled_transactions',
      'find_capital_match',
    ]) {
      const shape = (byName(name).inputSchema as never as { shape: Record<string, unknown> }).shape;
      expect(Object.keys(shape)).not.toContain('confirm');
    }
  });
});
