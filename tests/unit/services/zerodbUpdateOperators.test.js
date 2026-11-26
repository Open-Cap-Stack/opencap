'use strict';

/**
 * Issue #972 — MongoDB update operators silently no-op against the ZeroDB
 * adapter, and the literal operator key is written into the row as a field.
 *
 * THE DEFECT
 *
 * `zerodbService.updateRows` unwrapped the update as
 *
 *     const updateData = update.$set || update;
 *
 * at all three of its write sites (the row_id fast path, the per-matched-row
 * slow path, and the local-fallback `_localUpdate`). `$set` is the only
 * operator it knows. So for
 *
 *     { $push: { history: entry } }
 *
 * there is no `$set` key, the whole object is taken as `updateData`, and the
 * spread writes a row field LITERALLY NAMED `$push` whose value is
 * `{ history: entry }`. The `history` array is never appended to. No error is
 * raised anywhere.
 *
 * WHAT THAT ACTUALLY BROKE IN PRODUCTION DATA
 *
 *   - every Subscription lifecycle action (7 call sites) failed to record its
 *     audit-history entry, so `history` is stuck at whatever it started as
 *     while a junk `$push` field accumulates;
 *   - billing plan-change history, same;
 *   - email open/click arrays and their counters never updated;
 *   - webhook `failureCount` never incremented, so any disable-after-N-
 *     failures logic could never fire;
 *   - trigger `fireCount`/`attempts`, sync `consecutiveFailures`/`totalErrors`
 *     (defeating a circuit breaker), marketplace `installCount`, and document
 *     template `version` — all frozen.
 *
 * WHY A LOUD FAILURE ON UNKNOWN OPERATORS MATTERS AS MUCH AS THE FIX
 *
 * This is the THIRD independent recurrence: #341 fixed one set of files,
 * securityIssuanceController was caught and patched ad hoc (its comment still
 * documents the workaround), and then this batch of nine appeared in code
 * written afterwards. Nothing existed to catch a reintroduction, because the
 * failure mode is silent — the write "succeeds", returns modified_count 1, and
 * the caller has no way to know its intent was discarded.
 *
 * So the fix implements the four operators AND makes an unrecognised
 * `$`-prefixed key throw. A fourth recurrence then fails fast at the first
 * call instead of shipping and corrupting rows for months.
 *
 * MIXED UPDATES ARE THE COMMON SHAPE, NOT THE EDGE CASE
 *
 * Nearly every real call site mixes bare fields with operators:
 *
 *     { ...updates, $push: { history: entry } }         subscriptionService
 *     { lastTriggeredAt: new Date(), $inc: { failureCount: 1 } }  webhookService
 *     { $push: { opens: e }, $inc: { openCount: 1 }, lastOpenedAt: now }
 *
 * so bare keys and operator keys have to be applied together in one write.
 */

jest.unmock('../../../services/zerodbService');
jest.unmock('../../../services/databaseAdapter');

const SERVICE = '../../../services/zerodbService';
const ADAPTER = '../../../services/databaseAdapter';

/**
 * A service whose transport is stubbed with an in-memory table, so an update
 * can be issued and the RESULTING ROW inspected. Asserting on the row is the
 * point: the defect is invisible in the return value (`modified_count: 1` is
 * reported either way), so a test that only checks the return value passes
 * against the broken code.
 */
