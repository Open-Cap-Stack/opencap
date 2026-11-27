'use strict';

/**
 * A presigned URL's lifetime is bounded server-side (#1607)
 *
 * WHY THIS EXISTS
 *
 * getPresignedUrl took its expiry straight from the query string:
 *
 *     const expiresIn = parseInt(req.query.expiresIn, 10) || 3600;
 *
 * and passed it through the service to ZeroDB's file-URL endpoint as
 * `expires_in`, with no clamp at either layer.
 *
 * #1607 is right that the AUTHORIZATION here is sound — resolveOwnedFile runs
 * before the mint, and the controller's own header comment correctly calls this
 * the highest-stakes handler in the file because "the credential outlives the
 * request, so a cross-tenant mint cannot be walked back".
 *
 * This is the other dimension of that same risk. A correctly-authorised signed
 * URL with a 1000-year lifetime is still a durable credential that outlives any
 * session, password rotation, role change or offboarding of the user who minted
 * it — closer to #1218's long-lived-minted-credential concern than to an IDOR.
 *
 * THREE INPUTS, NOT ONE
 *
 * #1607 names the unbounded-maximum case. Measuring `parseInt(v, 10) || 3600`
 * across realistic inputs turns up two more it does not:
 *
 *     '31536000000' -> 31536000000   (1000 years — the reported case)
 *     '-1'          -> -1            NEGATIVE passes straight through
 *     '1e9'         -> 1             silently becomes ONE SECOND
 *     '0'           -> 3600          (falsy, so defaulted — fine)
 *     'abc'         -> 3600          (NaN, so defaulted — fine)
 *
 * A negative expiry is nonsense to forward to a signing API, and `1e9` is the
 * shape a client sends when it means a large number — getting 1 second instead
 * is a confusing failure rather than a safe one. Both are fixed by validating
 * a range rather than only capping the top.
 *
 * WHAT IS DELIBERATELY NOT CLAIMED
 *
 * #1607 is explicit that it could not determine whether ZeroDB enforces its own
 * server-side maximum on `expires_in`. I could not either — no live credential.
 * So this is defence in depth: the application should not depend on an external
 * dependency's defaults for a security-relevant bound it can enforce itself for
 * free. If ZeroDB does clamp, this changes nothing operationally and still
 * removes the dependency.
 *
 * WHY IT CANNOT PASS VACUOUSLY
 *
 * Every case asserts the value that REACHES THE SERVICE, not the response code
 * — the pre-fix handler answered 200 while forwarding whatever it was given.
 * Paired with positive controls: a legitimate custom expiry inside the range
 * must still be honoured exactly, and the default must still apply when nothing
 * is supplied, so a fix that pinned every request to one value would fail.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

jest.mock('../../services/fileStorageService', () => ({
  getPresignedUrl: jest.fn().mockResolvedValue({ url: 'https://x/y', expiresAt: 'z' }),
  getFileMetadata: jest.fn(),
  updateFileMetadata: jest.fn(),
  createVersion: jest.fn(),
  listFiles: jest.fn().mockResolvedValue([]),
  uploadFile: jest.fn(),
  downloadFile: jest.fn(),
  deleteFile: jest.fn(),
}));

const fileStorageService = require('../../services/fileStorageService');
const controller = require('../../controllers/fileStorageController');
const { MAX_PRESIGNED_EXPIRY_SECONDS } = require('../../controllers/fileStorageController');

const OWN = 'co-own';

function makeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

const req = (query = {}) => ({
  params: { id: 'f1' },
  query,
  body: {},
  user: { userId: 'u-1', _id: 'u-1', role: 'manager', companyId: OWN },
});

const ownedFile = { fileId: 'f1', metadata: { companyId: OWN } };

/** The expiry that reached the service on the last mint. */
const sentExpiry = () => fileStorageService.getPresignedUrl.mock.calls.at(-1)?.[1]?.expiresIn;

beforeEach(() => {
  jest.clearAllMocks();
  fileStorageService.getFileMetadata.mockResolvedValue(ownedFile);
  fileStorageService.getPresignedUrl.mockResolvedValue({ url: 'https://x/y', expiresAt: 'z' });
});

