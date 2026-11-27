'use strict';

/**
 * Issue #2010, site 1 of 3 — a "message all stakeholders" campaign also emails
 * every INVESTOR at the company.
 *
 * `services/bulkMessageService.js:115`
 *
 *   const stakeholders = await databaseAdapter.find('Stakeholder', query, {
 *     limit: 10000
 *   });
 *   return (stakeholders || []).filter((s) => s && s.companyId === companyId);
 *
 * `stakeholders` is a SHARED physical table: the adapter maps both
 * `'Stakeholder'` and `'Investor'` onto it (databaseAdapter.js:928/951,
 * #1626/#1302) and applies NO row-type predicate anywhere — the only two
 * `_type` mentions in that file are comment lines inside `_modelToTableName`
 * explaining the discriminator it then does not apply.
 *
 * ## WHY THIS IS THE WORST OF THE THREE #2010 SITES
 *
 * The two export sites over-list rows in a spreadsheet, where the reader can
 * see what arrived. This one has an EXTERNALLY VISIBLE SIDE EFFECT:
 * `sendBulkMessage` (bulkMessageService.js:230) dispatches to whatever
 * `getRecipientsByFilter` returns, under the caller's sender identity. A
 * founder writing an internal note to employees cannot tell from the UI that
 * it also reached the cap table's investors, and cannot unsend it.
 *
 * It is NOT a cross-tenant issue. #1110 assigns `companyId` after the caller's
 * filter is spread in and re-checks each row exactly in JS against #979
 * substring matching. The defect is wrong-AUDIENCE within the right tenant.
 *
 * ## WHY EXCLUSION AND NOT A PRODUCT TOGGLE
 *
 * The #2010 ledger flagged this as arguably wanting a decision, since an
 * investor update plausibly should reach investors. Settled toward exclusion:
 *
 *   - Everything caller-facing says stakeholders. `models/BulkMessage.js:17`
 *     enumerates the filter types and the only id list it carries is
 *     `stakeholderIds`; the 'custom' branch queries `stakeholderId: { $in }`,
 *     a field an investor row does not have. So the NARROW filters already
 *     could not name an investor and only 'all'/'role' leaked them — the
 *     filter set was internally inconsistent, not deliberately inclusive.
 *   - Investor outreach has a dedicated, better path:
 *     `services/investorCommunicationService.js` segments on amount, date,
 *     investor type and communication PREFERENCES, and is the only adapter
 *     call site in the repo passing `_type: 'investor'`. This service has no
 *     concept of a communication preference, so reaching an investor through
 *     here bypasses a consent signal that exists.
 *   - Silent inclusion is unfixable by the caller: a sender who wants
 *     investors can send from the investor path; a sender who does not has
 *     nothing in this API to say so with. Fail toward the smaller audience
 *     (#834/#970).
 *
 * ## THE PREDICATE, and why the obvious choice is wrong
 *
 * Exclusion-of-investors via `Investor.isInvestorRow`, NOT a
 * `stakeholderId`-presence filter. Presence is right for resolving a row to
 * read or mutate (#1626/#1658 — and it is what the 'custom' branch
 * legitimately does, because there the caller named specific ids) but NOT for
 * a census of who a campaign reaches. A row predating the discriminator
 * carries neither key field, is a real stakeholder in production, and
 * presence-filtering drops it — a real employee silently stops receiving
 * company announcements. That fails toward omitting someone who should be
 * told: the fail-open direction here and strictly worse than the over-send
 * being fixed. #1990 caught this at 2-instead-of-3 with a control test rather
 * than by reasoning, so the control is carried forward again.
 *
 * ## NON-VACUITY
 *
 * The trap is a fixture whose investor rows carry `stakeholderId` or whose
 * stakeholder rows carry `investorId` — predicate and fixture then agree for
 * the wrong reason and every assertion passes against the bug. So each
 * fixture row carries exactly ONE key field, matching what `Investor.create`
 * (which stamps `investorId` AND `_type: 'investor'`) and `Stakeholder.create`
 * (which stamps `stakeholderId` and no `_type`) actually write. A legacy row
 * carrying NEITHER is included and must stay a RECIPIENT.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

jest.mock('../../services/databaseAdapter');

const bulkMessageService = require('../../services/bulkMessageService');
const databaseAdapter = require('../../services/databaseAdapter');
const realAdapter = jest.requireActual('../../services/databaseAdapter');

const COMPANY = 'COMP-BULKAUD-1';
const OTHER_COMPANY = 'COMP-BULKAUD-2';

/**
 * The shapes the shared `stakeholders` table actually holds. `row_id` present
 * because that is what reaches a reader after the adapter's unwrap (#1661:
 * ZeroDB rows carry `row_id`, never `_id`).
 */
