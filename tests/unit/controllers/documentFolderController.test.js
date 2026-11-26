/**
 * Document Folder Controller Test Suite
 *
 * Tests for Document Folder controller
 * Covers all folder CRUD operations and validation
 *
 * Issue #188: Add Document Folder Management Endpoints
 *
 * ISSUE #914 — WHY THESE FIXTURES CHANGED
 *
 * Every by-id folder handler now resolves the folder and checks tenancy before
 * acting. Fourteen cases here broke on that, and all fourteen were genuinely
 * stale rather than a regression, for one of two reasons:
 *
 * 1. The fetched folder fixture carried NO `ownerCompany`. Under #970's rule a
 *    row whose tenancy cannot be determined under any known field name is
 *    DENIED, not allowed — the "null matches everything" class fixed across
 *    #845/#846/#848/#849 and then in the shared gate itself. So these fixtures
 *    were asserting that an untenanted folder is readable by any caller, which
 *    is the bug. They now carry `ownerCompany: 'company-456'`, matching
 *    mockReq.user, which is what the row would really look like —
 *    `createFolder` has always pinned `ownerCompany` from the JWT, so no real
 *    folder created through this API lacks the field.
 * 2. The handler now calls `findByFolderId` for the pre-check, which these
 *    cases did not stub (they stubbed only `update`/`delete`/`getContents`),
 *    so the pre-check saw `undefined` and 404'd before reaching the behaviour
 *    under test. Those now stub the lookup too.
 *
 * The distinction matters: fixture (1) was encoding vulnerable behaviour as the
 * expected contract, and fixture (2) was merely incomplete. Neither indicated
 * the fix broke a legitimate path — `getFolders` without `?parentId`,
 * `createFolder` at root, and every error-propagation case still pass
 * untouched, which is the control showing the change is narrow.
 */

const DocumentFolder = require('../../../models/DocumentFolder');
const zerodbService = require('../../../services/zerodbService');

// Mock dependencies
jest.mock('../../../models/DocumentFolder');
jest.mock('../../../services/zerodbService');

// Import controller after mocks are set up
const {
    createFolder,
    getFolders,
    getFolderById,
    updateFolderById,
    deleteFolderById,
    getFolderContents
} = require('../../../controllers/documentController');

