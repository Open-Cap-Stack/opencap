'use strict';

/**
 * Company-logo upload filter tests (issue #2298).
 *
 * The filter admits PNG/JPG/SVG (image + SVG only) and must require the declared
 * MIME to AGREE with the extension — the #1195 mismatch defence.
 */

const {
  logoFileFilter,
  MAX_LOGO_SIZE_BYTES,
  LOGO_ALLOWED_SERVICE_TYPES,
  ALLOWED_LOGO_EXTENSIONS,
} = require('../../../middleware/logoUploadFilter');

/** Run the filter and capture the (err, accepted) callback result. */
function runFilter(file) {
  return new Promise((resolve) => {
    logoFileFilter({}, file, (err, accepted) => resolve({ err, accepted }));
  });
}

describe('logoUploadFilter', () => {
  it('exposes a 2MB cap and the service allowlist', () => {
    expect(MAX_LOGO_SIZE_BYTES).toBe(2 * 1024 * 1024);
    expect(LOGO_ALLOWED_SERVICE_TYPES).toEqual(expect.arrayContaining(['png', 'jpg', 'jpeg', 'svg']));
    expect(ALLOWED_LOGO_EXTENSIONS).toEqual(expect.arrayContaining(['.png', '.jpg', '.jpeg', '.svg']));
  });

  it('accepts a PNG whose declared type matches', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo.png', mimetype: 'image/png' });
    expect(err).toBeNull();
    expect(accepted).toBe(true);
  });

  it('accepts a JPEG', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo.jpg', mimetype: 'image/jpeg' });
    expect(err).toBeNull();
    expect(accepted).toBe(true);
  });

  it('accepts an SVG (stored even though the generator falls back for it)', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo.svg', mimetype: 'image/svg+xml' });
    expect(err).toBeNull();
    expect(accepted).toBe(true);
  });

  it('rejects a non-image extension', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo.pdf', mimetype: 'application/pdf' });
    expect(accepted).toBe(false);
    expect(err).toBeTruthy();
    expect(err.status).toBe(400);
    expect(err.code).toBe('INVALID_FILE_TYPE');
  });

  it('rejects a MIME/extension mismatch (png extension, html type)', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo.png', mimetype: 'text/html' });
    expect(accepted).toBe(false);
    expect(err).toBeTruthy();
    expect(err.status).toBe(400);
  });

  it('rejects an SVG declared as octet-stream (no renderable-type escape hatch)', async () => {
    const { err, accepted } = await runFilter({
      originalname: 'logo.svg',
      mimetype: 'application/octet-stream',
    });
    expect(accepted).toBe(false);
    expect(err).toBeTruthy();
  });

  it('rejects a filename with no extension', async () => {
    const { err, accepted } = await runFilter({ originalname: 'logo', mimetype: 'image/png' });
    expect(accepted).toBe(false);
    expect(err).toBeTruthy();
  });
});