const STAKEHOLDER_ROWS = [
  {
    row_id: 'zrow_stk_1',
    stakeholderId: 'STK-1',
    companyId: COMPANY,
    name: 'Founder One',
    email: 'founder@example.com',
    role: 'founder',
  },
  {
    row_id: 'zrow_stk_2',
    stakeholderId: 'STK-2',
    companyId: COMPANY,
    name: 'Employee Two',
    email: 'employee@example.com',
    role: 'employee',
  },
];

const INVESTOR_ROWS = [
  {
    row_id: 'zrow_inv_1',
    investorId: 'INV-1',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Seed Fund LP',
    email: 'lp@seedfund.example',
    role: 'investor',
  },
  {
    row_id: 'zrow_inv_2',
    investorId: 'INV-2',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Angel Two',
    email: 'angel@example.com',
    role: 'investor',
  },
  {
    row_id: 'zrow_inv_3',
    investorId: 'INV-3',
    _type: 'investor',
    companyId: COMPANY,
    name: 'Angel Three',
    email: 'angel3@example.com',
    role: 'employee', // deliberately collides with the 'role' filter below
  },
];

/**
 * Predates the discriminator: neither key field. A real stakeholder in
 * production, and therefore a real recipient.
 */
const LEGACY_ROWS = [
  {
    row_id: 'zrow_legacy',
    companyId: COMPANY,
    name: 'Legacy Holder',
    email: 'legacy@example.com',
    role: 'employee',
  },
];

/** Another tenant's rows, so the #1110 boundary stays asserted. */
const FOREIGN_ROWS = [
  {
    row_id: 'zrow_foreign_stk',
    stakeholderId: 'STK-F',
    companyId: OTHER_COMPANY,
    name: 'Foreign Stakeholder',
    email: 'foreign@other.example',
    role: 'employee',
  },
];

const ALL_ROWS = [...STAKEHOLDER_ROWS, ...INVESTOR_ROWS, ...LEGACY_ROWS, ...FOREIGN_ROWS];

/**
 * Model the adapter the way the real one behaves, rather than stubbing a
 * return value: resolve the model name to a table with NO row-type term (the
 * seam the bug lives in), apply the filter's equality terms, and return
 * unwrapped rows. A stub returning only the stakeholder rows would pass
 * against the bug.
 *
 * Keyed BY MODEL, never positionally.
 */
const tableOf = (model) =>
  model === 'Stakeholder' || model === 'Investor' ? 'stakeholders' : String(model).toLowerCase();

const matchesFilter = (row, filter) => {
  for (const [key, cond] of Object.entries(filter || {})) {
    if (cond && typeof cond === 'object' && Array.isArray(cond.$in)) {
      if (!cond.$in.includes(row[key])) return false;
    } else if (row[key] !== cond) {
      return false;
    }
  }
  return true;
};

const wireAdapter = () => {
  databaseAdapter.find.mockImplementation(async (model, filter) => {
    if (tableOf(model) !== 'stakeholders') return [];
    return ALL_ROWS.filter((r) => matchesFilter(r, filter)).map((r) => ({ ...r }));
  });
};

const emailsOf = (recipients) => (recipients || []).map((r) => r.email).sort();

