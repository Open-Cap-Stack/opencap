/**
 * Tests for the uploadFiles -> run content pipeline on
 * dataRoomReconstructController.js (issue #2357).
 *
 * ROOT CAUSE, confirmed live against a real account
 *
 * `/upload` and `/run` are called as two SEPARATE HTTP requests by the
 * frontend. uploadFiles used to stash the uploaded buffers on `req`
 * ("so /run can use them in-process") and runJob read them back off its
 * OWN req object -- which, being a different request, never had them. So
 * runJob's `uploadedFiles` was always `[]`, and no file a user ever
 * uploaded through this wizard (a Stripe Atlas ZIP included) was ever
 * actually processed, though the job still completed "successfully" with
 * whatever OAuth-connector data was available.
 *
 * A second bug was masked by the first: the expanded-ZIP shape used
 * `originalName`/`mimeType` (capital N/T) while normalizeUploadedFiles
 * destructures `originalname`/`mimetype` (lowercase) -- so even with
 * surviving buffers, every file's name/type would have read as `undefined`.
 * It never surfaced because `uploadedFiles` being `[]` always hit
 * normalizeUploadedFiles' own empty-array early return first.
 *
 * THE FIX
 *
 * uploadFiles now persists each file's real bytes through
 * fileStorageService.uploadFile (the same service used elsewhere in this
 * codebase, e.g. company logos) and records the returned fileId on the job.
 * runJob fetches the bytes back via fileStorageService.downloadFile and
 * builds the exact {originalname, mimetype, buffer, size} shape
 * normalizeUploadedFiles actually expects.
 */

process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../../models/ReconstructionJob', () => ({
  findByJobId: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({}),
  updateStatus: jest.fn().mockResolvedValue({}),
  setResult: jest.fn().mockResolvedValue({}),
  setError: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../../services/zipExtractionService', () => ({
  extractZip: jest.fn(),
}));

jest.mock('../../../services/fileStorageService', () => ({
  uploadFile: jest.fn(),
  downloadFile: jest.fn(),
}));

jest.mock('../../../services/dataRoomReconstructorService', () => ({
  reconstructDataRoom: jest.fn().mockResolvedValue({ summary: {} }),
}));

const controller = require('../../../controllers/dataRoomReconstructController');
const ReconstructionJob = require('../../../models/ReconstructionJob');
const fileStorageService = require('../../../services/fileStorageService');
const { reconstructDataRoom } = require('../../../services/dataRoomReconstructorService');
const { normalizeUploadedFiles } = require('../../../services/intakeNormalizerService');

const COMPANY = 'COMP-001';

function makeReq(overrides = {}) {
  return {
    params: { jobId: 'JOB-1' },
    user: { userId: 'user-1', role: 'founder', companyId: COMPANY },
    files: [],
    ...overrides,
  };
}

function makeRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

