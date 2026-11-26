/**
 * Issue #766: Capital Reconciliation actions API.
 *
 * Endpoints the dashboard (#765) drives:
 *
 *   GET  /api/v1/capital-reconciliation
 *   GET  /api/v1/capital-reconciliation/summary
 *   POST /api/v1/capital-reconciliation/:id/confirm
 *   POST /api/v1/capital-reconciliation/:id/reject
 *   POST /api/v1/capital-reconciliation/:id/ignore
 *   POST /api/v1/capital-reconciliation/:id/link
 *
 * THE RULE THIS FILE IS MOSTLY ABOUT, carried over from #764:
 *
 *   "Create Capital Record ... require explicit user confirmation before
 *    creating it (never auto-create)"
 *
 * #764's engine never touches a capital record at any tier. #766 is where a
 * human decision CAN change capitalization, so it is the exact point at which
 * that guarantee could be lost. Confirming a match links a transaction to a
 * record; it must not mint one, and no code path here may create a SAFE,
 * convertible note or equity record as a side effect of a suggestion.
 *
 * The other half is tenancy and RBAC: these actions write to the audit trail on
 * rows that describe money against a cap table, so an action on another
 * company's reconciliation row would be a cross-tenant write with a forged
 * `matchedBy` attached.
 */

jest.mock('../../models/CapitalReconciliation', () => {
  const actual = jest.requireActual('../../models/CapitalReconciliation');
  return {
    ...actual,
    find: jest.fn(),
    findOne: jest.fn(),
    findByCompany: jest.fn(),
    findPending: jest.fn(),
    recordDecision: jest.fn(),
    create: jest.fn(),
  };
});

jest.mock('../../models/AccountingTransaction', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../models/SAFE', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));
jest.mock('../../models/ConvertibleNote', () => ({ find: jest.fn(), findOne: jest.fn(), create: jest.fn() }));

const CapitalReconciliation = require('../../models/CapitalReconciliation');
const AccountingTransaction = require('../../models/AccountingTransaction');
const SAFE = require('../../models/SAFE');
const ConvertibleNote = require('../../models/ConvertibleNote');

const controller = require('../../controllers/capitalReconciliationController');

const COMPANY = 'ainative-studio';
const RIVAL = 'spacetime-industries';

const FOUNDER = { userId: 'u_f', id: 'u_f', role: 'founder', companyId: COMPANY, email: 'f@co.example' };
const ADMIN = { userId: 'u_a', id: 'u_a', role: 'admin', companyId: COMPANY, email: 'a@co.example' };

function row(overrides = {}) {
  return {
    reconciliationId: 'rec_1',
    companyId: COMPANY,
    accountingTransactionId: 'acctx_1',
    capitalRecordType: 'safe',
    capitalRecordId: 'safe_1',
    confidenceScore: 0.95,
    status: 'MATCHED',
    matchSignals: { amount: 'exact', entity: 'exact', date: 'exact' },
    ...overrides,
  };
}

function mockReqRes(user, { params = {}, body = {}, query = {} } = {}) {
  return {
    req: { params, body, query, user },
    res: { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() },
  };
}

const bodyOf = (res) => res.json.mock.calls[0]?.[0];
const statusesOf = (res) => res.status.mock.calls.map((c) => c[0]);
const decisionArgs = () => CapitalReconciliation.recordDecision.mock.calls[0];

beforeEach(() => {
  jest.clearAllMocks();
  CapitalReconciliation.findOne.mockResolvedValue(row());
  CapitalReconciliation.findByCompany.mockResolvedValue([row()]);
  CapitalReconciliation.findPending.mockResolvedValue([row({ status: 'REVIEW_REQUIRED' })]);
  CapitalReconciliation.recordDecision.mockImplementation(async (id, c, u) => ({ ...row(), ...u }));
  AccountingTransaction.findOne.mockResolvedValue({
    transactionId: 'acctx_1', companyId: COMPANY, amount: 50000,
    counterparty: 'Acme Ventures', transactionDate: '2026-03-15T00:00:00.000Z',
  });
  SAFE.findOne.mockResolvedValue({ safeId: 'safe_1', companyId: COMPANY, investmentAmount: 50000 });
});

describe('#766 confirm / reject / ignore update status and the audit trail', () => {
  it('confirm sets RECONCILED and stamps the actor', async () => {
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(statusesOf(res)).not.toContain(403);
    const [id, company, update] = decisionArgs();
    expect(id).toBe('rec_1');
    expect(company).toBe(COMPANY);
    expect(update.status).toBe('RECONCILED');
    expect(update.matchedBy).toBe('u_f');
  });

  it('reject clears the suggestion back to a reviewable state', async () => {
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.rejectMatch(req, res);

    const [, , update] = decisionArgs();
    expect(['UNMATCHED', 'REVIEW_REQUIRED']).toContain(update.status);
    expect(update.matchedBy).toBe('u_f');
  });

  it('ignore marks the transaction as unrelated to capitalization', async () => {
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.ignoreMatch(req, res);

    const [, , update] = decisionArgs();
    expect(update.status).toBe('IGNORED');
    expect(update.matchedBy).toBe('u_f');
  });

  it('records the caller-supplied note on the audit trail', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { notes: 'Confirmed against the signed SAFE PDF' },
    });
    await controller.confirmMatch(req, res);

    const [, , update] = decisionArgs();
    expect(update.notes).toMatch(/signed SAFE PDF/);
  });

  it('never takes matchedBy from the request body', async () => {
    // The audit trail's whole value is that it records who actually acted. A
    // caller-supplied actor would be a forged attribution on a cap-table
    // decision — the same class as #949's self-asserted approver identity.
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { matchedBy: 'u_someone_else' },
    });
    await controller.confirmMatch(req, res);

    const [, , update] = decisionArgs();
    expect(update.matchedBy).toBe('u_f');
  });

  it('404s an unknown reconciliation id', async () => {
    CapitalReconciliation.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'nope' } });
    await controller.confirmMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  it('400s a confirm on a row with no suggested record to confirm', async () => {
    // Confirming an UNMATCHED row is meaningless — there is nothing to link.
    CapitalReconciliation.findOne.mockResolvedValue(
      row({ status: 'UNMATCHED', capitalRecordId: undefined, capitalRecordType: undefined })
    );
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });
});