const serviceWithTable = (rows) => {
  jest.resetModules();
  const svc = require(SERVICE);
  svc.useLocalFallback = false;
  svc.projectId = 'P';
  svc.initialized = true;

  const store = new Map(rows.map((r) => [r.row_id, JSON.parse(JSON.stringify(r))]));

  svc.client = {
    get: jest.fn(async (url) => {
      const id = url.split('/rows/')[1];
      return { data: store.get(id) };
    }),
    put: jest.fn(async (url, body) => {
      const id = url.split('/rows/')[1];
      store.set(id, { row_id: id, row_data: body.row_data });
      return { data: store.get(id) };
    }),
    post: jest.fn(async (url, body) => {
      const filter = body.filter || {};
      const matched = [...store.values()].filter((r) =>
        Object.entries(filter).every(([k, v]) => {
          if (v === null || v === undefined) return true;
          if (v && typeof v === 'object') return true;
          const rv = r.row_data[k] !== undefined ? r.row_data[k] : r[k];
          return rv !== undefined && rv !== null && String(rv).includes(String(v));
        })
      );
      return { data: { data: matched.slice(0, body.limit), total: matched.length } };
    }),
    delete: jest.fn(),
  };

  svc.__row = (id) => store.get(id) && store.get(id).row_data;
  return svc;
};

const SUBSCRIPTION = {
  row_id: 'sub1',
  row_data: {
    subscriptionId: 'SUB-1',
    companyId: 'c1',
    status: 'active',
    history: [{ action: 'created', at: '2026-01-01' }],
    failureCount: 2,
    version: 3,
    uniqueUrls: ['https://a.example'],
  },
};

describe('#972 — $push', () => {
  it('appends to the array instead of writing a field named "$push"', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $push: { history: { action: 'cancelled', at: '2026-02-01' } } },
    });

    const row = svc.__row('sub1');
    // The defect, stated as an assertion: a literal '$push' key on the row.
    expect(row).not.toHaveProperty('$push');
    expect(row.history).toHaveLength(2);
    expect(row.history[1]).toEqual({ action: 'cancelled', at: '2026-02-01' });
  });

  it('creates the array when the field does not exist yet', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { companyId: 'c1' } }]);

    await svc.updateRows('t', {
      filter: { row_id: 'r1' },
      update: { $push: { events: 'first' } },
    });

    expect(svc.__row('r1').events).toEqual(['first']);
  });

  it('applies bare fields and $push in the SAME write', async () => {
    // The real subscriptionService shape: { ...updates, $push: { history } }.
    // A fix that handles operators but drops the bare keys would break every
    // one of these call sites in the opposite direction.
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: {
        status: 'cancelled',
        cancelledAt: '2026-02-01',
        $push: { history: { action: 'cancelled' } },
      },
    });

    const row = svc.__row('sub1');
    expect(row.status).toBe('cancelled');
    expect(row.cancelledAt).toBe('2026-02-01');
    expect(row.history).toHaveLength(2);
    expect(row).not.toHaveProperty('$push');
  });

  it('supports $each for pushing several values at once', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $push: { history: { $each: [{ action: 'a' }, { action: 'b' }] } } },
    });

    expect(svc.__row('sub1').history).toHaveLength(3);
  });

  it('refuses to push onto a field that exists and is NOT an array', async () => {
    // Failing loudly beats silently discarding the value or clobbering a
    // scalar with an array — this is a caller bug and should surface as one.
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { notes: 'a string' } }]);

    await expect(
      svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $push: { notes: 'x' } } })
    ).rejects.toThrow(/\$push/);
  });
});

describe('#972 — $inc', () => {
  it('increments the counter instead of writing a field named "$inc"', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $inc: { failureCount: 1 } },
    });

    const row = svc.__row('sub1');
    expect(row).not.toHaveProperty('$inc');
    expect(row.failureCount).toBe(3);
  });

  it('treats a missing counter as 0', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: {} }]);

    await svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $inc: { hits: 1 } } });

    expect(svc.__row('r1').hits).toBe(1);
  });

  it('decrements on a negative delta (marketplace installCount: -1)', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { installCount: 5 } }]);

    await svc.updateRows('t', {
      filter: { row_id: 'r1' },
      update: { $inc: { installCount: -1 } },
    });

    expect(svc.__row('r1').installCount).toBe(4);
  });

  it('increments several counters in one update (sync service shape)', async () => {
    const svc = serviceWithTable([
      { row_id: 'r1', row_data: { consecutiveFailures: 1, totalErrors: 9 } },
    ]);

    await svc.updateRows('t', {
      filter: { row_id: 'r1' },
      update: { $inc: { consecutiveFailures: 1, totalErrors: 1 } },
    });

    expect(svc.__row('r1')).toMatchObject({ consecutiveFailures: 2, totalErrors: 10 });
  });

  it('increments a counter stored as a JSON STRING', async () => {
    // row_data is JSON text and several writers store numbers as strings
    // (ZeroDB normalises booleans to strings, and the codebase has string
    // 'issuedShares' etc). '2' + 1 must be 3, not '21'.
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { version: '3' } }]);

    await svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $inc: { version: 1 } } });

    expect(svc.__row('r1').version).toBe(4);
  });

  it('refuses to increment a field holding non-numeric text', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { version: 'draft' } }]);

    await expect(
      svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $inc: { version: 1 } } })
    ).rejects.toThrow(/\$inc/);
  });
});

