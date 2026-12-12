/**
 * File Storage Service
 *
 * Provides integration with ZeroDB API for file storage functionality
 * including upload, download, presigned URLs, metadata management,
 * versioning, and storage usage monitoring.
 *
 * Issue #30: Implement file storage integration
 */

const path = require('path');
const fs = require('fs').promises;
const zerodbService = require('./zerodbService');
const databaseAdapter = require('./databaseAdapter');
// Issue #1892: ZeroDB returns numeric fields as STRINGS (#1220) and `+`
// concatenates; `|| 0`/`|| 1` guard absence, not type. #1784 made
// utils/numericField the one definition of the rule.
const { numericField } = require('../utils/numericField');

// Maximum file size (100MB by default)
const MAX_FILE_SIZE = 100 * 1024 * 1024;

// Content type mappings
const CONTENT_TYPE_MAP = {
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.zip': 'application/zip'
};

// Default allowed file extensions
const DEFAULT_ALLOWED_TYPES = ['pdf', 'txt', 'doc', 'docx', 'xls', 'xlsx', 'csv', 'json', 'xml', 'png', 'jpg', 'jpeg', 'gif', 'zip'];

// Blocked file extensions (security)
const BLOCKED_EXTENSIONS = ['.exe', '.bat', '.cmd', '.sh', '.ps1', '.vbs', '.js', '.msi', '.dll', '.com'];

class FileStorageService {
  constructor() {
    this.maxFileSize = MAX_FILE_SIZE;
  }

  /**
   * Get content type from file extension
   * @param {string} fileName - File name with extension
   * @returns {string} - MIME content type
   */
  getContentType(fileName) {
    const ext = path.extname(fileName).toLowerCase();
    return CONTENT_TYPE_MAP[ext] || 'application/octet-stream';
  }

  /**
   * Get file extension from file name
   * @param {string} fileName - File name
   * @returns {string} - Extension without dot
   */
  getFileExtension(fileName) {
    return path.extname(fileName).toLowerCase().slice(1);
  }

  /**
   * Validate file against rules
   * @param {Object} file - File object with name and size
   * @param {Object} rules - Validation rules
   * @returns {Object} - Validation result
   */
  validateFile(file, rules = {}) {
    const { name, size } = file;
    const {
      allowedTypes = DEFAULT_ALLOWED_TYPES,
      maxSize = this.maxFileSize
    } = rules;

    // Check for path traversal attempts
    if (name.includes('..') || name.includes('/') || name.includes('\\')) {
      return { valid: false, error: 'File name contains invalid characters' };
    }

    // Check for blocked extensions
    const ext = path.extname(name).toLowerCase();
    if (BLOCKED_EXTENSIONS.includes(ext)) {
      return { valid: false, error: 'File type not allowed for security reasons' };
    }

    // Check allowed types
    const fileExt = this.getFileExtension(name);
    if (allowedTypes && allowedTypes.length > 0 && !allowedTypes.includes(fileExt)) {
      return { valid: false, error: `File type '${fileExt}' not allowed. Allowed types: ${allowedTypes.join(', ')}` };
    }

    // Check size limit
    if (size > maxSize) {
      return { valid: false, error: `File size (${size} bytes) exceeds maximum allowed (${maxSize} bytes)` };
    }

    return { valid: true };
  }