describe('Document Folder Controller', () => {
    /**
     * Issue #914: a folder the mock caller legitimately owns. `ownerCompany`
     * matches mockReq.user.companyId, and is REQUIRED — #970 denies a row whose
     * tenancy cannot be resolved under any known field name, so a fixture that
     * omits it is testing the deny path by accident.
     */
    const ownedFolder = (over = {}) => ({ folderId: 'folder-123', ownerCompany: 'company-456', ...over });

    let mockReq;
    let mockRes;
    let mockJson;
    let mockStatus;

    beforeEach(() => {
        jest.clearAllMocks();

        mockJson = jest.fn();
        mockStatus = jest.fn().mockReturnValue({ json: mockJson });
        mockRes = {
            status: mockStatus,
            json: mockJson
        };

        mockReq = {
            body: {},
            params: {},
            query: {},
            user: {
                userId: 'user-123',
                companyId: 'company-456',
                role: 'employee'
            }
        };
    });

    describe('createFolder', () => {
        it('should create a root folder successfully', async () => {
            const folderData = {
                name: 'Legal Documents',
                description: 'Company legal documents'
            };

            const createdFolder = {
                _id: 'zerodb-id-1',
                folderId: 'folder-123',
                name: 'Legal Documents',
                description: 'Company legal documents',
                path: '/Legal Documents',
                level: 0,
                ownerCompany: 'company-456',
                createdBy: 'user-123',
                parentId: null,
                createdAt: '2026-02-03T10:00:00.000Z',
                updatedAt: '2026-02-03T10:00:00.000Z'
            };

            mockReq.body = folderData;
            DocumentFolder.create = jest.fn().mockResolvedValue(createdFolder);

            await createFolder(mockReq, mockRes);

            expect(DocumentFolder.create).toHaveBeenCalledWith({
                name: 'Legal Documents',
                description: 'Company legal documents',
                metadata: {},
                parentId: null,
                ownerCompany: 'company-456',
                createdBy: 'user-123'
            });
            expect(mockStatus).toHaveBeenCalledWith(201);
            expect(mockJson).toHaveBeenCalledWith(createdFolder);
        });

        it('should create a nested folder with parent', async () => {
            const folderData = {
                name: 'Q1 2026',
                parentId: 'parent-folder-123'
            };

            const createdFolder = {
                _id: 'zerodb-id-2',
                folderId: 'folder-456',
                name: 'Q1 2026',
                path: '/Legal/Q1 2026',
                level: 1,
                parentId: 'parent-folder-123',
                ownerCompany: 'company-456',
                createdBy: 'user-123',
                createdAt: '2026-02-03T10:00:00.000Z',
                updatedAt: '2026-02-03T10:00:00.000Z'
            };

            mockReq.body = folderData;
            // Issue #914: the parent is now resolved and tenancy-checked before
            // create, so this case must present a parent the caller owns.
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(
                ownedFolder({ folderId: 'parent-folder-123', name: 'Legal' })
            );
            DocumentFolder.create = jest.fn().mockResolvedValue(createdFolder);

            await createFolder(mockReq, mockRes);

            expect(DocumentFolder.create).toHaveBeenCalledWith({
                name: 'Q1 2026',
                description: '',
                metadata: {},
                parentId: 'parent-folder-123',
                ownerCompany: 'company-456',
                createdBy: 'user-123'
            });
            expect(mockStatus).toHaveBeenCalledWith(201);
            expect(mockJson).toHaveBeenCalledWith(createdFolder);
        });

        it('should reject folder with invalid name', async () => {
            mockReq.body = { name: 'Invalid/Name' };
            DocumentFolder.create = jest.fn().mockRejectedValue(
                new Error('Folder name cannot contain special characters: / \\ : * ? " < > |')
            );

            await createFolder(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Folder name cannot contain special characters: / \\ : * ? " < > |'
                })
            }));
        });

        it('should reject folder with missing name', async () => {
            mockReq.body = { description: 'Test' };
            DocumentFolder.create = jest.fn().mockRejectedValue(
                new Error('Folder name is required')
            );

            await createFolder(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Folder name is required'
                })
            }));
        });

        it('should reject folder with non-existent parent', async () => {
            mockReq.body = { name: 'Test', parentId: 'non-existent' };
            DocumentFolder.create = jest.fn().mockRejectedValue(
                new Error('Parent folder not found')
            );

            await createFolder(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Parent folder not found'
                })
            }));
        });

        it('should reject circular folder reference', async () => {
            mockReq.body = { name: 'Test', parentId: 'folder-123' };
            // Owned parent, so the refusal below comes from the hierarchy
            // validation and not from the new #914 tenancy gate.
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.create = jest.fn().mockRejectedValue(
                new Error('Circular folder reference detected')
            );

            await createFolder(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Circular folder reference detected'
                })
            }));
        });
    });

    describe('getFolders', () => {
        it('should get all root folders for user company', async () => {
            const folders = [
                {
                    folderId: 'folder-1',
                    name: 'Legal',
                    path: '/Legal',
                    level: 0,
                    parentId: null
                },
                {
                    folderId: 'folder-2',
                    name: 'Financial',
                    path: '/Financial',
                    level: 0,
                    parentId: null
                }
            ];

            DocumentFolder.findRootFolders = jest.fn().mockResolvedValue(folders);

            await getFolders(mockReq, mockRes);

            expect(DocumentFolder.findRootFolders).toHaveBeenCalledWith('company-456');
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith({ folders });
        });

        it('should get child folders when parentId provided', async () => {
            mockReq.query = { parentId: 'folder-123' };

            const childFolders = [
                {
                    folderId: 'child-1',
                    name: 'Q1 2026',
                    path: '/Legal/Q1 2026',
                    level: 1,
                    parentId: 'folder-123'
                }
            ];

            // Issue #914: the ?parentId branch now resolves the parent and
            // checks tenancy, restoring parity with the findRootFolders branch.
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.findByParentId = jest.fn().mockResolvedValue(childFolders);

            await getFolders(mockReq, mockRes);

            expect(DocumentFolder.findByParentId).toHaveBeenCalledWith('folder-123');
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith({ folders: childFolders });
        });

        it('should return empty array if no folders found', async () => {
            DocumentFolder.findRootFolders = jest.fn().mockResolvedValue([]);

            await getFolders(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith({ folders: [] });
        });

        it('should handle errors gracefully', async () => {
            DocumentFolder.findRootFolders = jest.fn().mockRejectedValue(
                new Error('Database error')
            );

            await getFolders(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(500);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({ message: 'Database error' })
            }));
        });
    });

    describe('getFolderById', () => {
        it('should get folder by ID with breadcrumbs', async () => {
            const folder = {
                folderId: 'folder-123',
                name: 'Q1 2026',
                path: '/Legal/Q1 2026',
                level: 1,
                parentId: 'parent-123',
                // Issue #914: without this the folder is untenanted, which #970
                // correctly denies. See the file header.
                ownerCompany: 'company-456'
            };

            const breadcrumbs = [
                { folderId: 'parent-123', name: 'Legal', path: '/Legal' },
                { folderId: 'folder-123', name: 'Q1 2026', path: '/Legal/Q1 2026' }
            ];

            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(folder);
            DocumentFolder.getBreadcrumbs = jest.fn().mockResolvedValue(breadcrumbs);

            await getFolderById(mockReq, mockRes);

            expect(DocumentFolder.findByFolderId).toHaveBeenCalledWith('folder-123');
            expect(DocumentFolder.getBreadcrumbs).toHaveBeenCalledWith(folder);
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith({
                ...folder,
                breadcrumbs
            });
        });

        it('should return 404 if folder not found', async () => {
            mockReq.params = { id: 'non-existent' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(null);

            await getFolderById(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(404);
            expect(mockJson).toHaveBeenCalledWith({ success: false, error: { status: 404, message: 'Folder not found' } });
        });

        it('should handle errors', async () => {
            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockRejectedValue(
                new Error('Database error')
            );

            await getFolderById(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(500);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({ message: 'Database error' })
            }));
        });
    });

    describe('updateFolderById', () => {
        it('should update folder name', async () => {
            const updateData = { name: 'Updated Name' };
            const updatedFolder = {
                folderId: 'folder-123',
                name: 'Updated Name',
                path: '/Legal/Updated Name',
                level: 1,
                updatedAt: '2026-02-03T11:00:00.000Z'
            };

            mockReq.params = { id: 'folder-123' };
            mockReq.body = updateData;
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.update = jest.fn().mockResolvedValue(updatedFolder);

            await updateFolderById(mockReq, mockRes);

            expect(DocumentFolder.update).toHaveBeenCalledWith('folder-123', updateData);
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith(updatedFolder);
        });

        it('should update folder parent', async () => {
            const updateData = { parentId: 'new-parent-123' };
            const updatedFolder = {
                folderId: 'folder-123',
                name: 'Q1 2026',
                path: '/Financial/Q1 2026',
                level: 1,
                parentId: 'new-parent-123',
                updatedAt: '2026-02-03T11:00:00.000Z'
            };

            mockReq.params = { id: 'folder-123' };
            mockReq.body = updateData;
            // Issue #914: BOTH the folder being moved and its destination are
            // now tenancy-checked — owning the subject says nothing about
            // owning where it is going.
            DocumentFolder.findByFolderId = jest.fn()
                .mockResolvedValueOnce(ownedFolder())
                .mockResolvedValueOnce(ownedFolder({ folderId: 'new-parent-123' }));
            DocumentFolder.update = jest.fn().mockResolvedValue(updatedFolder);

            await updateFolderById(mockReq, mockRes);

            expect(DocumentFolder.update).toHaveBeenCalledWith('folder-123', updateData);
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith(updatedFolder);
        });

        it('should return 404 if folder not found', async () => {
            mockReq.params = { id: 'non-existent' };
            mockReq.body = { name: 'Test' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(null);
            DocumentFolder.update = jest.fn();

            await updateFolderById(mockReq, mockRes);

            // Issue #914: this used to be 400, because the absence surfaced as
            // a thrown Error from deep inside DocumentFolder.update and landed
            // in the generic catch. The pre-check now answers a true 404 and,
            // more importantly, refuses BEFORE the write is attempted.
            expect(mockStatus).toHaveBeenCalledWith(404);
            expect(DocumentFolder.update).not.toHaveBeenCalled();
        });

        it('should reject circular reference on parent update', async () => {
            mockReq.params = { id: 'folder-123' };
            mockReq.body = { parentId: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.update = jest.fn().mockRejectedValue(
                new Error('Circular folder reference detected')
            );

            await updateFolderById(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Circular folder reference detected'
                })
            }));
        });
    });

    describe('deleteFolderById', () => {
        it('should delete empty folder successfully', async () => {
            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.delete = jest.fn().mockResolvedValue({ deleted: 1 });

            await deleteFolderById(mockReq, mockRes);

            expect(DocumentFolder.delete).toHaveBeenCalledWith('folder-123');
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith({ message: 'Folder deleted successfully' });
        });

        it('should reject deletion of folder with subfolders', async () => {
            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.delete = jest.fn().mockRejectedValue(
                new Error('Cannot delete folder with subfolders')
            );

            await deleteFolderById(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Cannot delete folder with subfolders'
                })
            }));
        });

        it('should reject deletion of folder with documents', async () => {
            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.delete = jest.fn().mockRejectedValue(
                new Error('Cannot delete folder containing documents')
            );

            await deleteFolderById(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(400);
            expect(mockJson).toHaveBeenCalledWith(expect.objectContaining({
                success: false,
                error: expect.objectContaining({
                    message: 'Cannot delete folder containing documents'
                })
            }));
        });

        it('should return 404 if folder not found', async () => {
            mockReq.params = { id: 'non-existent' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(null);
            DocumentFolder.delete = jest.fn();

            await deleteFolderById(mockReq, mockRes);

            // Issue #914: 404 from the pre-check rather than 400 from the
            // model's thrown Error, and the destructive call never happens.
            expect(mockStatus).toHaveBeenCalledWith(404);
            expect(DocumentFolder.delete).not.toHaveBeenCalled();
        });
    });

    describe('getFolderContents', () => {
        it('should get folder contents with child folders and documents', async () => {
            const contents = {
                folder: {
                    folderId: 'folder-123',
                    name: 'Legal',
                    path: '/Legal'
                },
                childFolders: [
                    { folderId: 'child-1', name: 'Q1 2026' },
                    { folderId: 'child-2', name: 'Q2 2026' }
                ],
                documents: [
                    { id: 'doc-1', title: 'Contract.pdf' },
                    { id: 'doc-2', title: 'Agreement.pdf' }
                ],
                breadcrumbs: [
                    { folderId: 'folder-123', name: 'Legal', path: '/Legal' }
                ]
            };

            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.getContents = jest.fn().mockResolvedValue(contents);

            await getFolderContents(mockReq, mockRes);

            expect(DocumentFolder.getContents).toHaveBeenCalledWith('folder-123');
            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith(contents);
        });

        it('should return 404 if folder not found', async () => {
            mockReq.params = { id: 'non-existent' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(null);
            DocumentFolder.getContents = jest.fn();

            await getFolderContents(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(404);
            expect(mockJson).toHaveBeenCalledWith({ success: false, error: { status: 404, message: 'Folder not found' } });
            expect(DocumentFolder.getContents).not.toHaveBeenCalled();
        });

        it('should handle empty folder', async () => {
            const contents = {
                folder: {
                    folderId: 'folder-123',
                    name: 'Empty Folder',
                    path: '/Empty Folder'
                },
                childFolders: [],
                documents: [],
                breadcrumbs: [
                    { folderId: 'folder-123', name: 'Empty Folder', path: '/Empty Folder' }
                ]
            };

            mockReq.params = { id: 'folder-123' };
            DocumentFolder.findByFolderId = jest.fn().mockResolvedValue(ownedFolder());
            DocumentFolder.getContents = jest.fn().mockResolvedValue(contents);

            await getFolderContents(mockReq, mockRes);

            expect(mockStatus).toHaveBeenCalledWith(200);
            expect(mockJson).toHaveBeenCalledWith(contents);
            expect(mockJson.mock.calls[0][0].childFolders).toHaveLength(0);
            expect(mockJson.mock.calls[0][0].documents).toHaveLength(0);
        });
    });
});