describe('#766 NEVER auto-creates a capital record — #764\'s guarantee must hold here', () => {
  // This is the point at which a human decision can change capitalization, so
  // it is the exact place #764's "never auto-apply" could be lost.
  it('confirm does not create a SAFE or a note', async () => {
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(SAFE.create).not.toHaveBeenCalled();
    expect(ConvertibleNote.create).not.toHaveBeenCalled();
  });

  it('link does not create the record it links to', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
    });
    await controller.linkMatch(req, res);

    expect(SAFE.create).not.toHaveBeenCalled();
    expect(ConvertibleNote.create).not.toHaveBeenCalled();
  });

  it('no action creates a capital record, for any of the four verbs', async () => {
    for (const verb of ['confirmMatch', 'rejectMatch', 'ignoreMatch', 'linkMatch']) {
      jest.clearAllMocks();
      CapitalReconciliation.findOne.mockResolvedValue(row());
      CapitalReconciliation.recordDecision.mockResolvedValue(row());
      SAFE.findOne.mockResolvedValue({ safeId: 'safe_1', companyId: COMPANY });

      const { req, res } = mockReqRes(FOUNDER, {
        params: { id: 'rec_1' },
        body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
      });
      // eslint-disable-next-line no-await-in-loop
      await controller[verb](req, res);

      expect(SAFE.create).not.toHaveBeenCalled();
      expect(ConvertibleNote.create).not.toHaveBeenCalled();
    }
  });
});