  /**
   * Upload a file to ZeroDB
   * @param {Buffer} fileBuffer - File content as buffer
   * @param {string} fileName - Original file name
   * @param {Object} options - Upload options
   * @returns {Promise<Object>} - Upload result
   */
  async uploadFile(fileBuffer, fileName, options = {}) {
    const {
      companyId,
      uploadedBy,
      category,
      metadata = {},
      allowedTypes
    } = options;

    // Validate file
    const validation = this.validateFile(
      { name: fileName, size: fileBuffer.length },
      { allowedTypes, maxSize: options.maxSize || this.maxFileSize }
    );

    if (!validation.valid) {
      if (validation.error.includes('size')) {
        throw new Error('File size exceeds maximum allowed');
      }
      if (validation.error.includes('not allowed')) {
        throw new Error('File type not allowed');
      }
      throw new Error(validation.error);
    }

    const contentType = this.getContentType(fileName);
    const fileKey = `opencap/files/${Date.now()}-${fileName}`;

    const fullMetadata = {
      ...metadata,
      companyId,
      uploadedBy,
      category,
      original_name: fileName,
      content_type: contentType
    };

    try {
      const response = await zerodbService.client.post(
        `/v1/public/zerodb/${zerodbService.projectId}/database/files`,
        {
          file_key: fileKey,
          file_name: fileName,
          content_type: contentType,
          size_bytes: fileBuffer.length,
          file_content_base64: fileBuffer.toString('base64'),
          file_metadata: fullMetadata
        }
      );

      const fileId = response.data.file_id || response.data.id || fileKey;
      return {
        id: fileId,
        fileKey: response.data.file_key || fileKey,
        fileName: response.data.file_name || fileName,
        size: response.data.size_bytes || fileBuffer.length,
        contentType: response.data.content_type || contentType,
        metadata: fullMetadata,
        createdAt: response.data.created_at || new Date().toISOString()
      };
    } catch (error) {
      if (error.code === 'ECONNABORTED') {
        throw new Error('Upload timeout: Connection timed out');
      }
      const errorDetail = error.response?.data?.detail || error.response?.data?.message || error.message;
      throw new Error(`Failed to upload file: ${errorDetail}`);
    }
  }

  /**
   * Upload a file from filesystem path
   * @param {string} filePath - Path to file
   * @param {Object} options - Upload options
   * @returns {Promise<Object>} - Upload result
   */
  async uploadFileFromPath(filePath, options = {}) {
    const fileBuffer = await fs.readFile(filePath);
    const fileName = path.basename(filePath);
    return this.uploadFile(fileBuffer, fileName, options);
  }

  /**
   * Upload multiple files in batch
   * @param {Array} files - Array of file objects with buffer and name
   * @param {Object} options - Upload options
   * @returns {Promise<Object>} - Batch upload result
   */
  async uploadMultipleFiles(files, options = {}) {
    const results = {
      successful: 0,
      failed: 0,
      files: [],
      errors: []
    };

    for (const file of files) {
      try {
        const result = await this.uploadFile(file.buffer, file.name, options);
        results.files.push(result);
        results.successful++;
      } catch (error) {
        results.failed++;
        results.errors.push({
          fileName: file.name,
          error: error.message
        });
      }
    }

    return results;
  }

  /**
   * Download a file from ZeroDB
   * @param {string} fileId - File ID
   * @param {Object} options - Download options
   * @returns {Promise<Object>} - Download result with file data or presigned URL
   */
  async downloadFile(fileId, options = {}) {
    const { includeMetadata = false, stream = false, returnUrl = false } = options;
    const axios = require('axios');

    try {
      // Issue #2301: the download_url comes from the `/download` SUB-endpoint,
      // not from `GET .../files/{id}` (which returns METADATA ONLY — no
      // download_url). Calling the bare file endpoint left download_url
      // undefined and the subsequent axios.get(undefined) failed. Fetch the
      // download URL from the correct sub-endpoint, then fetch the bytes.
      const response = await zerodbService.client.get(
        `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/download`
      );

      const { download_url, file_name, content_type, size_bytes } = response.data;

      if (returnUrl) {
        return {
          url: download_url,
          fileName: file_name,
          contentType: content_type,
          size: size_bytes
        };
      }

      // Download the actual file content
      const fileResponse = await axios.get(download_url, {
        responseType: stream ? 'stream' : 'arraybuffer'
      });

      const actualContentType = fileResponse.headers['content-type'] || content_type;

      const result = {
        data: stream ? null : fileResponse.data,
        contentType: actualContentType,
        size: size_bytes,
        fileName: file_name
      };

      if (stream) {
        result.stream = fileResponse.data;
      }

      if (includeMetadata) {
        result.metadata = { fileName: file_name, contentType: actualContentType, size: size_bytes };
      }

      return result;
    } catch (error) {
      if (error.response?.status === 404 || error.message === 'File not found') {
        throw new Error('File not found');
      }
      if (error.response?.status === 503) {
        throw new Error('Service temporarily unavailable');
      }
      if (error.response?.status === 401) {
        throw new Error('Authentication required');
      }
      if (error.message === 'File not found') throw error;
      throw new Error(`Failed to download file: ${error.message}`);
    }
  }

