/**
 * update_safe's two-write sequence must not report a half-applied change as
 * "nothing happened" (#1582)
 *
 * WHY THIS EXISTS
 *
 * update_safe can make TWO sequential writes to the real backend:
 *
 *     if (status)            await client.patch(`/safes/${id}/status`, …)
 *     if (hasNonStatusFields) await client.put(`/safes/${id}`, rest)
 *
 * with no transaction and no rollback. Only the final re-fetch was wrapped in
 * try/catch, and that catch handles a failure to CONFIRM, not a failure of
 * either write.
 *
 * So when the status PATCH succeeded and the field PUT then threw, the error
 * propagated uncaught to server.ts's top-level handler, which returned a plain
 * `Tool error: …`. That reads exactly like "nothing happened" — while the
 * SAFE's status had genuinely changed on the backend a moment earlier.
 *
 * WHY IT MATTERS ON THIS TOOL SPECIFICALLY
 *
 * The concrete case from #1582: a model calls update_safe with
 * { status: 'converted', convertedShareClassId: 'sc_123', convertedShares: 50000 }.
 * If the second write fails — say sc_123 does not exist and backend validation
 * rejects it — the SAFE is left `status: 'converted'` with NO conversion share
 * class and NO share count. That is worse than either a clean success or a
 * clean failure, and the user who approved "convert this SAFE into 50,000
 * shares" is told only that it errored.
 *
 * WHAT THIS IS NOT
 *
 * Not a gap in #1532's confirmation gate, which is sound and is pinned below.
 * The gate correctly refuses BEFORE either write — its own comment explains
 * that refusing between them would leave a half-applied change, and it gets
 * that right. This is about what happens AFTER confirmation is granted.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * The failure cases assert the message NAMES the completed write and the
 * specific failure, not merely that `isError` is set — a generic error would
 * satisfy a flag-only check while telling the user nothing. Paired with
 * positive controls: both writes succeeding must still report success, and a
 * FIRST-write failure must still report plainly that nothing was applied,
 * since that case genuinely is a clean no-op.
 */

import { safeTools } from '../../src/tools/safes.js';
import { type AxiosInstance } from 'axios';
import { type ToolResult } from '../../src/types.js';

function makeClient(overrides: Partial<AxiosInstance> = {}): AxiosInstance {
  return {
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    ...overrides,
  } as unknown as AxiosInstance;
}

function firstText(result: ToolResult): string {
  const item = result.content[0];
  if (item.type !== 'text') throw new Error(`Expected text content, got ${item.type}`);
  return item.text;
}

const updateTool = safeTools.find((t) => t.name === 'update_safe')!;

const CONVERSION = {
  id: 'SAFE-1',
  confirm: true,
  status: 'converted',
  convertedShareClassId: 'sc_123',
  convertedShares: 50000,
};

describe('#1582 the tool under test exists and makes two writes', () => {
  it('is registered, so these cases are not vacuous', () => {
    expect(updateTool).toBeDefined();
    expect(updateTool.name).toBe('update_safe');
  });

  it('issues BOTH a status PATCH and a field PUT for a combined call', async () => {
    // The precondition for the whole issue. If this ever becomes one atomic
    // write, the partial-failure cases below stop being reachable and should
    // be revisited rather than left passing for the wrong reason.
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockResolvedValue({ data: {} });
    const get = jest.fn().mockResolvedValue({ data: { safeId: 'SAFE-1', status: 'converted' } });

    await updateTool.handler(CONVERSION, makeClient({ patch, put, get }));

    expect(patch).toHaveBeenCalledWith('/api/v1/safes/SAFE-1/status', {
      status: 'converted',
      reason: undefined,
    });
    expect(put).toHaveBeenCalledWith('/api/v1/safes/SAFE-1', {
      convertedShareClassId: 'sc_123',
      convertedShares: 50000,
    });
  });
});