describe('#766 link must only attach a record this company owns', () => {
  it('links a record in the caller\'s company', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
    });
    await controller.linkMatch(req, res);

    const [, , update] = decisionArgs();
    expect(update.capitalRecordId).toBe('safe_1');
    expect(update.capitalRecordType).toBe('safe');
  });

  it('refuses to link another company\'s capital record', async () => {
    // The dangerous case: a caller-supplied capitalRecordId pointing at a
    // rival's SAFE would attach our transaction to their cap table — and the
    // row is then a confirmed, audited association.
    SAFE.findOne.mockResolvedValue({ safeId: 'safe_rival', companyId: RIVAL });
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'safe_rival' },
    });
    await controller.linkMatch(req, res);

    expect(statusesOf(res)).not.toContain(200);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  it('refuses to link a record that does not exist', async () => {
    SAFE.findOne.mockResolvedValue(null);
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'ghost' },
    });
    await controller.linkMatch(req, res);

    expect(statusesOf(res)).not.toContain(200);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  it('rejects an unknown capitalRecordType', async () => {
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'not_a_type', capitalRecordId: 'x' },
    });
    await controller.linkMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('requires both a type and an id', async () => {
    for (const body of [{}, { capitalRecordType: 'safe' }, { capitalRecordId: 'safe_1' }]) {
      jest.clearAllMocks();
      CapitalReconciliation.findOne.mockResolvedValue(row());
      const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' }, body });
      // eslint-disable-next-line no-await-in-loop
      await controller.linkMatch(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
  });

  it('a manual link is marked as human-sourced, not as an engine suggestion', async () => {
    // A hand-linked row must not be indistinguishable from a 0.95 engine
    // match, or the next reviewer cannot tell what was verified by a person.
    const { req, res } = mockReqRes(FOUNDER, {
      params: { id: 'rec_1' },
      body: { capitalRecordType: 'safe', capitalRecordId: 'safe_1' },
    });
    await controller.linkMatch(req, res);

    const [, , update] = decisionArgs();
    expect(update.matchedBy).toBe('u_f');
    expect(JSON.stringify(update)).toMatch(/manual/i);
  });
});