  /**
   * Download file directly to filesystem
   * @param {string} fileId - File ID
   * @param {string} outputPath - Path to save file
   * @returns {Promise<Object>} - Download result
   */
  async downloadFileToPath(fileId, outputPath) {
    const { data } = await this.downloadFile(fileId);
    await fs.writeFile(outputPath, data);
    return { path: outputPath, success: true };
  }

  /**
   * Generate presigned URL for file download
   * @param {string} fileId - File ID
   * @param {Object} options - URL options
   * @returns {Promise<Object>} - Presigned URL details
   */
  async getPresignedUrl(fileId, options = {}) {
    const { expiresIn = 3600 } = options;

    try {
      // Issue #2301: the download URL comes from the `/download` sub-endpoint and
      // is carried as `download_url` (the bare `GET .../files/{id}` endpoint
      // returns metadata only and has no URL). Read `download_url`, with
      // `url`/`expires_at` honoured as a fallback for any endpoint variant that
      // uses those names.
      const response = await zerodbService.client.get(
        `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/download`,
        { params: { expires_in: expiresIn } }
      );

      const url = response.data.download_url || response.data.url;

      // Prefer a server-provided expiry; otherwise derive it from the requested
      // window so callers always get a consistent `expiresAt`/`expiresIn`.
      const now = new Date();
      const expiresAt = response.data.expires_at
        ? new Date(response.data.expires_at)
        : new Date(now.getTime() + expiresIn * 1000);

      return {
        url,
        expiresAt: expiresAt.toISOString(),
        expiresIn: Math.floor((expiresAt - now) / 1000)
      };
    } catch (error) {
      if (error.response?.status === 403) {
        throw new Error('Failed to generate presigned URL: Access denied');
      }
      throw new Error(`Failed to generate presigned URL: ${error.message}`);
    }
  }

  /**
   * Generate presigned URL for file upload
   * @param {string} fileName - File name
   * @param {Object} options - URL options
   * @returns {Promise<Object>} - Presigned upload URL details
   */
  async getPresignedUploadUrl(fileName, options = {}) {
    const { contentType, maxSize, expiresIn = 900 } = options;

    const response = await zerodbService.client.post(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/presigned-upload`,
      {
        file_name: fileName,
        content_type: contentType || this.getContentType(fileName),
        max_size: maxSize,
        expires_in: expiresIn
      }
    );

    return {
      uploadUrl: response.data.upload_url,
      fileKey: response.data.file_key,
      expiresAt: response.data.expires_at
    };
  }

  /**
   * Get file metadata
   * @param {string} fileId - File ID
   * @returns {Promise<Object>} - File metadata
   */
  async getFileMetadata(fileId) {
    const response = await zerodbService.client.get(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/metadata`
    );

    return {
      id: response.data.id,
      fileName: response.data.file_name,
      contentType: response.data.content_type,
      size: response.data.size_bytes,
      metadata: response.data.file_metadata || {},
      createdAt: response.data.created_at,
      updatedAt: response.data.updated_at
    };
  }

