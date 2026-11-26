/**
 * Issue #1110: bulk message recipients were resolved from a caller-supplied
 * `recipientFilter` with no reference to the owning message's company.
 *
 * #1022 pinned the message's own `companyId` server-side and added an ownership
 * check on the message RECORD. That constrained the record and nothing else:
 * the record's own `recipientFilter` field still steered the recipient query
 * freely, so after passing #1022's check a caller could reach every tenant:
 *
 *   { filterType: 'all' }                          -> query {}  -> all stakeholders, all tenants
 *   { filterType: 'role', roles: [...] }           -> that role at every tenant
 *   { filterType: 'company', companyIds: [B] }     -> tenant B, named directly
 *   { filterType: 'custom', customQuery: {...} }    -> an arbitrary query object
 *
 * Reachable two ways, both after #1022's check:
 *   - previewRecipients  — a READ leak of other tenants' stakeholder
 *                          names/emails/roles
 *   - sendBulkMessage    — an actual cross-tenant DISPATCH under the caller's
 *                          own sender identity
 *
 * These tests drive the real service against a stubbed databaseAdapter holding
 * stakeholders from two companies, so the boundary is exercised rather than
 * mocked away. The adapter stub deliberately applies NO tenancy of its own —
 * that is the point: the constraint has to come from our code.
 */
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  update: jest.fn(),
  count: jest.fn()
}));

const databaseAdapter = require('../../services/databaseAdapter');
const bulkMessageService = require('../../services/bulkMessageService');

const OWN = 'COMP-OWN';
const VICTIM = 'spacetime-industries';

const OWN_STAKEHOLDERS = [
  { stakeholderId: 'STK-OWN-1', name: 'Own One', email: 'one@own.test', role: 'investor', companyId: OWN },
  { stakeholderId: 'STK-OWN-2', name: 'Own Two', email: 'two@own.test', role: 'employee', companyId: OWN }
];

const VICTIM_STAKEHOLDERS = [
  { stakeholderId: 'STK-VIC-1', name: 'Honorebel Walker', email: 'ceo@spacetime.test', role: 'investor', companyId: VICTIM },
  { stakeholderId: 'STK-VIC-2', name: 'Rasun Allah', email: 'coo@spacetime.test', role: 'employee', companyId: VICTIM }
];

const ALL = [...OWN_STAKEHOLDERS, ...VICTIM_STAKEHOLDERS];

const matches = (row, query) => {
  for (const [key, cond] of Object.entries(query)) {
    const value = row[key];
    if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
      if (!cond.$in.includes(value)) return false;
    } else if (cond && typeof cond === 'object' && cond.$gte !== undefined) {
      if (!(value >= cond.$gte)) return false;
    } else if (value !== cond) {
      return false;
    }
  }
  return true;
};

