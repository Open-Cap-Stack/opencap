/**
 * SPV Model Founder-Led Fields Tests
 * Issue #787: Add spvType and dealLeadUserId to SPV schema (additive-only,
 * gates founder-led SPV work)
 *
 * Tests that the two new fields are purely additive: every existing SPV
 * creation/read path that never mentions them keeps working unchanged,
 * and a caller that does set them gets back exactly what it stored.
 */

jest.mock('../../../services/zerodbService', () => ({
    insertRow: jest.fn(),
    queryTable: jest.fn(),
    updateRows: jest.fn(),
    deleteRows: jest.fn(),
    deleteRowById: jest.fn(),
    initialize: jest.fn(),
    projectId: 'mock-project-id'
}));

const zerodbService = require('../../../services/zerodbService');
const SPV = require('../../../models/SPV');

describe('SPV Model - Founder-Led Fields (Issue #787)', () => {
    const makeInsertResponse = (overrides = {}) => ({
        data: [{
            row_id: 'row-1',
            row_data: {
                _id: 'spv-id-1',
                SPVID: 'spv_abc',
                Name: 'Test SPV',
                Purpose: 'Investment vehicle',
                Status: 'draft',
                ComplianceStatus: 'Compliant',
                ParentCompanyID: 'company_1',
                ...overrides
            }
        }]
    });

    const minimalData = () => ({
        Name: 'Alpha SPV',
        Purpose: 'Series A investment',
        Status: 'draft',
        ComplianceStatus: 'Compliant',
        ParentCompanyID: 'company_1'
    });

    beforeEach(() => {
        jest.clearAllMocks();
        zerodbService.insertRow.mockResolvedValue(makeInsertResponse());
        zerodbService.queryTable.mockResolvedValue({ data: [] });
        zerodbService.updateRows.mockResolvedValue({ modifiedCount: 1, matchedCount: 1 });
    });

    // -------------------------------------------------------------------------
    // New enum constant and validator are exported
    // -------------------------------------------------------------------------
    describe('new enum constant', () => {
        it('exports VALID_SPV_TYPES', () => {
            expect(SPV.VALID_SPV_TYPES).toEqual([
                'fund_lead', 'founder_self_raise', 'syndicate_lead'
            ]);
        });

        it('exposes isValidSpvType validator', () => {
            expect(SPV.validators.isValidSpvType('fund_lead')).toBe(true);
            expect(SPV.validators.isValidSpvType('founder_self_raise')).toBe(true);
            expect(SPV.validators.isValidSpvType('syndicate_lead')).toBe(true);
            expect(SPV.validators.isValidSpvType('not_a_real_type')).toBe(false);
        });
    });

    // -------------------------------------------------------------------------
    // Schema fields are additive and optional
    // -------------------------------------------------------------------------
    describe('schema - founder-led fields', () => {
        it('has spvType as an optional string enum', () => {
            expect(SPV.schema.spvType.type).toBe('string');
            expect(SPV.schema.spvType.enum).toEqual(SPV.VALID_SPV_TYPES);
            expect(SPV.schema.spvType.required).toBeUndefined();
        });

        it('has dealLeadUserId as an optional string', () => {
            expect(SPV.schema.dealLeadUserId.type).toBe('string');
            expect(SPV.schema.dealLeadUserId.required).toBeUndefined();
        });

        it('does not touch any original required field', () => {
            expect(SPV.schema.SPVID.required).toBe(true);
            expect(SPV.schema.Name.required).toBe(true);
            expect(SPV.schema.Purpose.required).toBe(true);
            expect(SPV.schema.CreationDate.required).toBe(true);
            expect(SPV.schema.Status.required).toBe(true);
            expect(SPV.schema.ParentCompanyID.required).toBe(true);
            expect(SPV.schema.ComplianceStatus.required).toBe(true);
        });
    });

    // -------------------------------------------------------------------------
    // normalizeSpvType: the real backward-compatibility contract
    // -------------------------------------------------------------------------
    describe('normalizeSpvType', () => {
        it('defaults a missing/undefined value to fund_lead', () => {
            expect(SPV.normalizeSpvType(undefined)).toBe('fund_lead');
            expect(SPV.normalizeSpvType(null)).toBe('fund_lead');
            expect(SPV.normalizeSpvType('')).toBe('fund_lead');
        });

        it('passes through an already-valid value', () => {
            expect(SPV.normalizeSpvType('founder_self_raise')).toBe('founder_self_raise');
            expect(SPV.normalizeSpvType('syndicate_lead')).toBe('syndicate_lead');
            expect(SPV.normalizeSpvType('fund_lead')).toBe('fund_lead');
        });

        it('is case-insensitive', () => {
            expect(SPV.normalizeSpvType('FOUNDER_SELF_RAISE')).toBe('founder_self_raise');
        });

        it('falls back to fund_lead for an unrecognized value rather than throwing', () => {
            expect(SPV.normalizeSpvType('something-invented')).toBe('fund_lead');
        });
    });

    // -------------------------------------------------------------------------
    // Backward compatibility: creating an SPV exactly as before still works
    // -------------------------------------------------------------------------
    describe('backward compatibility', () => {
        it('creates an SPV with only the original fields — no new fields present at all', async () => {
            const result = await SPV.create(minimalData());
            expect(result).toBeDefined();
            expect(zerodbService.insertRow).toHaveBeenCalled();

            const insertedData = zerodbService.insertRow.mock.calls[0][1];
            expect(insertedData.spvType).toBeUndefined();
            expect(insertedData.dealLeadUserId).toBeUndefined();
        });

        it('reading a pre-existing row with no spvType/dealLeadUserId does not throw and normalizes correctly', () => {
            // Simulates a real row written before this field existed.
            const legacyRow = {
                SPVID: 'spv_legacy',
                Name: 'Old SPV',
                Purpose: 'Legacy raise',
                Status: 'wired',
                ComplianceStatus: 'Compliant',
                ParentCompanyID: 'company_1'
                // spvType, dealLeadUserId: absent, same as every row before #787
            };
            expect(() => SPV.normalizeSpvType(legacyRow.spvType)).not.toThrow();
            expect(SPV.normalizeSpvType(legacyRow.spvType)).toBe('fund_lead');
        });
    });

    // -------------------------------------------------------------------------
    // create() with the new fields set
    // -------------------------------------------------------------------------
    describe('create() with founder-led fields', () => {
        it('stores spvType and dealLeadUserId alongside original fields', async () => {
            const overrides = {
                spvType: 'founder_self_raise',
                dealLeadUserId: 'user_42'
            };
            zerodbService.insertRow.mockResolvedValue(makeInsertResponse(overrides));

            const result = await SPV.create({ ...minimalData(), ...overrides });
            expect(result).toBeDefined();

            const insertedData = zerodbService.insertRow.mock.calls[0][1];
            expect(insertedData.spvType).toBe('founder_self_raise');
            expect(insertedData.dealLeadUserId).toBe('user_42');
        });

        it('stores syndicate_lead type correctly', async () => {
            const overrides = { spvType: 'syndicate_lead', dealLeadUserId: 'user_7' };
            zerodbService.insertRow.mockResolvedValue(makeInsertResponse(overrides));

            await SPV.create({ ...minimalData(), ...overrides });
            const insertedData = zerodbService.insertRow.mock.calls[0][1];
            expect(insertedData.spvType).toBe('syndicate_lead');
        });

        it('still requires Name, Purpose, ParentCompanyID even with founder-led fields present', async () => {
            await expect(SPV.create({
                Purpose: 'test',
                ParentCompanyID: 'c1',
                spvType: 'founder_self_raise'
            })).rejects.toThrow('Name is required');
        });
    });
});