  /**
   * Update file metadata
   * @param {string} fileId - File ID
   * @param {Object} metadata - New metadata
   * @param {Object} options - Update options
   * @returns {Promise<Object>} - Updated metadata
   */
  async updateFileMetadata(fileId, metadata, options = {}) {
    const { merge = false } = options;

    let finalMetadata = metadata;

    if (merge) {
      const existing = await zerodbService.client.get(
        `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/metadata`
      );
      finalMetadata = { ...existing.data.file_metadata, ...metadata };
    }

    const response = await zerodbService.client.patch(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/metadata`,
      { file_metadata: finalMetadata }
    );

    return {
      id: response.data.id,
      metadata: response.data.file_metadata,
      updatedAt: response.data.updated_at
    };
  }

  /**
   * Search files by metadata criteria
   * @param {Object} criteria - Search criteria
   * @param {Object} options - Search options
   * @returns {Promise<Object>} - Search results
   */
  async searchFilesByMetadata(criteria, options = {}) {
    const { skip = 0, limit = 100 } = options;

    const files = await zerodbService.listFiles(skip, limit);

    // Filter files by metadata criteria
    const matchingFiles = files.filter(file => {
      const fileMetadata = file.file_metadata || {};
      return Object.entries(criteria).every(([key, value]) => {
        return fileMetadata[key] === value;
      });
    });

    return {
      files: matchingFiles,
      total: matchingFiles.length
    };
  }

  /**
   * Create a new version of a file
   * @param {string} fileId - Original file ID
   * @param {Buffer} newContent - New file content
   * @param {Object} options - Version options
   * @returns {Promise<Object>} - New version details
   */
  async createVersion(fileId, newContent, options = {}) {
    // Issue #1596: `companyId` is supplied by the controller from the RESOLVED
    // file, and is applied regardless of preserveMetadata. With that flag false
    // the metadata below was only `{ previousVersion: fileId }` — no companyId
    // — so the new version was orphaned: invisible to listFiles (which filters
    // on metadata.companyId) and denied to every caller by resolveOwnedFile.
    const { preserveMetadata = true, companyId } = options;

    // Get original file info
    const original = await zerodbService.client.get(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/metadata`
    );

    const originalData = original.data;
// Issue #1892: read-modify-write on a value from the ZeroDB file-metadata
    // endpoint, so it concatenated and PERSISTED: 1 -> '11' -> '111', one digit
    // per upload. The `|| 1` preserves the original non-zero default.
    const newVersion = (numericField(originalData.version, 1) || 1) + 1;

    // Create new version with reference to original
    let metadata = { previousVersion: fileId };
    if (preserveMetadata && originalData.file_metadata) {
      metadata = { ...originalData.file_metadata, previousVersion: fileId };
    }
    // Tenancy is not user metadata, so it survives preserveMetadata: false.
    // Falls back to the original row's own value when the caller did not pass
    // one, so a direct service call cannot orphan a version either.
    const resolvedCompanyId = companyId || originalData.file_metadata?.companyId;
    if (resolvedCompanyId) {
      metadata.companyId = resolvedCompanyId;
    }

    const response = await zerodbService.client.post(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files`,
      {
        file: newContent,
        file_name: originalData.file_name,
        content_type: originalData.content_type,
        version: newVersion,
        parent_version: fileId,
        file_metadata: metadata
      }
    );

    return {
      id: response.data.id,
      fileName: response.data.file_name,
      version: response.data.version,
      parentVersion: response.data.parent_version,
      metadata: response.data.file_metadata
    };
  }

  /**
   * Get version history of a file
   * @param {string} fileId - File ID
   * @returns {Promise<Object>} - Version history
   */
  async getVersionHistory(fileId) {
    const response = await zerodbService.client.get(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/versions`
    );

    const versions = response.data.versions.sort((a, b) => a.version - b.version);
    const currentVersion = versions.length > 0 ? versions[versions.length - 1].version : 1;

    return {
      versions,
      currentVersion,
      totalVersions: versions.length
    };
  }