describe('#766 tenancy — no action may reach another company\'s row', () => {
  it('scopes the row lookup to the caller\'s company', async () => {
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    const [filter] = CapitalReconciliation.findOne.mock.calls[0];
    expect(filter.companyId).toBe(COMPANY);
  });

  it('404s a row belonging to another company', async () => {
    // Same answer as genuinely-missing, so reconciliationIds cannot be
    // enumerated across tenants.
    CapitalReconciliation.findOne.mockResolvedValue(row({ companyId: RIVAL }));
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  it('404s a sibling-prefix tenant row (#979)', async () => {
    CapitalReconciliation.findOne.mockResolvedValue(row({ companyId: `${COMPANY}-team` }));
    const { req, res } = mockReqRes(FOUNDER, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('refuses a caller with no company scope', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'founder' }, { params: { id: 'rec_1' } });
    await controller.confirmMatch(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(CapitalReconciliation.recordDecision).not.toHaveBeenCalled();
  });

  it('ignores a client-supplied companyId on every action', async () => {
    for (const verb of ['confirmMatch', 'rejectMatch', 'ignoreMatch']) {
      jest.clearAllMocks();
      CapitalReconciliation.findOne.mockResolvedValue(row());
      CapitalReconciliation.recordDecision.mockResolvedValue(row());

      const { req, res } = mockReqRes(FOUNDER, {
        params: { id: 'rec_1' },
        body: { companyId: RIVAL },
      });
      // eslint-disable-next-line no-await-in-loop
      await controller[verb](req, res);

      const [filter] = CapitalReconciliation.findOne.mock.calls[0];
      expect(filter.companyId).toBe(COMPANY);
    }
  });
});

describe('#766 the list and summary reads', () => {
  it('lists the caller\'s company only', async () => {
    const { req, res } = mockReqRes(FOUNDER);
    await controller.listReconciliations(req, res);

    expect(CapitalReconciliation.findByCompany).toHaveBeenCalled();
    const [company] = CapitalReconciliation.findByCompany.mock.calls[0];
    expect(company).toBe(COMPANY);
  });

  it('returns [] for a caller with no company rather than everything', async () => {
    const { req, res } = mockReqRes({ userId: 'u_x', role: 'founder' });
    await controller.listReconciliations(req, res);

    expect(CapitalReconciliation.findByCompany).not.toHaveBeenCalled();
    const body = bodyOf(res);
    expect(body.data ?? body.reconciliations ?? []).toEqual([]);
  });

  it('summary counts by status', async () => {
    CapitalReconciliation.findByCompany.mockResolvedValue([
      row({ status: 'MATCHED' }),
      row({ status: 'REVIEW_REQUIRED' }),
      row({ status: 'REVIEW_REQUIRED' }),
      row({ status: 'UNMATCHED' }),
      row({ status: 'IGNORED' }),
    ]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.getSummary(req, res);

    const b = bodyOf(res);
    const counts = b.data ?? b.summary ?? b;
    expect(counts.REVIEW_REQUIRED ?? counts.reviewRequired).toBe(2);
  });

  it('drops a foreign row from the list even if the store returns one', async () => {
    CapitalReconciliation.findByCompany.mockResolvedValue([row(), row({ reconciliationId: 'rec_x', companyId: RIVAL })]);

    const { req, res } = mockReqRes(FOUNDER);
    await controller.listReconciliations(req, res);

    const body = bodyOf(res);
    const list = body.data ?? body.reconciliations ?? [];
    expect(list.map((r) => r.reconciliationId)).toEqual(['rec_1']);
  });
});

describe('#766 RBAC — cap-table-managing roles only', () => {
  const routesSource = require('fs').readFileSync(
    require('path').join(__dirname, '../../routes/v1/capitalReconciliationRoutes.js'),
    'utf8'
  );

  it('requires authentication', () => {
    expect(routesSource).toMatch(/authenticateToken/);
  });

  /**
   * The role list is a NAMED CONSTANT in the route file rather than inline
   * literals, so these assertions resolve the constant's definition instead of
   * grepping each route line. A regex looking for `'founder'` next to
   * `router.post` would fail against the better-factored form — which is what
   * it did on the first run here.
   */
  const roleListFor = (constName) => {
    const m = routesSource.match(new RegExp(`const ${constName} = \\[([^\\]]+)\\]`));
    expect(m).toBeTruthy();
    return m[1].split(',').map((r) => r.trim().replace(/'/g, '')).filter(Boolean);
  };

  it('gates the four write actions on the write-role constant', () => {
    for (const verb of ['confirm', 'reject', 'ignore', 'link']) {
      const m = routesSource.match(new RegExp(`router\\.post\\('/:id/${verb}'[\\s\\S]{0,220}?\\)`));
      expect(m).toBeTruthy();
      expect(m[0]).toMatch(/hasRole\(RECONCILE_WRITE_ROLES\)/);
    }
  });

  it('the write-role list is founder/admin/super_admin', () => {
    const roles = roleListFor('RECONCILE_WRITE_ROLES');
    expect(roles).toContain('founder');
    expect(roles).toContain('admin');
    expect(roles).toContain('super_admin');
  });

  it('does NOT admit employee or investor to the write actions', () => {
    // These actions change what the cap table says a transaction funded.
    const roles = roleListFor('RECONCILE_WRITE_ROLES');
    expect(roles).not.toContain('employee');
    expect(roles).not.toContain('investor');
  });

  it('lets an accountant READ the queue but not commit a decision', () => {
    // An accountant working the reconciliation queue has to see it — that is
    // the dashboard's purpose — without being able to commit the decision.
    const read = roleListFor('RECONCILE_READ_ROLES');
    const write = roleListFor('RECONCILE_WRITE_ROLES');
    expect(read).toContain('accountant');
    expect(write).not.toContain('accountant');
  });

  it('is mounted by the app', () => {
    // routes/v1/aiDocumentRoutes.js (#1316) is the cautionary example: a route
    // file nobody mounted is a feature that silently does not exist.
    const appSource = require('fs').readFileSync(
      require('path').join(__dirname, '../../app.js'),
      'utf8'
    );
    expect(appSource).toMatch(/capitalReconciliationRoutes/);
  });
});