describe('#972 — $addToSet and $pull', () => {
  it('$addToSet adds a value that is absent', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $addToSet: { uniqueUrls: 'https://b.example' } },
    });

    expect(svc.__row('sub1').uniqueUrls).toEqual(['https://a.example', 'https://b.example']);
  });

  it('$addToSet is a no-op for a value already present', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $addToSet: { uniqueUrls: 'https://a.example' } },
    });

    expect(svc.__row('sub1').uniqueUrls).toEqual(['https://a.example']);
  });

  it('$addToSet compares objects by value, not by reference', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { tags: [{ k: 'v' }] } }]);

    await svc.updateRows('t', {
      filter: { row_id: 'r1' },
      update: { $addToSet: { tags: { k: 'v' } } },
    });

    expect(svc.__row('r1').tags).toHaveLength(1);
  });

  it('$pull removes matching values', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { tags: ['a', 'b', 'a'] } }]);

    await svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $pull: { tags: 'a' } } });

    expect(svc.__row('r1').tags).toEqual(['b']);
  });

  it('$pull on a missing field leaves the row alone rather than throwing', async () => {
    const svc = serviceWithTable([{ row_id: 'r1', row_data: { companyId: 'c1' } }]);

    await svc.updateRows('t', { filter: { row_id: 'r1' }, update: { $pull: { tags: 'a' } } });

    expect(svc.__row('r1').companyId).toBe('c1');
  });
});

describe('#972 — an unrecognised operator must FAIL LOUDLY', () => {
  /**
   * The anti-recurrence guard. This is the assertion that makes a fourth
   * reintroduction of the pattern impossible to ship silently.
   */
  it('throws on an unsupported $-prefixed key instead of writing it as a field', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await expect(
      svc.updateRows('subscriptions', {
        filter: { row_id: 'sub1' },
        update: { $rename: { a: 'b' } },
      })
    ).rejects.toThrow(/\$rename/);

    // And the row is untouched — no partial write, no junk field.
    expect(svc.__row('sub1')).not.toHaveProperty('$rename');
    expect(svc.__row('sub1').status).toBe('active');
  });

  it('names the supported operators in the error, so the fix is obvious', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await expect(
      svc.updateRows('subscriptions', {
        filter: { row_id: 'sub1' },
        update: { $unset: { status: '' } },
      })
    ).rejects.toThrow(/\$set.*\$inc|\$inc.*\$set/s);
  });

  it('still accepts a plain $set-only update unchanged', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $set: { status: 'paused' } },
    });

    expect(svc.__row('sub1').status).toBe('paused');
    expect(svc.__row('sub1').history).toHaveLength(1);
  });

  it('still accepts a bare-field update unchanged', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { status: 'paused' },
    });

    expect(svc.__row('sub1').status).toBe('paused');
  });

  it('allows $set alongside other operators', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { row_id: 'sub1' },
      update: { $set: { status: 'cancelled' }, $inc: { failureCount: 1 } },
    });

    expect(svc.__row('sub1')).toMatchObject({ status: 'cancelled', failureCount: 3 });
  });
});