  /**
   * Restore a previous version of a file
   * @param {string} fileId - Current file ID
   * @param {number} versionNumber - Version to restore
   * @returns {Promise<Object>} - Restored file details
   */
  async restoreVersion(fileId, versionNumber) {
    const response = await zerodbService.client.post(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}/restore`,
      { version: versionNumber }
    );

    return {
      id: response.data.id,
      fileName: response.data.file_name,
      version: response.data.version,
      restoredFrom: response.data.restored_from || versionNumber
    };
  }

  /**
   * Delete a file
   * @param {string} fileId - File ID
   * @param {Object} options - Delete options
   * @returns {Promise<Object>} - Deletion result
   */
  async deleteFile(fileId, options = {}) {
    const { soft = false } = options;

    if (soft) {
      // Soft delete - mark as deleted but don't remove
      const response = await zerodbService.client.patch(
        `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}`,
        { status: 'deleted', deleted_at: new Date().toISOString() }
      );

      return {
        id: response.data.id,
        status: response.data.status,
        deletedAt: response.data.deleted_at
      };
    }

    // Hard delete
    const response = await zerodbService.client.delete(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/${fileId}`
    );

    return {
      deleted: response.data.deleted,
      id: response.data.id || fileId
    };
  }

  /**
   * Delete multiple files
   * @param {Array} fileIds - Array of file IDs
   * @param {Object} options - Delete options
   * @returns {Promise<Object>} - Batch deletion result
   */
  async deleteMultipleFiles(fileIds, options = {}) {
    const results = {
      successful: 0,
      failed: 0,
      errors: []
    };

    for (const fileId of fileIds) {
      try {
        await this.deleteFile(fileId, options);
        results.successful++;
      } catch (error) {
        results.failed++;
        results.errors.push({ fileId, error: error.message });
      }
    }

    return results;
  }

  /**
   * Get storage usage statistics
   * @param {string} companyId - Company ID (optional)
   * @returns {Promise<Object>} - Storage usage stats
   */
  async getStorageUsage(companyId) {
    const params = companyId ? { company_id: companyId } : {};

    const response = await zerodbService.client.get(
      `/v1/public/zerodb/${zerodbService.projectId}/database/files/usage`,
      { params }
    );

    const data = response.data;
    const quotaLimit = data.quota_limit || 0;
    const totalBytes = data.total_bytes || 0;

    return {
      totalBytes,
      fileCount: data.file_count,
      byContentType: data.by_content_type,
      quotaLimit,
      quotaRemaining: quotaLimit > 0 ? quotaLimit - totalBytes : null,
      quotaUsedPercent: quotaLimit > 0 ? Math.round((totalBytes / quotaLimit) * 100) : null
    };
  }

  /**
   * List files with pagination and filtering
   * @param {Object} options - List options
   * @returns {Promise<Object>} - File list
   */
  async listFiles(options = {}) {
    const { skip = 0, limit = 100, contentType, companyId } = options;

    const files = await zerodbService.listFiles(skip, limit);

    let filteredFiles = files.map(f => ({
      id: f.id,
      fileName: f.file_name,
      contentType: f.content_type,
      size: f.size_bytes,
      metadata: f.file_metadata,
      createdAt: f.created_at
    }));

    // Company scoping (#856). This listing previously had no scoping
    // mechanism at all, so every caller saw every company's files.
    //
    // zerodbService.listFiles(skip, limit) takes no filter, so the scoping is
    // applied here against the companyId that uploadFile persists into
    // file_metadata. Callers must pass companyId explicitly — it is not
    // optional, and a falsy value yields nothing rather than everything.
    if (!companyId) {
      return { files: [], total: 0 };
    }
    filteredFiles = filteredFiles.filter(
      f => f.metadata && String(f.metadata.companyId) === String(companyId)
    );

    if (contentType) {
      filteredFiles = filteredFiles.filter(f => f.contentType === contentType);
    }

    return {
      files: filteredFiles,
      total: filteredFiles.length
    };
  }
}

// Export singleton instance
module.exports = new FileStorageService();
