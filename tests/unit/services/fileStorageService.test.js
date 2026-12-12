/**
 * File Storage Service Tests
 *
 * Tests for the ZeroDB file storage integration
 * providing document and file management functionality
 *
 * Issue #30: Implement file storage integration
 */

const fileStorageService = require('../../../services/fileStorageService');
const zerodbService = require('../../../services/zerodbService');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');

// Mock external services
jest.mock('../../../services/zerodbService');
jest.mock('axios', () => ({
  get: jest.fn(),
  post: jest.fn(),
  create: jest.fn(() => ({
    interceptors: {
      request: { use: jest.fn() },
      response: { use: jest.fn() }
    },
    get: jest.fn(),
    post: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
    patch: jest.fn()
  }))
}));
const axios = require('axios');


describe('FileStorageService', () => {
  let tempDir;
  let testFilePath;
  let testPdfPath;
  let testLargeFilePath;

  beforeAll(async () => {
    // Create temp directory for test files
    tempDir = path.join(os.tmpdir(), 'opencap-file-storage-test-' + Date.now());
    await fs.mkdir(tempDir, { recursive: true });

    // Create test files
    testFilePath = path.join(tempDir, 'test-document.txt');
    await fs.writeFile(testFilePath, 'This is test content for file storage.');

    testPdfPath = path.join(tempDir, 'test-document.pdf');
    await fs.writeFile(testPdfPath, '%PDF-1.4 fake pdf content');

    // Create a larger test file (100KB)
    testLargeFilePath = path.join(tempDir, 'large-document.txt');
    const largeContent = 'x'.repeat(100 * 1024);
    await fs.writeFile(testLargeFilePath, largeContent);
  });

  afterAll(async () => {
    // Clean up temp files
    try {
      await fs.rm(tempDir, { recursive: true });
    } catch (e) {
      // Ignore cleanup errors
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    // Reset projectId for each test
    zerodbService.projectId = 'test-project-id';
  });

  describe('File Upload', () => {
    describe('uploadFile', () => {
      it('should upload a file to ZeroDB', async () => {
        const fileBuffer = Buffer.from('Test file content');
        const fileName = 'test-document.txt';
        const options = {
          companyId: 'test-company-id-123',
          uploadedBy: 'test-company-id-123',
          category: 'financial_report'
        };

        zerodbService.client = {
          post: jest.fn().mockResolvedValue({
            data: {
              file_id: 'file-123',
              file_key: 'opencap/files/file-123.txt',
              file_name: fileName,
              size_bytes: fileBuffer.length,
              content_type: 'text/plain',
              created_at: new Date().toISOString()
            }
          })
        };

        const result = await fileStorageService.uploadFile(fileBuffer, fileName, options);

        expect(result).toBeDefined();
        expect(result.id).toBe('file-123');
        expect(result.fileName).toBe(fileName);
        expect(result.size).toBe(fileBuffer.length);
      });

      it('should upload a file from path', async () => {
        const options = {
          companyId: 'test-company-id-123',
          uploadedBy: 'test-company-id-123'
        };

        zerodbService.client = {
          post: jest.fn().mockResolvedValue({
            data: {
              file_id: 'file-456',
              file_key: 'opencap/files/file-456.txt',
              file_name: 'test-document.txt',
              size_bytes: 38,
              content_type: 'text/plain',
              created_at: new Date().toISOString()
            }
          })
        };

        const result = await fileStorageService.uploadFileFromPath(testFilePath, options);

        expect(result).toBeDefined();
        expect(result.id).toBe('file-456');
        expect(result.fileName).toBe('test-document.txt');
      });

      it('should detect content type from file extension', async () => {
        const fileBuffer = Buffer.from('Fake PDF content');
        const fileName = 'document.pdf';

        zerodbService.client = {
          post: jest.fn().mockResolvedValue({
            data: {
              file_id: 'file-789',
              content_type: 'application/pdf'
            }
          })
        };

        const result = await fileStorageService.uploadFile(fileBuffer, fileName, {});

        expect(result.contentType).toBe('application/pdf');
      });

      it('should add custom metadata to file', async () => {
        const fileBuffer = Buffer.from('Test content');
        const fileName = 'report.txt';
        const options = {
          metadata: {
            documentType: 'Q4 Report',
            year: 2024,
            confidential: true
          }
        };

        let capturedPayload;
        zerodbService.client = {
          post: jest.fn().mockImplementation((url, data) => {
            capturedPayload = data;
            return Promise.resolve({
              data: {
                file_id: 'file-meta-123',
                file_metadata: data.file_metadata || data.get?.('file_metadata')
              }
            });
          })
        };

        await fileStorageService.uploadFile(fileBuffer, fileName, options);

        expect(capturedPayload).toBeDefined();
      });

      it('should handle upload errors gracefully', async () => {
        const fileBuffer = Buffer.from('Test content');
        const fileName = 'test.txt';

        zerodbService.client = {
          post: jest.fn().mockRejectedValue(new Error('Upload failed: Network error'))
        };

        await expect(
          fileStorageService.uploadFile(fileBuffer, fileName, {})
        ).rejects.toThrow('Failed to upload file');
      });

      it('should validate file size limits', async () => {
        const oversizedBuffer = Buffer.alloc(500 * 1024 * 1024); // 500MB
        const fileName = 'huge-file.txt';

        await expect(
          fileStorageService.uploadFile(oversizedBuffer, fileName, {})
        ).rejects.toThrow('File size exceeds maximum allowed');
      });

      it('should reject invalid file types when restricted', async () => {
        const fileBuffer = Buffer.from('executable content');
        const fileName = 'virus.exe';

        await expect(
          fileStorageService.uploadFile(fileBuffer, fileName, {
            allowedTypes: ['pdf', 'txt', 'docx']
          })
        ).rejects.toThrow('File type not allowed');
      });
    });

    describe('uploadMultipleFiles', () => {
      it('should upload multiple files in batch', async () => {
        const files = [
          { buffer: Buffer.from('Content 1'), name: 'file1.txt' },
          { buffer: Buffer.from('Content 2'), name: 'file2.txt' },
          { buffer: Buffer.from('Content 3'), name: 'file3.txt' }
        ];

        zerodbService.client = {
          post: jest.fn().mockResolvedValue({
            data: { file_id: 'file-batch', file_name: 'test' }
          })
        };

        const result = await fileStorageService.uploadMultipleFiles(files, {});

        expect(result).toBeDefined();
        expect(result.successful).toBe(3);
        expect(result.failed).toBe(0);
        expect(result.files).toHaveLength(3);
      });

      it('should handle partial failures in batch upload', async () => {
        const files = [
          { buffer: Buffer.from('Content 1'), name: 'file1.txt' },
          { buffer: Buffer.from('Content 2'), name: 'file2.txt' }
        ];

        let callCount = 0;
        zerodbService.client = {
          post: jest.fn().mockImplementation(() => {
            callCount++;
            if (callCount === 2) {
              return Promise.reject(new Error('Upload failed'));
            }
            return Promise.resolve({ data: { id: `file-${callCount}` } });
          })
        };

        const result = await fileStorageService.uploadMultipleFiles(files, {});

        expect(result.successful).toBe(1);
        expect(result.failed).toBe(1);
        expect(result.errors).toHaveLength(1);
      });
    });
  });

  describe('File Download', () => {
    describe('downloadFile', () => {
      it('should download a file from ZeroDB', async () => {
        const fileId = 'file-123';
        const expectedContent = Buffer.from('Downloaded file content');

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              download_url: 'https://storage.zerodb.io/download/file-123',
              file_name: 'test.txt',
              content_type: 'text/plain',
              size_bytes: expectedContent.length
            }
          })
        };

        axios.get.mockResolvedValue({
          data: expectedContent,
          headers: {
            'content-type': 'text/plain',
            'content-length': expectedContent.length
          }
        });

        const result = await fileStorageService.downloadFile(fileId);

        expect(result).toBeDefined();
        expect(result.data).toEqual(expectedContent);
        expect(result.contentType).toBe('text/plain');
      });

      it('should download file with metadata', async () => {
        const fileId = 'file-456';

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              download_url: 'https://storage.zerodb.io/download/file-456',
              file_name: 'report.pdf',
              content_type: 'application/pdf',
              size_bytes: 7
            }
          })
        };

        axios.get.mockResolvedValue({
          data: Buffer.from('content'),
          headers: {
            'content-type': 'application/pdf'
          }
        });

        const result = await fileStorageService.downloadFile(fileId, { includeMetadata: true });

        expect(result.metadata).toBeDefined();
      });

      it('should handle file not found error', async () => {
        const fileId = 'non-existent-file';

        zerodbService.client = {
          get: jest.fn().mockRejectedValue({
            response: { status: 404, data: { message: 'File not found' } }
          })
        };

        await expect(
          fileStorageService.downloadFile(fileId)
        ).rejects.toThrow('File not found');
      });

      it('fetches download_url from the /download sub-endpoint, then the bytes (issue #2301)', async () => {
        const fileId = 'file-2301';
        const expectedContent = Buffer.from('two-step download');
        const downloadUrl = 'https://storage.zerodb.io/download/file-2301?sig=abc';

        const clientGet = jest.fn().mockResolvedValue({
          data: {
            download_url: downloadUrl,
            file_name: 'brand.png',
            content_type: 'image/png',
            size_bytes: expectedContent.length
          }
        });
        zerodbService.client = { get: clientGet };

        axios.get.mockResolvedValue({
          data: expectedContent,
          headers: { 'content-type': 'image/png' }
        });

        const result = await fileStorageService.downloadFile(fileId);

        // Step 1: the download URL is read from `.../files/{id}/download`, NOT
        // from the bare `.../files/{id}` metadata endpoint.
        expect(clientGet).toHaveBeenCalledTimes(1);
        expect(clientGet.mock.calls[0][0]).toBe(
          `/v1/public/zerodb/test-project-id/database/files/${fileId}/download`
        );
        // Step 2: the bytes are fetched from the resolved download_url.
        expect(axios.get).toHaveBeenCalledWith(
          downloadUrl,
          expect.objectContaining({ responseType: 'arraybuffer' })
        );
        expect(result.data).toEqual(expectedContent);
        expect(result.contentType).toBe('image/png');
      });

      it('should stream large files', async () => {
        const fileId = 'large-file-123';
        const mockStream = { pipe: jest.fn(), on: jest.fn() };

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              download_url: 'https://storage.zerodb.io/download/large-file-123',
              file_name: 'large.bin',
              content_type: 'application/octet-stream',
              size_bytes: 10 * 1024 * 1024
            }
          })
        };

        axios.get.mockResolvedValue({
          data: mockStream,
          headers: { 'content-type': 'application/octet-stream' }
        });

        const result = await fileStorageService.downloadFile(fileId, { stream: true });

        expect(result.stream).toBeDefined();
      });
    });

    describe('downloadFileToPath', () => {
      it('should download file directly to filesystem', async () => {
        const fileId = 'file-789';
        const outputPath = path.join(tempDir, 'downloaded-file.txt');
        const expectedContent = 'Downloaded content';

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              download_url: 'https://storage.zerodb.io/download/file-789',
              file_name: 'downloaded-file.txt',
              content_type: 'text/plain',
              size_bytes: expectedContent.length
            }
          })
        };

        axios.get.mockResolvedValue({
          data: Buffer.from(expectedContent),
          headers: { 'content-type': 'text/plain' }
        });

        const result = await fileStorageService.downloadFileToPath(fileId, outputPath);

        expect(result.path).toBe(outputPath);
        expect(result.success).toBe(true);

        // Verify file was written
        const fileContent = await fs.readFile(outputPath, 'utf-8');
        expect(fileContent).toBe(expectedContent);
      });
    });
  });

  describe('Presigned URL Generation', () => {
    describe('getPresignedUrl', () => {
      it('reads download_url from the /download sub-endpoint (issue #2301)', async () => {
        const fileId = 'file-123';

        const clientGet = jest.fn().mockResolvedValue({
          data: {
            download_url: 'https://storage.zerodb.io/presigned/abc123?token=xyz',
            expires_at: new Date(Date.now() + 3600000).toISOString()
          }
        });
        zerodbService.client = { get: clientGet };

        const result = await fileStorageService.getPresignedUrl(fileId);

        expect(clientGet.mock.calls[0][0]).toBe(
          `/v1/public/zerodb/test-project-id/database/files/${fileId}/download`
        );
        expect(result).toBeDefined();
        expect(result.url).toContain('presigned');
        expect(result.expiresAt).toBeDefined();
      });

      it('derives expiry from expiresIn when the endpoint omits expires_at', async () => {
        const fileId = 'file-no-expiry';

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: { download_url: 'https://storage.zerodb.io/presigned/no-expiry' }
          })
        };

        const result = await fileStorageService.getPresignedUrl(fileId, { expiresIn: 1800 });

        expect(result.url).toContain('presigned');
        expect(result.expiresIn).toBeGreaterThanOrEqual(1790);
        expect(result.expiresIn).toBeLessThanOrEqual(1800);
      });

      it('should generate presigned URL with custom expiration', async () => {
        const fileId = 'file-456';
        const expiresIn = 7200; // 2 hours

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              url: 'https://storage.zerodb.io/presigned/def456',
              expires_at: new Date(Date.now() + expiresIn * 1000).toISOString()
            }
          })
        };

        const result = await fileStorageService.getPresignedUrl(fileId, { expiresIn });

        expect(result).toBeDefined();
        expect(result.expiresIn).toBeGreaterThanOrEqual(expiresIn - 10);
      });

      it('should generate presigned URL for upload', async () => {
        const fileName = 'new-file.pdf';

        zerodbService.client = {
          post: jest.fn().mockResolvedValue({
            data: {
              upload_url: 'https://storage.zerodb.io/upload/presigned/xyz',
              file_key: 'opencap/files/new-file.pdf',
              expires_at: new Date(Date.now() + 900000).toISOString()
            }
          })
        };

        const result = await fileStorageService.getPresignedUploadUrl(fileName, {
          contentType: 'application/pdf',
          maxSize: 10 * 1024 * 1024
        });

        expect(result).toBeDefined();
        expect(result.uploadUrl).toContain('upload');
        expect(result.fileKey).toBeDefined();
      });

      it('should handle presigned URL errors', async () => {
        const fileId = 'invalid-file';

        zerodbService.client = {
          get: jest.fn().mockRejectedValue({
            response: { status: 403, data: { message: 'Access denied' } }
          })
        };

        await expect(
          fileStorageService.getPresignedUrl(fileId)
        ).rejects.toThrow('Failed to generate presigned URL');
      });
    });
  });

  describe('File Metadata Management', () => {
    describe('getFileMetadata', () => {
      // Issue #2303: ZeroDB removed the `/files/{id}/metadata` sub-path (404).
      // getFileMetadata now reads the BASE path `/files/{id}`, whose response
      // identifies the row as `file_id` and nests user metadata under
      // `file_metadata`. These tests mock that BASE-path shape.
      it('should retrieve file metadata from the base path', async () => {
        const fileId = 'file-123';
        const clientGet = jest.fn().mockResolvedValue({
          data: {
            file_id: fileId,
            file_key: 'opencap/files/report.pdf',
            file_name: 'report.pdf',
            content_type: 'application/pdf',
            size_bytes: 1024,
            file_metadata: {
              documentType: 'Financial Report',
              year: 2024,
              companyId: 'company-xyz'
            },
            project_id: 'proj-1',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString()
          }
        });

        zerodbService.client = { get: clientGet };
        zerodbService.projectId = 'proj-1';

        const result = await fileStorageService.getFileMetadata(fileId);

        expect(result).toBeDefined();
        expect(result.id).toBe(fileId);
        expect(result.fileKey).toBe('opencap/files/report.pdf');
        expect(result.fileName).toBe('report.pdf');
        expect(result.contentType).toBe('application/pdf');
        expect(result.size).toBe(1024);
        expect(result.metadata.documentType).toBe('Financial Report');
        // The #1074 ownership guard reads metadata.companyId; it must survive.
        expect(result.metadata.companyId).toBe('company-xyz');

        // It must hit the BASE path, NOT the removed `/metadata` sub-path.
        const calledUrl = clientGet.mock.calls[0][0];
        expect(calledUrl).toContain(`/database/files/${fileId}`);
        expect(calledUrl).not.toContain('/metadata');
      });

      it('should default metadata to an empty object for legacy rows', async () => {
        const fileId = 'file-null-meta';
        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              file_id: fileId,
              file_name: 'legacy.txt',
              content_type: 'text/plain',
              size_bytes: 10,
              file_metadata: null
            }
          })
        };

        const result = await fileStorageService.getFileMetadata(fileId);

        expect(result.id).toBe(fileId);
        expect(result.metadata).toEqual({});
      });
    });

    describe('updateFileMetadata', () => {
      // Issue #2303: ZeroDB removed every in-place metadata-write endpoint
      // (PATCH `/files/{id}/metadata` -> 404; PATCH/PUT/POST `/files/{id}` ->
      // 405). The method now fails fast with a clear, actionable error instead
      // of a confusing 404-wrapped 500.
      it('should fail with a clear error (no update endpoint exists)', async () => {
        zerodbService.client = {
          patch: jest.fn(),
          get: jest.fn()
        };

        await expect(
          fileStorageService.updateFileMetadata('file-123', { documentType: 'X' })
        ).rejects.toThrow(/cannot be updated in place/i);

        // It must not call the removed ZeroDB write paths.
        expect(zerodbService.client.patch).not.toHaveBeenCalled();
      });
    });

    describe('searchFilesByMetadata', () => {
      it('should search files by metadata criteria', async () => {
        const searchCriteria = {
          documentType: 'Financial Report',
          year: 2024
        };

        zerodbService.listFiles = jest.fn().mockResolvedValue([
          { id: 'file-1', file_metadata: { documentType: 'Financial Report', year: 2024 } },
          { id: 'file-2', file_metadata: { documentType: 'Financial Report', year: 2024 } }
        ]);

        const result = await fileStorageService.searchFilesByMetadata(searchCriteria);

        expect(result).toBeDefined();
        expect(result.files).toHaveLength(2);
      });
    });
  });

  describe('File Versioning', () => {
    describe('createVersion', () => {
      it('should create a new version of existing file', async () => {
        const originalFileId = 'file-original';
        const newContent = Buffer.from('Updated content v2');

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              id: originalFileId,
              file_name: 'document.txt',
              version: 1,
              file_metadata: { category: 'report' }
            }
          }),
          post: jest.fn().mockResolvedValue({
            data: {
              id: 'file-v2',
              file_name: 'document.txt',
              version: 2,
              parent_version: originalFileId
            }
          })
        };

        const result = await fileStorageService.createVersion(originalFileId, newContent);

        expect(result).toBeDefined();
        expect(result.version).toBe(2);
        expect(result.parentVersion).toBe(originalFileId);

        // Issue #2303: the original is read from the BASE path, not the removed
        // `/files/{id}/metadata` sub-path.
        const calledUrl = zerodbService.client.get.mock.calls[0][0];
        expect(calledUrl).toContain(`/database/files/${originalFileId}`);
        expect(calledUrl).not.toContain('/metadata');
      });

      it('should preserve metadata in new version', async () => {
        const originalFileId = 'file-original';
        const originalMetadata = { category: 'financial', year: 2024 };

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              id: originalFileId,
              file_metadata: originalMetadata,
              version: 1
            }
          }),
          post: jest.fn().mockResolvedValue({
            data: {
              id: 'file-v2',
              version: 2,
              file_metadata: { ...originalMetadata, previousVersion: originalFileId }
            }
          })
        };

        const result = await fileStorageService.createVersion(
          originalFileId,
          Buffer.from('New content'),
          { preserveMetadata: true }
        );

        expect(result.metadata.category).toBe('financial');
        expect(result.metadata.previousVersion).toBe(originalFileId);
      });
    });

    describe('getVersionHistory', () => {
      // Issue #2303: ZeroDB removed GET `/files/{id}/versions` (404). The method
      // now fails fast with a clear error rather than a 404-wrapped 500.
      it('should fail with a clear error (no versions endpoint exists)', async () => {
        zerodbService.client = { get: jest.fn() };

        await expect(
          fileStorageService.getVersionHistory('file-latest')
        ).rejects.toThrow(/version history is unavailable/i);

        expect(zerodbService.client.get).not.toHaveBeenCalled();
      });
    });

    describe('restoreVersion', () => {
      // Issue #2303: ZeroDB removed POST `/files/{id}/restore` (404). The method
      // now fails fast with a clear error rather than a 404-wrapped 500.
      it('should fail with a clear error (no restore endpoint exists)', async () => {
        zerodbService.client = { post: jest.fn() };

        await expect(
          fileStorageService.restoreVersion('file-latest', 1)
        ).rejects.toThrow(/restore is unavailable/i);

        expect(zerodbService.client.post).not.toHaveBeenCalled();
      });
    });
  });

  describe('File Deletion', () => {
    describe('deleteFile', () => {
      it('should delete a file from ZeroDB', async () => {
        const fileId = 'file-to-delete';

        zerodbService.client = {
          delete: jest.fn().mockResolvedValue({
            data: { deleted: true, id: fileId }
          })
        };

        const result = await fileStorageService.deleteFile(fileId);

        expect(result).toBeDefined();
        expect(result.deleted).toBe(true);
        expect(result.id).toBe(fileId);
      });

      it('should support soft delete option', async () => {
        const fileId = 'file-soft-delete';

        zerodbService.client = {
          patch: jest.fn().mockResolvedValue({
            data: {
              id: fileId,
              status: 'deleted',
              deleted_at: new Date().toISOString()
            }
          })
        };

        const result = await fileStorageService.deleteFile(fileId, { soft: true });

        expect(result.status).toBe('deleted');
        expect(result.deletedAt).toBeDefined();
      });
    });

    describe('deleteMultipleFiles', () => {
      it('should delete multiple files in batch', async () => {
        const fileIds = ['file-1', 'file-2', 'file-3'];

        zerodbService.client = {
          delete: jest.fn().mockResolvedValue({ data: { deleted: true } })
        };

        const result = await fileStorageService.deleteMultipleFiles(fileIds);

        expect(result.successful).toBe(3);
        expect(result.failed).toBe(0);
      });
    });
  });

  describe('Storage Usage Monitoring', () => {
    describe('getStorageUsage', () => {
      it('should retrieve storage usage statistics', async () => {
        const companyId = 'company-123';

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              total_bytes: 1073741824, // 1GB
              file_count: 150,
              by_content_type: {
                'application/pdf': { bytes: 536870912, count: 50 },
                'text/plain': { bytes: 268435456, count: 100 }
              }
            }
          })
        };

        const result = await fileStorageService.getStorageUsage(companyId);

        expect(result).toBeDefined();
        expect(result.totalBytes).toBe(1073741824);
        expect(result.fileCount).toBe(150);
        expect(result.byContentType).toBeDefined();
      });

      it('should calculate storage quota remaining', async () => {
        const companyId = 'company-456';
        const quotaLimit = 5 * 1024 * 1024 * 1024; // 5GB

        zerodbService.client = {
          get: jest.fn().mockResolvedValue({
            data: {
              total_bytes: 2 * 1024 * 1024 * 1024, // 2GB used
              quota_limit: quotaLimit
            }
          })
        };

        const result = await fileStorageService.getStorageUsage(companyId);

        expect(result.quotaRemaining).toBe(3 * 1024 * 1024 * 1024);
        expect(result.quotaUsedPercent).toBe(40);
      });
    });

    describe('listFiles', () => {
      it('should list files with pagination', async () => {
        // Files carry their owning company in file_metadata (uploadFile writes
        // it), and listFiles is now company-scoped (#856), so both the mocked
        // rows and the call must model a real caller.
        zerodbService.listFiles = jest.fn().mockResolvedValue([
          { id: 'file-1', file_name: 'doc1.pdf', file_metadata: { companyId: 'comp-1' } },
          { id: 'file-2', file_name: 'doc2.pdf', file_metadata: { companyId: 'comp-1' } }
        ]);

        const result = await fileStorageService.listFiles({
          skip: 0,
          limit: 10,
          companyId: 'comp-1'
        });

        expect(result).toBeDefined();
        expect(result.files).toHaveLength(2);
        expect(zerodbService.listFiles).toHaveBeenCalledWith(0, 10);
      });

      it('should filter files by content type', async () => {
        zerodbService.listFiles = jest.fn().mockResolvedValue([
          { id: 'file-1', file_name: 'doc1.pdf', content_type: 'application/pdf', file_metadata: { companyId: 'comp-1' } },
          { id: 'file-2', file_name: 'doc2.txt', content_type: 'text/plain' , file_metadata: { companyId: 'comp-1' } }
        ]);

        const result = await fileStorageService.listFiles({
          contentType: 'application/pdf',
          companyId: 'comp-1'
        });

        expect(result.files.every(f => f.contentType === 'application/pdf')).toBe(true);
      });
    });
  });

  describe('File Validation', () => {
    describe('validateFile', () => {
      it('should validate file against allowed types', () => {
        const file = { name: 'document.pdf', size: 1024 };
        const rules = { allowedTypes: ['pdf', 'docx', 'txt'] };

        const result = fileStorageService.validateFile(file, rules);

        expect(result.valid).toBe(true);
      });

      it('should reject files exceeding size limit', () => {
        const file = { name: 'large.pdf', size: 100 * 1024 * 1024 };
        const rules = { maxSize: 50 * 1024 * 1024 };

        const result = fileStorageService.validateFile(file, rules);

        expect(result.valid).toBe(false);
        expect(result.error).toContain('size');
      });

      it('should validate file name for malicious patterns', () => {
        const file = { name: '../../../etc/passwd', size: 100 };

        const result = fileStorageService.validateFile(file, {});

        expect(result.valid).toBe(false);
        expect(result.error).toContain('invalid');
      });
    });
  });

  describe('Error Handling', () => {
    it('should handle network timeout errors', async () => {
      zerodbService.client = {
        post: jest.fn().mockRejectedValue({ code: 'ECONNABORTED', message: 'Timeout' })
      };

      await expect(
        fileStorageService.uploadFile(Buffer.from('test'), 'test.txt', {})
      ).rejects.toThrow('Upload timeout');
    });

    it('should handle ZeroDB service unavailable', async () => {
      zerodbService.client = {
        get: jest.fn().mockRejectedValue({
          response: { status: 503, data: { message: 'Service unavailable' } }
        })
      };

      await expect(
        fileStorageService.downloadFile('file-123')
      ).rejects.toThrow('Service temporarily unavailable');
    });

    it('should handle authentication errors', async () => {
      zerodbService.client = {
        get: jest.fn().mockRejectedValue({
          response: { status: 401, data: { message: 'Unauthorized' } }
        })
      };

      await expect(
        fileStorageService.downloadFile('file-123')
      ).rejects.toThrow('Authentication required');
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #856 — GET /files had no company scoping mechanism at all
// ---------------------------------------------------------------------------

/**
 * listFiles previously took only { skip, limit, contentType } — there was no
 * companyId parameter anywhere, not even an optional one. Every caller saw
 * every company's files.
 *
 * `zerodbService.listFiles(skip, limit)` takes no filter, so scoping is
 * applied here against the companyId that uploadFile persists into
 * file_metadata. companyId is required: a falsy value yields nothing rather
 * than everything.
 */
describe('listFiles company scoping (#856)', () => {
  const rows = [
    { id: 'f-1', file_name: 'ours.pdf', content_type: 'application/pdf', file_metadata: { companyId: 'comp-1' } },
    { id: 'f-2', file_name: 'theirs.pdf', content_type: 'application/pdf', file_metadata: { companyId: 'comp-2' } },
    { id: 'f-3', file_name: 'orphan.pdf', content_type: 'application/pdf', file_metadata: {} },
    { id: 'f-4', file_name: 'nometa.pdf', content_type: 'application/pdf' },
  ];

  beforeEach(() => {
    zerodbService.listFiles = jest.fn().mockResolvedValue(rows);
  });

  it('returns only the caller company files', async () => {
    const result = await fileStorageService.listFiles({ companyId: 'comp-1' });

    expect(result.files.map((f) => f.id)).toEqual(['f-1']);
    expect(result.total).toBe(1);
  });

  it('never returns another company files', async () => {
    const result = await fileStorageService.listFiles({ companyId: 'comp-2' });

    expect(result.files.map((f) => f.id)).toEqual(['f-2']);
  });

  it.each([
    ['undefined companyId', undefined],
    ['null companyId', null],
    ['empty-string companyId', ''],
  ])('returns nothing for %s rather than everything', async (_label, companyId) => {
    const result = await fileStorageService.listFiles({ companyId });

    expect(result.files).toEqual([]);
    expect(result.total).toBe(0);
  });

  it('returns nothing when no options are passed at all', async () => {
    const result = await fileStorageService.listFiles();

    expect(result.files).toEqual([]);
  });

  it('excludes files whose metadata carries no companyId', async () => {
    const result = await fileStorageService.listFiles({ companyId: 'comp-1' });

    expect(result.files.map((f) => f.id)).not.toContain('f-3');
    expect(result.files.map((f) => f.id)).not.toContain('f-4');
  });

  it('still applies the contentType filter within the company scope', async () => {
    zerodbService.listFiles = jest.fn().mockResolvedValue([
      { id: 'f-1', content_type: 'application/pdf', file_metadata: { companyId: 'comp-1' } },
      { id: 'f-5', content_type: 'image/png', file_metadata: { companyId: 'comp-1' } },
    ]);

    const result = await fileStorageService.listFiles({
      companyId: 'comp-1',
      contentType: 'image/png',
    });

    expect(result.files.map((f) => f.id)).toEqual(['f-5']);
  });
});