describe('#2010 bulk message recipients must not silently include investors', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    wireAdapter();
  });

  describe('ANTI-VACUITY: the premise', () => {
    it('the real adapter resolves BOTH model names to the one table', () => {
      // If this stops being true the bug is gone and every assertion below
      // would pass for the wrong reason. Uses the REAL adapter, not the mock.
      expect(realAdapter._modelToTableName('Stakeholder')).toBe('stakeholders');
      expect(realAdapter._modelToTableName('Investor')).toBe('stakeholders');
    });

    it('the fixtures are distinguishable, and only by the key field', () => {
      for (const r of INVESTOR_ROWS) {
        expect(r.investorId).toBeTruthy();
        expect(r.stakeholderId).toBeUndefined();
      }
      for (const r of STAKEHOLDER_ROWS) {
        expect(r.stakeholderId).toBeTruthy();
        expect(r.investorId).toBeUndefined();
      }
      expect(LEGACY_ROWS[0].stakeholderId).toBeUndefined();
      expect(LEGACY_ROWS[0].investorId).toBeUndefined();
      expect(LEGACY_ROWS[0]._type).toBeUndefined();
    });

    it('a `_type`-keyed positive predicate would match nothing, so it is not used', () => {
      // Recording WHY the predicate is exclusion rather than a positive
      // `_type === 'stakeholder'` test: no row carries that value, so such a
      // test reports every real stakeholder as not-a-stakeholder.
      expect(ALL_ROWS.filter((r) => r._type === 'stakeholder')).toHaveLength(0);
    });

    it('an investor row shares the `role` values the role filter selects on', () => {
      // Without this the 'role' branch assertion below could pass simply
      // because no investor happened to carry a matching role.
      expect(INVESTOR_ROWS.some((r) => r.role === 'employee')).toBe(true);
    });
  });

  describe("REPRODUCTION: filterType 'all'", () => {
    it('reaches the 3 stakeholders and none of the 3 investors', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        COMPANY
      );

      // Before the fix: 6 recipients, i.e. every investor emailed too.
      expect(recipients).toHaveLength(3);
      expect(emailsOf(recipients)).toEqual([
        'employee@example.com',
        'founder@example.com',
        'legacy@example.com',
      ]);
    });

    it('emails no address belonging to an investor row', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        COMPANY
      );
      const reached = new Set(emailsOf(recipients));
      for (const inv of INVESTOR_ROWS) {
        expect(reached.has(inv.email)).toBe(false);
      }
    });
  });

  describe("REPRODUCTION: filterType 'role'", () => {
    it("selecting role 'employee' excludes the investor carrying that role", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'role', roles: ['employee'] },
        COMPANY
      );

      // STK-2 and the legacy row are employees; INV-3 carries role 'employee'
      // too and must not be reached. Before the fix: 3.
      expect(emailsOf(recipients)).toEqual(['employee@example.com', 'legacy@example.com']);
    });
  });

  describe("CONTROL: filterType 'custom' was already safe", () => {
    it('naming stakeholder ids still resolves them', async () => {
      // The 'custom' branch queries `stakeholderId: { $in: [...] }`, a field
      // an investor row does not carry, so it could never name one. Asserted
      // so the fix is shown not to have broken the branch that was fine.
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', stakeholderIds: ['STK-1', 'STK-2'] },
        COMPANY
      );
      expect(emailsOf(recipients)).toEqual(['employee@example.com', 'founder@example.com']);
    });

    it('a customQuery naming an investorId selects nobody', async () => {
      // A caller reaching for the investor key directly is still refused: the
      // predicate is applied after the query, not instead of it.
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'custom', customQuery: { investorId: 'INV-1' } },
        COMPANY
      );
      expect(recipients).toHaveLength(0);
    });
  });

  describe('OVER-DENIAL CONTROLS: green on both revisions', () => {
    it('the legacy keyless row is still a recipient', async () => {
      // THE CONTROL THAT MATTERS. If the fix keyed on `stakeholderId`
      // presence this row would be dropped and the campaign would reach 2
      // instead of 3 — a real employee silently stops receiving company
      // announcements, the fail-open direction. #1990 found exactly this.
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        COMPANY
      );
      expect(emailsOf(recipients)).toContain('legacy@example.com');
      expect(recipients).toHaveLength(3);
    });

    it('still resolves recipients at all — the filter is narrowed, not disabled', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        COMPANY
      );
      expect(recipients.length).toBeGreaterThan(0);
    });
  });

  describe('REGRESSION GUARDS: #1110 tenancy survives', () => {
    it("filterType 'all' never reaches the other tenant", async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        COMPANY
      );
      expect(emailsOf(recipients)).not.toContain('foreign@other.example');
    });

    it('the read still carries the caller company', async () => {
      await bulkMessageService.getRecipientsByFilter({ filterType: 'all' }, COMPANY);
      const reads = databaseAdapter.find.mock.calls.filter(([model]) => model === 'Stakeholder');
      expect(reads).toHaveLength(1);
      expect(reads[0][1].companyId).toBe(COMPANY);
    });

    it('a missing company still resolves nobody rather than everybody', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'all' },
        undefined
      );
      expect(recipients).toEqual([]);
      expect(databaseAdapter.find).not.toHaveBeenCalled();
    });

    it('naming solely a foreign company selects nobody', async () => {
      const recipients = await bulkMessageService.getRecipientsByFilter(
        { filterType: 'company', companyIds: [OTHER_COMPANY] },
        COMPANY
      );
      expect(recipients).toEqual([]);
    });
  });

  describe('the send path inherits the fix', () => {
    it('sendBulkMessage dispatches only to stakeholders', async () => {
      // The audience is resolved inside sendBulkMessage from the message's own
      // filter, so the fix has to hold on that path and not only on the
      // preview endpoint.
      databaseAdapter.findByIdAndUpdate.mockResolvedValue({});

      const result = await bulkMessageService.sendBulkMessage({
        row_id: 'zrow_msg_1',
        bulkMessageId: 'BMSG-1',
        companyId: COMPANY,
        recipientFilter: { filterType: 'all' },
        messageType: 'email',
        subject: 'Internal note',
        content: 'Hello {{name}}',
        rateLimiting: { batchSize: 100, delayBetweenBatches: 0 },
      });

      // Before the fix: 6.
      expect(result.totalRecipients).toBe(3);
      const reached = new Set((result.recipients || []).map((r) => r.email).filter(Boolean));
      for (const inv of INVESTOR_ROWS) {
        expect(reached.has(inv.email)).toBe(false);
      }
    });
  });
});