describe('Issue #1110: bulk message recipients must stay inside the owning company', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    databaseAdapter.find.mockImplementation(async (model, query = {}) => {
      if (model !== 'Stakeholder') return [];
      return ALL.filter((row) => matches(row, query));
    });
    databaseAdapter.findByIdAndUpdate.mockResolvedValue({});
  });

  const expectNoVictims = (recipients) => {
    const raw = JSON.stringify(recipients);
    expect(raw).not.toContain('spacetime.test');
    expect(raw).not.toContain('Honorebel');
    expect(raw).not.toContain('Rasun');
    expect(recipients.every((r) => r.companyId === OWN)).toBe(true);
  };

  describe('getRecipientsByFilter', () => {
    it("filterType 'all' resolves only the owning company's stakeholders", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter({ filterType: 'all' }, OWN);

      expect(recipients).toHaveLength(2);
      expectNoVictims(recipients);
    });

    it("filterType 'role' does not reach that role at other tenants", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'role', roles: ['investor', 'employee'] },
        OWN
      );

      expect(recipients).toHaveLength(2);
      expectNoVictims(recipients);
    });

    it("filterType 'company' naming ONLY another tenant resolves nobody", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'company', companyIds: [VICTIM] },
        OWN
      );

      expect(recipients).toEqual([]);
    });

    it("filterType 'company' naming both tenants keeps only the owning one", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'company', companyIds: [OWN, VICTIM] },
        OWN
      );

      expect(recipients).toHaveLength(2);
      expectNoVictims(recipients);
    });

    it("filterType 'custom' with an empty customQuery cannot sweep every tenant", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', customQuery: {} },
        OWN
      );

      expect(recipients).toHaveLength(2);
      expectNoVictims(recipients);
    });

    it("filterType 'custom' cannot override the tenant via its own companyId", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', customQuery: { companyId: VICTIM } },
        OWN
      );

      expect(recipients).toHaveLength(2);
      expectNoVictims(recipients);
    });

    it("filterType 'custom' naming another tenant's stakeholder ids resolves nobody", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', stakeholderIds: ['STK-VIC-1', 'STK-VIC-2'] },
        OWN
      );

      expect(recipients).toEqual([]);
    });

    it('refuses to resolve anything when no company is supplied', async () => {
      for (const filter of [
        { filterType: 'all' },
        { filterType: 'role', roles: ['investor'] },
        { filterType: 'custom', customQuery: {} }
      ]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await bulkMessageService.getRecipientsByFilter(filter, undefined)).toEqual([]);
      }
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('still resolves the owning company normally (the fix is not a blanket deny)', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', stakeholderIds: ['STK-OWN-1'] },
        OWN
      );

      expect(recipients).toHaveLength(1);
      expect(recipients[0].stakeholderId).toBe('STK-OWN-1');
    });
  });

  describe('sendBulkMessage', () => {
    const message = (recipientFilter) => ({
      _id: 'msg-1',
      bulkMessageId: 'BM-1',
      companyId: OWN,
      subject: 'Hi {{name}}',
      content: 'Hello {{name}}',
      messageType: 'email',
      recipientFilter,
      rateLimiting: { batchSize: 100, delayBetweenBatches: 0 }
    });

    it.each([
      ['all', { filterType: 'all' }],
      ['role', { filterType: 'role', roles: ['investor', 'employee'] }],
      ['company naming the victim', { filterType: 'company', companyIds: [VICTIM] }],
      ['custom empty query', { filterType: 'custom', customQuery: {} }],
      ['custom victim ids', { filterType: 'custom', stakeholderIds: ['STK-VIC-1'] }]
    ])('never dispatches outside the owning company for filter %s', async (_label, filter) => {
      const result = await bulkMessageService.sendBulkMessage(message(filter));

      // Whatever it sent to, none of it may be another tenant.
      const dispatched = result.recipients || [];
      const ids = dispatched.map((r) => r.stakeholderId);
      expect(ids).not.toContain('STK-VIC-1');
      expect(ids).not.toContain('STK-VIC-2');
      expect(JSON.stringify(dispatched)).not.toContain('spacetime.test');
      expect(result.totalRecipients).toBeLessThanOrEqual(OWN_STAKEHOLDERS.length);
    });

    it("still dispatches to the owning company's stakeholders", async () => {
      const result = await bulkMessageService.sendBulkMessage(message({ filterType: 'all' }));

      expect(result.totalRecipients).toBe(2);
    });

    it('dispatches to nobody when the message carries no company', async () => {
      const result = await bulkMessageService.sendBulkMessage({
        ...message({ filterType: 'all' }),
        companyId: undefined
      });

      expect(result.totalRecipients).toBe(0);
    });
  });

  describe('retryFailedRecipients', () => {
    it('does not re-send to foreign recipients captured by the old unscoped resolution', async () => {
      // A message drafted at OWN whose stored recipient list was poisoned with
      // another tenant's stakeholders before this fix existed. Stored recipient
      // entries carry no company field, so they must be re-validated.
      const poisoned = {
        _id: 'msg-poisoned',
        companyId: OWN,
        messageType: 'email',
        subject: 'Test',
        content: 'Test',
        recipients: [
          { stakeholderId: 'STK-OWN-1', status: 'failed', email: 'one@own.test' },
          { stakeholderId: 'STK-VIC-1', status: 'failed', email: 'ceo@spacetime.test' },
          { stakeholderId: 'STK-VIC-2', status: 'failed', email: 'coo@spacetime.test' }
        ],
        deliveryStats: { sent: 0, failed: 3 },
        rateLimiting: { batchSize: 100, delayBetweenBatches: 0 }
      };

      const result = await bulkMessageService.retryFailedRecipients(poisoned);

      // Only the one genuinely-own stakeholder may be retried.
      expect(result.retried).toBe(1);
    });

    it('retries nothing when the message carries no company', async () => {
      const result = await bulkMessageService.retryFailedRecipients({
        _id: 'msg-nc',
        companyId: undefined,
        recipients: [{ stakeholderId: 'STK-OWN-1', status: 'failed', email: 'one@own.test' }],
        rateLimiting: { batchSize: 100, delayBetweenBatches: 0 }
      });

      expect(result.retried).toBe(0);
    });

    it('fails closed when the re-validation lookup errors', async () => {
      databaseAdapter.find.mockRejectedValue(new Error('ZeroDB unavailable'));

      const result = await bulkMessageService.retryFailedRecipients({
        _id: 'msg-err',
        companyId: OWN,
        recipients: [{ stakeholderId: 'STK-OWN-1', status: 'failed', email: 'one@own.test' }],
        rateLimiting: { batchSize: 100, delayBetweenBatches: 0 }
      });

      expect(result.retried).toBe(0);
    });
  });
});