describe('#1582 a failed SECOND write reports the half-applied state', () => {
  it('says the status WAS changed, and names the failure', async () => {
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockRejectedValue(new Error('share class sc_123 not found'));
    const get = jest.fn();

    const result = await updateTool.handler(CONVERSION, makeClient({ patch, put, get }));
    const text = firstText(result);

    // The decisive assertions: not merely "an error", but an accurate account.
    expect(result.isError).toBe(true);
    expect(text).toMatch(/converted/i);              // the status that landed
    expect(text).toMatch(/sc_123 not found/);        // why the rest did not
    // And it must not read as a clean no-op.
    expect(text).not.toMatch(/no changes/i);
  });

  it('tells the user the record needs checking, rather than leaving them guessing', async () => {
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockRejectedValue(new Error('backend 500'));

    const result = await updateTool.handler(CONVERSION, makeClient({ patch, put }));
    const text = firstText(result);

    // Actionable, per #1582's own suggested shape: the user approved a
    // conversion and needs to know the record may be mid-flight.
    expect(text).toMatch(/get_safe|verify|review/i);
  });

  it('does not claim the update was confirmed', async () => {
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockRejectedValue(new Error('nope'));

    const text = firstText(await updateTool.handler(CONVERSION, makeClient({ patch, put })));

    // The success path says "updated and confirmed"; a partial failure must
    // not borrow that language.
    expect(text).not.toMatch(/updated and confirmed/i);
  });
});

describe('#1582 a failed FIRST write is a clean no-op and says so', () => {
  it('reports the failure without claiming anything was applied', async () => {
    const patch = jest.fn().mockRejectedValue(new Error('invalid status transition'));
    const put = jest.fn();

    const result = await updateTool.handler(CONVERSION, makeClient({ patch, put }));
    const text = firstText(result);

    expect(result.isError).toBe(true);
    expect(text).toMatch(/invalid status transition/);
    // The second write must never be attempted after the first fails, or a
    // field update could land on a SAFE whose status change was rejected.
    expect(put).not.toHaveBeenCalled();
    // This case genuinely IS a no-op, so it must not warn about a partial state.
    expect(text).not.toMatch(/status was (?:changed|set)/i);
  });
});

describe('#1582 the success and gate paths are unchanged', () => {
  it('still reports success when both writes land', async () => {
    // The positive control. Without it, every assertion above is satisfied by
    // a handler that always errors.
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockResolvedValue({ data: {} });
    const get = jest.fn().mockResolvedValue({
      data: { safeId: 'SAFE-1', status: 'converted', companyId: 'co-1' },
    });

    const result = await updateTool.handler(CONVERSION, makeClient({ patch, put, get }));
    const text = firstText(result);

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/updated and confirmed/i);
    expect(text).toMatch(/SAFE-1/);
  });

  it('still succeeds for a status-only call', async () => {
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn();
    const get = jest.fn().mockResolvedValue({ data: { safeId: 'SAFE-1', status: 'converted' } });

    const result = await updateTool.handler(
      { id: 'SAFE-1', confirm: true, status: 'converted' },
      makeClient({ patch, put, get })
    );

    expect(result.isError).toBeUndefined();
    expect(put).not.toHaveBeenCalled();
  });

  it('still refuses without confirm: true, before EITHER write (#1532)', async () => {
    // #1532's gate is sound and this pins it, so a regression there is not
    // mistaken for this issue — and so the fix below cannot be implemented by
    // weakening the gate.
    const patch = jest.fn();
    const put = jest.fn();

    const result = await updateTool.handler(
      { ...CONVERSION, confirm: false },
      makeClient({ patch, put })
    );

    expect(patch).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(firstText(result)).toMatch(/confirm/i);
  });

  it('still surfaces a re-fetch failure as unconfirmed, not as an error', async () => {
    // The pre-existing catch: both writes landed, only the confirmation read
    // failed. That must stay distinct from a write failure.
    const patch = jest.fn().mockResolvedValue({ data: {} });
    const put = jest.fn().mockResolvedValue({ data: {} });
    const get = jest.fn().mockRejectedValue(new Error('read timeout'));

    const result = await updateTool.handler(CONVERSION, makeClient({ patch, put, get }));
    const text = firstText(result);

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/could not confirm/i);
  });
});