describe('#1607 the maximum is enforced by this application', () => {
  it('exports a maximum, so the bound is a named constant rather than a magic number', () => {
    // Anti-vacuity: if this stops being exported, every clamp assertion below
    // compares against undefined and passes while measuring nothing.
    expect(typeof MAX_PRESIGNED_EXPIRY_SECONDS).toBe('number');
    expect(MAX_PRESIGNED_EXPIRY_SECONDS).toBeGreaterThan(0);
  });

  it('clamps the 1000-year request from the issue', async () => {
    await controller.getPresignedUrl(req({ expiresIn: '31536000000' }), makeRes());

    // The decisive assertion: what reached the SERVICE. The pre-fix handler
    // answered 200 while forwarding 31536000000 verbatim.
    expect(sentExpiry()).toBe(MAX_PRESIGNED_EXPIRY_SECONDS);
    expect(sentExpiry()).not.toBe(31536000000);
  });

  it('clamps anything above the maximum', async () => {
    await controller.getPresignedUrl(
      req({ expiresIn: String(MAX_PRESIGNED_EXPIRY_SECONDS + 1) }), makeRes()
    );

    expect(sentExpiry()).toBe(MAX_PRESIGNED_EXPIRY_SECONDS);
  });

  it('honours a request exactly at the maximum', async () => {
    // Boundary: the clamp must not be off by one against a legitimate request.
    await controller.getPresignedUrl(
      req({ expiresIn: String(MAX_PRESIGNED_EXPIRY_SECONDS) }), makeRes()
    );

    expect(sentExpiry()).toBe(MAX_PRESIGNED_EXPIRY_SECONDS);
  });
});

describe('#1607 the two inputs the issue does not name', () => {
  it('refuses a NEGATIVE expiry rather than forwarding it', async () => {
    // `parseInt('-1', 10) || 3600` is -1, which is truthy, so it passed
    // straight through to a signing API as `expires_in: -1`.
    await controller.getPresignedUrl(req({ expiresIn: '-1' }), makeRes());

    expect(sentExpiry()).toBeGreaterThan(0);
  });

  it('does not turn "1e9" into one second', async () => {
    // parseInt stops at the 'e', so a client meaning "a billion" got 1.
    // Safe, but a confusing failure: the link expires before it can be used.
    await controller.getPresignedUrl(req({ expiresIn: '1e9' }), makeRes());

    expect(sentExpiry()).not.toBe(1);
    expect(sentExpiry()).toBeGreaterThanOrEqual(60);
  });

  it.each(['abc', '', '0', 'NaN', '  '])('defaults a non-numeric %p safely', async (v) => {
    await controller.getPresignedUrl(req({ expiresIn: v }), makeRes());

    const sent = sentExpiry();
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(MAX_PRESIGNED_EXPIRY_SECONDS);
  });
});

describe('#1607 legitimate requests are unaffected', () => {
  it('honours a custom expiry inside the range, exactly', async () => {
    // The positive control. A fix that pinned every request to one value, or
    // rejected everything, would satisfy the clamp assertions above while
    // removing the feature.
    await controller.getPresignedUrl(req({ expiresIn: '600' }), makeRes());

    expect(sentExpiry()).toBe(600);
  });

  it('defaults to 3600 when nothing is supplied', async () => {
    await controller.getPresignedUrl(req({}), makeRes());

    expect(sentExpiry()).toBe(3600);
  });

  it('still returns the minted URL with 200', async () => {
    const res = makeRes();
    await controller.getPresignedUrl(req({ expiresIn: '600' }), res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({ url: 'https://x/y' });
  });
});

describe('#1607 #1074 ownership stays intact, and is a different bug', () => {
  it('refuses to mint for another company\'s file', async () => {
    // Pinned so a regression in #1074's fix is not mistaken for this issue —
    // and because minting is the one handler where a wrong answer produces a
    // credential that outlives the request.
    fileStorageService.getFileMetadata.mockResolvedValue({
      fileId: 'f1', metadata: { companyId: 'someone-else' },
    });
    const res = makeRes();

    await controller.getPresignedUrl(req({ expiresIn: '600' }), res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(fileStorageService.getPresignedUrl).not.toHaveBeenCalled();
  });
});