describe('#972 — the SLOW path (non-row_id filter) gets the same treatment', () => {
  /**
   * updateRows has two write sites and they had two independent copies of the
   * broken unwrap. A fix applied to only the row_id fast path would leave
   * every business-id-filtered update still broken — and that is the more
   * common shape, since databaseAdapter resolves business ids to filters.
   */
  it('$push works when the filter is a business id, not row_id', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { subscriptionId: 'SUB-1' },
      update: { $push: { history: { action: 'renewed' } } },
    });

    const row = svc.__row('sub1');
    expect(row).not.toHaveProperty('$push');
    expect(row.history).toHaveLength(2);
  });

  it('$inc works on the slow path too', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { subscriptionId: 'SUB-1' },
      update: { $inc: { failureCount: 1 } },
    });

    expect(svc.__row('sub1').failureCount).toBe(3);
  });

  it('the slow path also throws on an unknown operator', async () => {
    const svc = serviceWithTable([SUBSCRIPTION]);

    await expect(
      svc.updateRows('subscriptions', {
        filter: { subscriptionId: 'SUB-1' },
        update: { $rename: { a: 'b' } },
      })
    ).rejects.toThrow(/\$rename/);
  });
});

describe('#972 — the local fallback path agrees', () => {
  /**
   * _localUpdate had the third copy of the broken unwrap. It backs dev mode
   * and a large part of the test suite, so if it disagrees with the remote
   * path then tests pass while production is wrong — the failure mode #1355
   * documents for mocks.
   */
  const localService = (table, rows) => {
    jest.resetModules();
    const svc = require(SERVICE);
    svc.useLocalFallback = true;
    svc._localStore = { [table]: JSON.parse(JSON.stringify(rows)) };
    return svc;
  };

  it('$push appends in local mode', async () => {
    const svc = localService('subscriptions', [SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { subscriptionId: 'SUB-1' },
      update: { $push: { history: { action: 'x' } } },
    });

    const row = svc._localStore.subscriptions[0].row_data;
    expect(row).not.toHaveProperty('$push');
    expect(row.history).toHaveLength(2);
  });

  it('$inc increments in local mode', async () => {
    const svc = localService('subscriptions', [SUBSCRIPTION]);

    await svc.updateRows('subscriptions', {
      filter: { subscriptionId: 'SUB-1' },
      update: { $inc: { failureCount: 1 } },
    });

    expect(svc._localStore.subscriptions[0].row_data.failureCount).toBe(3);
  });

  it('local mode throws on an unknown operator, like the remote path', async () => {
    const svc = localService('subscriptions', [SUBSCRIPTION]);

    await expect(
      svc.updateRows('subscriptions', {
        filter: { subscriptionId: 'SUB-1' },
        update: { $rename: { a: 'b' } },
      })
    ).rejects.toThrow(/\$rename/);
  });
});

describe('#972 — reaching it through databaseAdapter, as the call sites do', () => {
  it('findByIdAndUpdate carries $inc through to the row', async () => {
    // None of the nine affected files call zerodbService directly; they all go
    // through databaseAdapter. Asserting here proves the fix is reachable from
    // where the bug actually lives.
    jest.resetModules();
    const svc = serviceWithTable([
      { row_id: 'w1', row_data: { _id: 'w1', webhookId: 'WH-1', failureCount: 2 } },
    ]);
    const adapter = require(ADAPTER);
    adapter._ensureInitialized = async () => {};
    expect(require(SERVICE)).toBe(svc);

    await adapter.findByIdAndUpdate('Webhook', 'w1', {
      lastTriggeredAt: '2026-02-01',
      $inc: { failureCount: 1 },
    });

    const row = svc.__row('w1');
    expect(row).not.toHaveProperty('$inc');
    expect(row.failureCount).toBe(3);
    expect(row.lastTriggeredAt).toBe('2026-02-01');
  });
});