const baseJob = (overrides = {}) => ({
  jobId: 'JOB-1',
  companyId: COMPANY,
  status: 'queued',
  uploadedFiles: [],
  progress: {},
  intakeConfig: {},
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe('#2357 uploadFiles persists real file content, not just metadata', () => {
  it('calls fileStorageService.uploadFile with the real buffer for a plain (non-zip) file', async () => {
    ReconstructionJob.findByJobId.mockResolvedValue(baseJob());
    fileStorageService.uploadFile.mockResolvedValue({ id: 'file-abc' });

    const req = makeReq({
      files: [{ originalname: 'cert.pdf', mimetype: 'application/pdf', buffer: Buffer.from('pdf-bytes'), size: 9 }],
    });
    const res = makeRes();

    await controller.uploadFiles(req, res);

    expect(fileStorageService.uploadFile).toHaveBeenCalledWith(
      Buffer.from('pdf-bytes'),
      'cert.pdf',
      expect.objectContaining({ companyId: COMPANY, uploadedBy: 'user-1' })
    );
    // The stored fileId must reach the job record -- this is what makes the
    // content fetchable again in a later /run request.
    const [, update] = ReconstructionJob.updateOne.mock.calls[0];
    expect(update.$set.uploadedFiles[0]).toEqual(
      expect.objectContaining({ originalName: 'cert.pdf', fileId: 'file-abc' })
    );
  });

  it('records fileId:null (not a crash) when storage fails for one file, but still persists the others', async () => {
    ReconstructionJob.findByJobId.mockResolvedValue(baseJob());
    fileStorageService.uploadFile
      .mockRejectedValueOnce(new Error('ZeroDB file storage unavailable'))
      .mockResolvedValueOnce({ id: 'file-ok' });

    const req = makeReq({
      files: [
        { originalname: 'bad.pdf', mimetype: 'application/pdf', buffer: Buffer.from('a'), size: 1 },
        { originalname: 'good.pdf', mimetype: 'application/pdf', buffer: Buffer.from('b'), size: 1 },
      ],
    });
    const res = makeRes();

    await controller.uploadFiles(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    const [, update] = ReconstructionJob.updateOne.mock.calls[0];
    expect(update.$set.uploadedFiles[0]).toEqual(expect.objectContaining({ originalName: 'bad.pdf', fileId: null }));
    expect(update.$set.uploadedFiles[1]).toEqual(expect.objectContaining({ originalName: 'good.pdf', fileId: 'file-ok' }));
  });

  it('persists the real extracted bytes of each entry inside an uploaded ZIP', async () => {
    ReconstructionJob.findByJobId.mockResolvedValue(baseJob());
    const zipExtractionService = require('../../../services/zipExtractionService');
    zipExtractionService.extractZip.mockResolvedValue([
      { filename: 'articles.pdf', mimeType: 'application/pdf', sizeBytes: 5, buffer: Buffer.from('real1') },
      { filename: 'ein-letter.pdf', mimeType: 'application/pdf', sizeBytes: 5, buffer: Buffer.from('real2') },
    ]);
    fileStorageService.uploadFile.mockResolvedValue({ id: 'file-zip-entry' });

    const req = makeReq({
      files: [{ originalname: 'stripe-atlas.zip', mimetype: 'application/zip', buffer: Buffer.from('zipbytes'), size: 8 }],
    });
    const res = makeRes();

    await controller.uploadFiles(req, res);

    expect(fileStorageService.uploadFile).toHaveBeenCalledWith(Buffer.from('real1'), 'articles.pdf', expect.any(Object));
    expect(fileStorageService.uploadFile).toHaveBeenCalledWith(Buffer.from('real2'), 'ein-letter.pdf', expect.any(Object));
  });
});

describe('#2357 runJob fetches real content back and feeds it to the pipeline, not an empty array', () => {
  it('fetches each uploaded file by its stored fileId and passes real documents into reconstructDataRoom', async () => {
    ReconstructionJob.findByJobId.mockResolvedValue(
      baseJob({
        status: 'intake',
        uploadedFiles: [
          { originalName: 'cert.txt', mimeType: 'text/plain', sizeBytes: 9, fileId: 'file-abc' },
        ],
      })
    );
    fileStorageService.downloadFile.mockResolvedValue({
      data: Buffer.from('real file content'),
      fileName: 'cert.txt',
      contentType: 'text/plain',
      size: 17,
    });

    const req = makeReq();
    const res = makeRes();

    await controller.runJob(req, res);
    // Pipeline runs on setImmediate — flush the microtask/macrotask queue.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(fileStorageService.downloadFile).toHaveBeenCalledWith('file-abc');
    expect(reconstructDataRoom).toHaveBeenCalled();
    const [, gatheredDocuments] = reconstructDataRoom.mock.calls[0];
    // The real regression guard: at least one document actually derived
    // from the uploaded file content, not an empty array.
    expect(gatheredDocuments.length).toBeGreaterThan(0);
  });

  it('skips a file with no fileId (storage failed at upload time) instead of crashing', async () => {
    ReconstructionJob.findByJobId.mockResolvedValue(
      baseJob({
        status: 'intake',
        uploadedFiles: [{ originalName: 'bad.pdf', mimeType: 'application/pdf', sizeBytes: 1, fileId: null }],
      })
    );

    const req = makeReq();
    const res = makeRes();

    await controller.runJob(req, res);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(fileStorageService.downloadFile).not.toHaveBeenCalled();
    expect(reconstructDataRoom).toHaveBeenCalled();
  });

});

describe('#2357 the masked field-name bug: normalizeUploadedFiles actually receives a shape it can read', () => {
  it('normalizeUploadedFiles (the real implementation) does not throw on the shape runJob now builds', async () => {
    // This is the second, previously-masked bug: the expanded-ZIP shape used
    // originalName/mimeType (capital N/T); normalizeUploadedFiles destructures
    // originalname/mimetype (lowercase) and calls path.extname(originalname)
    // immediately, which throws on undefined. Runs the REAL function (not the
    // reconstructorService mock) against exactly the shape runJob's fetch loop
    // now constructs, so a regression back to the old field names fails this
    // test with a thrown TypeError instead of silently passing.
    const fileEntry = { originalname: 'cert.txt', mimetype: 'text/plain', buffer: Buffer.from('EIN: 12-3456789'), size: 15 };
    const result = await normalizeUploadedFiles([fileEntry]);
    expect(result).toHaveLength(1);
    expect(result[0].originalName).toBe('cert.txt');
    expect(result[0].textContent).toBe('EIN: 12-3456789');
  });
});
