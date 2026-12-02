/**
 * DocumentAuditService Tests
 *
 * Issue #102: Add Document Audit Trail
 *
 * Comprehensive tests for the document audit service.
 */

const DocumentAuditService = require('../../../services/documentAuditService');
const databaseAdapter = require('../../../services/databaseAdapter');

// Mock the database adapter
jest.mock('../../../services/databaseAdapter', () => ({
  initialized: true,
  create: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
  count: jest.fn()
}));

describe('DocumentAuditService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('logAction', () => {
    const validLogParams = {
      documentId: 'doc-123',
      actionType: 'viewed',
      actor: {
        userId: 'user-456',
        email: 'user@example.com',
        name: 'Test User',
        role: 'admin'
      },
      ipAddress: '192.168.1.1',
      userAgent: 'Mozilla/5.0'
    };

    it('should log an action successfully', async () => {
      const mockCreatedEntry = {
        auditId: 'audit-123',
        ...validLogParams,
        timestamp: new Date()
      };

      databaseAdapter.create.mockResolvedValue(mockCreatedEntry);

      const result = await DocumentAuditService.logAction(validLogParams);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          documentId: validLogParams.documentId,
          actionType: validLogParams.actionType,
          actor: expect.objectContaining({
            userId: validLogParams.actor.userId
          }),
          ipAddress: validLogParams.ipAddress
        })
      );
      expect(result).toEqual(mockCreatedEntry);
    });

    it('should throw error when documentId is missing', async () => {
      const params = { ...validLogParams };
      delete params.documentId;

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('documentId is required');
    });

    it('should throw error when actionType is missing', async () => {
      const params = { ...validLogParams };
      delete params.actionType;

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('actionType is required');
    });

    it('should throw error when actionType is invalid', async () => {
      const params = { ...validLogParams, actionType: 'invalid_action' };

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('Invalid actionType');
    });

    it('should throw error when actor is missing', async () => {
      const params = { ...validLogParams };
      delete params.actor;

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('actor with userId is required');
    });

    it('should throw error when actor.userId is missing', async () => {
      const params = { ...validLogParams, actor: { email: 'test@example.com' } };

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('actor with userId is required');
    });

    it('should throw error when ipAddress is missing', async () => {
      const params = { ...validLogParams };
      delete params.ipAddress;

      await expect(DocumentAuditService.logAction(params)).rejects.toThrow('ipAddress is required');
    });

    it('should log action with changes', async () => {
      const params = {
        ...validLogParams,
        actionType: 'edited',
        changes: [
          { field: 'name', previousValue: 'Old', newValue: 'New' }
        ],
        previousValues: { name: 'Old' },
        newValues: { name: 'New' }
      };

      databaseAdapter.create.mockResolvedValue({ auditId: 'audit-123', ...params });

      await DocumentAuditService.logAction(params);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          changes: params.changes,
          previousValues: params.previousValues,
          newValues: params.newValues
        })
      );
    });

    it('should log action with metadata', async () => {
      const params = {
        ...validLogParams,
        metadata: {
          companyId: 'company-789',
          sessionId: 'session-abc',
          reason: 'Regular review'
        }
      };

      databaseAdapter.create.mockResolvedValue({ auditId: 'audit-123', ...params });

      await DocumentAuditService.logAction(params);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          metadata: expect.objectContaining({
            companyId: params.metadata.companyId,
            sessionId: params.metadata.sessionId,
            reason: params.metadata.reason
          })
        })
      );
    });

    it('should log action with sharedWith details', async () => {
      const params = {
        ...validLogParams,
        actionType: 'shared',
        sharedWith: {
          users: ['user-1', 'user-2'],
          emails: ['external@example.com'],
          accessLevel: 'view'
        }
      };

      databaseAdapter.create.mockResolvedValue({ auditId: 'audit-123', ...params });

      await DocumentAuditService.logAction(params);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          sharedWith: expect.objectContaining({
            users: params.sharedWith.users,
            accessLevel: 'view'
          })
        })
      );
    });

    it('should log action with signature details', async () => {
      const params = {
        ...validLogParams,
        actionType: 'signed',
        signatureDetails: {
          signatureId: 'sig-123',
          signatureType: 'electronic'
        }
      };

      databaseAdapter.create.mockResolvedValue({ auditId: 'audit-123', ...params });

      await DocumentAuditService.logAction(params);

      expect(databaseAdapter.create).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          signatureDetails: expect.objectContaining({
            signatureId: 'sig-123',
            signatureType: 'electronic'
          })
        })
      );
    });
  });

  describe('getAuditTrail', () => {
    it('should get audit trail for a document', async () => {
      const documentId = 'doc-123';
      const mockEntries = [
        { auditId: 'audit-1', documentId, actionType: 'viewed' },
        { auditId: 'audit-2', documentId, actionType: 'edited' }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.getAuditTrail(documentId);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        { documentId },
        expect.objectContaining({ sort: { timestamp: -1 } })
      );
      expect(result).toEqual(mockEntries);
    });

    it('should throw error when documentId is missing', async () => {
      await expect(DocumentAuditService.getAuditTrail()).rejects.toThrow('documentId is required');
    });

    it('should filter by actionType', async () => {
      const documentId = 'doc-123';
      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getAuditTrail(documentId, { actionType: 'viewed' });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        { documentId, actionType: 'viewed' },
        expect.any(Object)
      );
    });

    it('should filter by date range', async () => {
      const documentId = 'doc-123';
      const startDate = '2024-01-01';
      const endDate = '2024-01-31';

      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getAuditTrail(documentId, { startDate, endDate });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          documentId,
          timestamp: {
            $gte: expect.any(Date),
            $lte: expect.any(Date)
          }
        }),
        expect.any(Object)
      );
    });

    it('should apply pagination', async () => {
      const documentId = 'doc-123';
      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getAuditTrail(documentId, { limit: 10, skip: 20 });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        { documentId },
        expect.objectContaining({ limit: 10, skip: 20 })
      );
    });
  });

  describe('getAuditByUser', () => {
    it('should get audit entries for a user', async () => {
      const userId = 'user-456';
      const mockEntries = [
        { auditId: 'audit-1', 'actor.userId': userId, actionType: 'created' },
        { auditId: 'audit-2', 'actor.userId': userId, actionType: 'viewed' }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.getAuditByUser(userId);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        { 'actor.userId': userId },
        expect.objectContaining({ sort: { timestamp: -1 } })
      );
      expect(result).toEqual(mockEntries);
    });

    it('should throw error when userId is missing', async () => {
      await expect(DocumentAuditService.getAuditByUser()).rejects.toThrow('userId is required');
    });

    it('should filter by documentId', async () => {
      const userId = 'user-456';
      const documentId = 'doc-123';

      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getAuditByUser(userId, { documentId });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        { 'actor.userId': userId, documentId },
        expect.any(Object)
      );
    });
  });

  describe('getAuditByDateRange', () => {
    it('should get audit entries by date range', async () => {
      const startDate = '2024-01-01';
      const endDate = '2024-01-31';
      const mockEntries = [
        { auditId: 'audit-1', timestamp: new Date('2024-01-15') }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.getAuditByDateRange(startDate, endDate);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          timestamp: {
            $gte: expect.any(Date),
            $lte: expect.any(Date)
          }
        }),
        expect.any(Object)
      );
      expect(result).toEqual(mockEntries);
    });

    it('should throw error when dates are missing', async () => {
      await expect(DocumentAuditService.getAuditByDateRange()).rejects.toThrow('startDate and endDate are required');
      await expect(DocumentAuditService.getAuditByDateRange('2024-01-01')).rejects.toThrow('startDate and endDate are required');
    });

    it('should filter by companyId', async () => {
      const startDate = '2024-01-01';
      const endDate = '2024-01-31';
      const companyId = 'company-789';

      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getAuditByDateRange(startDate, endDate, { companyId });

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          'metadata.companyId': companyId
        }),
        expect.any(Object)
      );
    });
  });

  describe('generateAuditReport', () => {
    it('should generate a comprehensive audit report', async () => {
      const params = {
        companyId: 'company-789',
        startDate: '2024-01-01',
        endDate: '2024-01-31'
      };

      // Issue #1260: these fixtures carried `metadata: {}` — no tenancy at
      // all — which no longer matches what the write paths produce.
      // documentAuditMiddleware.buildMetadata sets
      // `companyId: resolveTargetCompanyId(req)` and
      // documentAuditController.logAuditEntry falls back to
      // `req.user.companyId`, so every real row records its company. The
      // report now scopes in JavaScript rather than trusting a dotted ZeroDB
      // filter key to be honoured server-side, so a row with no resolvable
      // company is undeterminable tenancy and is dropped (#970) — the same way
      // #1214's already-merged getAuditTrail treats it in this file. Given
      // tenancy its real shape here so the fixture exercises the REPORTING
      // logic; the undeterminable-tenancy branch has its own test below.
      const mockEntries = [
        {
          auditId: 'audit-1',
          documentId: 'doc-1',
          actionType: 'viewed',
          actor: { userId: 'user-1', name: 'User 1', email: 'user1@example.com' },
          timestamp: new Date('2024-01-15'),
          metadata: { companyId: 'company-789' }
        },
        {
          auditId: 'audit-2',
          documentId: 'doc-1',
          actionType: 'edited',
          actor: { userId: 'user-1', name: 'User 1', email: 'user1@example.com' },
          timestamp: new Date('2024-01-16'),
          metadata: { companyId: 'company-789' }
        },
        {
          auditId: 'audit-3',
          documentId: 'doc-2',
          actionType: 'deleted',
          actor: { userId: 'user-2', name: 'User 2', email: 'user2@example.com' },
          timestamp: new Date('2024-01-20'),
          metadata: { companyId: 'company-789', reason: 'Outdated' }
        }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.generateAuditReport(params);

      expect(result).toHaveProperty('reportId');
      expect(result).toHaveProperty('reportType', 'comprehensive');
      expect(result).toHaveProperty('generatedAt');
      expect(result).toHaveProperty('period');
      expect(result).toHaveProperty('companyId', params.companyId);
      expect(result).toHaveProperty('summary');
      expect(result.summary.totalActions).toBe(3);
      expect(result.summary.uniqueUsers).toBe(2);
      expect(result.summary.uniqueDocuments).toBe(2);
      expect(result.summary.highRiskActionsCount).toBe(1); // deleted
    });

    it('should throw error when companyId is missing', async () => {
      await expect(DocumentAuditService.generateAuditReport({
        startDate: '2024-01-01',
        endDate: '2024-01-31'
      })).rejects.toThrow('companyId is required');
    });

    it('should throw error when dates are missing', async () => {
      await expect(DocumentAuditService.generateAuditReport({
        companyId: 'company-789'
      })).rejects.toThrow('startDate and endDate are required');
    });

    it('should identify high-risk activities', async () => {
      const params = {
        companyId: 'company-789',
        startDate: '2024-01-01',
        endDate: '2024-01-31'
      };

      // Issue #1260: tenancy added for the same reason as the fixture above.
      const co = { companyId: 'company-789' };
      const mockEntries = [
        { auditId: 'a1', actionType: 'deleted', actor: { userId: 'u1' }, timestamp: new Date(), metadata: co },
        { auditId: 'a2', actionType: 'access_granted', actor: { userId: 'u1' }, timestamp: new Date(), metadata: co },
        { auditId: 'a3', actionType: 'access_revoked', actor: { userId: 'u1' }, timestamp: new Date(), metadata: co },
        { auditId: 'a4', actionType: 'shared', actor: { userId: 'u1' }, timestamp: new Date(), metadata: co },
        { auditId: 'a5', actionType: 'viewed', actor: { userId: 'u1' }, timestamp: new Date(), metadata: co }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.generateAuditReport(params);

      expect(result.summary.highRiskActionsCount).toBe(4);
      expect(result.highRiskActivities.length).toBe(4);
    });

    /**
     * Issue #1260: pin the consequence of scoping the report in JavaScript, so
     * it is a visible decision rather than something a reader discovers from a
     * confusing empty report.
     *
     * An audit row with no resolvable company is DROPPED for a company-scoped
     * caller, per #970 (undeterminable tenancy denies) and consistent with
     * #1214's already-merged getAuditTrail in this same service. The tradeoff
     * is deliberate: any row written before documentAuditMiddleware recorded a
     * companyId becomes invisible to the report, which is the safe direction —
     * the alternative is attributing an unattributable action to whichever
     * company happens to be asking, in a document the company attests to.
     */
    it('drops rows with no resolvable company rather than attributing them to the caller', async () => {
      databaseAdapter.find.mockResolvedValue([
        { auditId: 'legacy-1', actionType: 'viewed', actor: { userId: 'u1' }, timestamp: new Date(), metadata: {} },
        { auditId: 'own-1', actionType: 'viewed', actor: { userId: 'u1' }, timestamp: new Date(), metadata: { companyId: 'company-789' } }
      ]);

      const result = await DocumentAuditService.generateAuditReport({
        companyId: 'company-789',
        startDate: '2024-01-01',
        endDate: '2024-01-31'
      });

      expect(result.summary.totalActions).toBe(1);
    });
  });

  describe('searchAuditTrail', () => {
    it('should search with various filters', async () => {
      const searchParams = {
        documentId: 'doc-123',
        userId: 'user-456',
        actionType: 'viewed',
        companyId: 'company-789',
        limit: 50
      };

      // Issue #1260: tenancy added — searchAuditTrail now decides scope in
      // JavaScript over the rows read back, so a fixture row with no
      // metadata.companyId is dropped as undeterminable (#970) and this
      // assertion would see an empty list. Real rows always carry it.
      const mockResults = [
        { auditId: 'audit-1', actionType: 'viewed', metadata: { companyId: 'company-789' } }
      ];
      databaseAdapter.find.mockResolvedValue(mockResults);
      databaseAdapter.count.mockResolvedValue(1);

      const result = await DocumentAuditService.searchAuditTrail(searchParams);

      expect(result).toHaveProperty('results', mockResults);
      expect(result).toHaveProperty('pagination');
      expect(result.pagination).toHaveProperty('total', 1);
      expect(result.pagination).toHaveProperty('limit', 50);
      expect(result.pagination).toHaveProperty('hasMore', false);
    });

    it('should support multiple action types', async () => {
      const searchParams = {
        actionType: ['viewed', 'edited', 'downloaded']
      };

      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.count.mockResolvedValue(0);

      await DocumentAuditService.searchAuditTrail(searchParams);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          actionType: { $in: ['viewed', 'edited', 'downloaded'] }
        }),
        expect.any(Object)
      );
    });

    // Issue #1979 defect 2 / #2017 site 4. The previous case asserted only
    // that a `$or` of `$regex` terms was BUILT and passed to the adapter — a
    // filter ZeroDB implements neither half of, so the real search returned
    // zero rows locally and every row remotely while this stayed green. These
    // assert which entries come BACK and what the pagination says about them.
    describe('keyword search (#1979 defect 2)', () => {
      const CO = 'company-789';
      const entry = (auditId, over = {}) => ({
        auditId,
        actionType: 'viewed',
        actor: { userId: 'u', email: 'someone@example.com', name: 'Someone' },
        metadata: { companyId: CO },
        ...over
      });

      it('sends no $or / $regex to the store and no store-side paging', async () => {
        databaseAdapter.find.mockResolvedValue([]);

        await DocumentAuditService.searchAuditTrail({ keyword: 'admin', companyId: CO, limit: 10, skip: 20 });

        const [table, query, options] = databaseAdapter.find.mock.calls[0];
        expect(table).toBe('DocumentAuditTrail');
        expect(query).toEqual({ 'metadata.companyId': CO });
        expect(JSON.stringify(query)).not.toMatch(/\$or|\$regex/);
        expect(options.skip).toBeUndefined();
        const { KEYWORD_SEARCH_SCAN_LIMIT } = require('../../../utils/keywordSearch');
        expect(options.limit).toBe(KEYWORD_SEARCH_SCAN_LIMIT);
        expect(options.sort).toEqual({ timestamp: -1 });
        // total comes from the matched set, not a count() given the same
        // filter the find could not honour either.
        expect(databaseAdapter.count).not.toHaveBeenCalled();
      });

      it('finds a keyword in metadata.reason, actor.email or actor.name, case-insensitively', async () => {
        databaseAdapter.find.mockResolvedValue([
          entry('by-reason', { metadata: { companyId: CO, reason: 'ADMIN override' } }),
          entry('by-email', { actor: { email: 'admin@acme.test', name: 'X' } }),
          entry('by-name', { actor: { email: 'x@y.z', name: 'Site Admin' } }),
          entry('miss')
        ]);

        const result = await DocumentAuditService.searchAuditTrail({ keyword: 'admin', companyId: CO });

        expect(result.results.map((e) => e.auditId)).toEqual(['by-reason', 'by-email', 'by-name']);
        expect(result.pagination.total).toBe(3);
        expect(result.pagination.hasMore).toBe(false);
      });

      it('excludes entries that match on none of the searched fields', async () => {
        databaseAdapter.find.mockResolvedValue([
          entry('a', { actionType: 'admin' }), // actionType is not a searched field
          entry('b', { documentId: 'admin-doc' })
        ]);

        const result = await DocumentAuditService.searchAuditTrail({ keyword: 'admin', companyId: CO });

        expect(result.results).toEqual([]);
        expect(result.pagination.total).toBe(0);
        expect(result.pagination.hasMore).toBe(false);
      });

      it('never returns another company entry, even one that matches the keyword', async () => {
        databaseAdapter.find.mockResolvedValue([
          entry('mine', { metadata: { companyId: CO, reason: 'wire transfer' } }),
          entry('theirs', { metadata: { companyId: 'company-other', reason: 'wire transfer' } }),
          entry('untenanted', { metadata: { reason: 'wire transfer' } })
        ]);

        const result = await DocumentAuditService.searchAuditTrail({ keyword: 'wire', companyId: CO });

        expect(result.results.map((e) => e.auditId)).toEqual(['mine']);
        // The other tenant's match must not leak into the count either.
        expect(result.pagination.total).toBe(1);
      });

      it('paginates AFTER filtering: page 2 is correct when matches are sparse', async () => {
        // 12 rows, matches at positions 1, 4, 7, 10 (every third). Paging the
        // raw set first (skip 2, limit 2 => rows 2-3) would return no match at
        // all; paging the matched set returns the 3rd and 4th match.
        const rows = Array.from({ length: 12 }, (_, i) =>
          entry(`e${i}`, i % 3 === 1 ? { metadata: { companyId: CO, reason: `needle ${i}` } } : {})
        );
        databaseAdapter.find.mockResolvedValue(rows);

        const page1 = await DocumentAuditService.searchAuditTrail({ keyword: 'needle', companyId: CO, limit: 2, skip: 0 });
        expect(page1.results.map((e) => e.auditId)).toEqual(['e1', 'e4']);
        expect(page1.pagination).toEqual({ total: 4, limit: 2, skip: 0, hasMore: true, scanTruncated: false });

        const page2 = await DocumentAuditService.searchAuditTrail({ keyword: 'needle', companyId: CO, limit: 2, skip: 2 });
        expect(page2.results.map((e) => e.auditId)).toEqual(['e7', 'e10']);
        expect(page2.pagination).toEqual({ total: 4, limit: 2, skip: 2, hasMore: false, scanTruncated: false });
      });

      it('flags scanTruncated when the scan hit its row cap', async () => {
        const { KEYWORD_SEARCH_SCAN_LIMIT } = require('../../../utils/keywordSearch');
        databaseAdapter.find.mockResolvedValue(
          Array.from({ length: KEYWORD_SEARCH_SCAN_LIMIT }, (_, i) => entry(`e${i}`))
        );

        const result = await DocumentAuditService.searchAuditTrail({ keyword: 'someone', companyId: CO, limit: 5 });

        expect(result.results).toHaveLength(5);
        expect(result.pagination.total).toBe(KEYWORD_SEARCH_SCAN_LIMIT);
        expect(result.pagination.scanTruncated).toBe(true);
      });

      it('leaves the non-keyword path on store-side paging + count, unchanged', async () => {
        databaseAdapter.find.mockResolvedValue([entry('a')]);
        databaseAdapter.count.mockResolvedValue(1);

        await DocumentAuditService.searchAuditTrail({ companyId: CO, limit: 10, skip: 5 });

        expect(databaseAdapter.find).toHaveBeenCalledWith(
          'DocumentAuditTrail',
          { 'metadata.companyId': CO },
          { sort: { timestamp: -1 }, limit: 10, skip: 5 }
        );
        expect(databaseAdapter.count).toHaveBeenCalled();
      });
    });

    it('should handle empty search params', async () => {
      databaseAdapter.find.mockResolvedValue([]);
      databaseAdapter.count.mockResolvedValue(0);

      const result = await DocumentAuditService.searchAuditTrail();

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        {},
        expect.objectContaining({ limit: 100, skip: 0 })
      );
      expect(result.pagination.limit).toBe(100);
    });
  });

  describe('getDocumentActionStats', () => {
    it('should get action statistics for a document', async () => {
      const documentId = 'doc-123';
      const mockEntries = [
        { actionType: 'viewed', actor: { userId: 'u1' }, timestamp: new Date('2024-01-01') },
        { actionType: 'viewed', actor: { userId: 'u2' }, timestamp: new Date('2024-01-02') },
        { actionType: 'viewed', actor: { userId: 'u1' }, timestamp: new Date('2024-01-03') },
        { actionType: 'edited', actor: { userId: 'u1' }, timestamp: new Date('2024-01-04') },
        { actionType: 'downloaded', actor: { userId: 'u3' }, timestamp: new Date('2024-01-05') }
      ];

      databaseAdapter.find.mockResolvedValue(mockEntries);

      const result = await DocumentAuditService.getDocumentActionStats(documentId);

      expect(result).toHaveProperty('documentId', documentId);
      expect(result).toHaveProperty('totalActions', 5);
      expect(result.actionCounts).toEqual({
        viewed: 3,
        edited: 1,
        downloaded: 1
      });
      expect(result).toHaveProperty('uniqueUserCount', 3);
      expect(result).toHaveProperty('firstAction');
      expect(result).toHaveProperty('lastAction');
    });

    it('should throw error when documentId is missing', async () => {
      await expect(DocumentAuditService.getDocumentActionStats()).rejects.toThrow('documentId is required');
    });

    it('should support date range filtering', async () => {
      const documentId = 'doc-123';
      const startDate = '2024-01-01';
      const endDate = '2024-01-31';

      databaseAdapter.find.mockResolvedValue([]);

      await DocumentAuditService.getDocumentActionStats(documentId, startDate, endDate);

      expect(databaseAdapter.find).toHaveBeenCalledWith(
        'DocumentAuditTrail',
        expect.objectContaining({
          documentId,
          timestamp: {
            $gte: expect.any(Date),
            $lte: expect.any(Date)
          }
        }),
        expect.any(Object)
      );
    });
  });

  describe('getActionTypes', () => {
    it('should return list of valid action types', () => {
      const actionTypes = DocumentAuditService.getActionTypes();

      expect(Array.isArray(actionTypes)).toBe(true);
      expect(actionTypes).toContain('created');
      expect(actionTypes).toContain('viewed');
      expect(actionTypes).toContain('downloaded');
      expect(actionTypes).toContain('edited');
      expect(actionTypes).toContain('signed');
      expect(actionTypes).toContain('shared');
      expect(actionTypes).toContain('deleted');
      expect(actionTypes).toContain('restored');
    });

    it('should return a copy (not mutable reference)', () => {
      const actionTypes1 = DocumentAuditService.getActionTypes();
      const actionTypes2 = DocumentAuditService.getActionTypes();

      actionTypes1.push('custom_action');

      expect(actionTypes2).not.toContain('custom_action');
    });
  });
});
