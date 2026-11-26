'use strict';

/**
 * Issue #1195 — three multer upload configs accepted any file type.
 *
 *   routes/v1/documentRoutes.js        (live, /api/v1/documents)
 *   routes/v1/fileStorageRoutes.js     (live, /api/v1/files)
 *   routes/v1/documentVersionRoutes.js (not mounted; latent)
 *
 * none of which had a `fileFilter`, while five sibling upload configs in the
 * same codebase each restrict type with their own hand-rolled list.
 *
 * THE IMPACT IS HIGHER THAN THE ISSUE ASSESSED
 *
 * #1195 reasoned the risk was limited to storing and redistributing arbitrary
 * file types, because downloads are served `Content-Disposition: attachment`,
 * which browsers save rather than execute. That holds for fileStorageController
 * but not for the document download path, which supports `?disposition=inline`
 * and, for inline requests, deliberately RELAXES framing
 * (controllers/documentController.js:1152-1155):
 *
 *     res.setHeader('X-Frame-Options', 'SAMEORIGIN');
 *     res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
 *
 * and then (line ~1238) serves the bytes with
 *
 *     res.setHeader('Content-Type', contentType);
 *
 * where `contentType` is the record's stored value — set on upload directly
 * from the client's declared `file.mimetype` (documentController.js:120-121).
 *
 * So the pre-fix chain was a full stored-XSS: upload `evil.html` declared
 * `text/html` (accepted — no filter) → stored as the record's contentType →
 * fetch with `?disposition=inline` → served as `text/html` and RENDERED, with
 * same-origin framing explicitly permitted, executing in the application's own
 * origin with the viewer's session. `attackChainTestCases` below pins each link
 * of that chain so the reasoning stays checkable rather than living in prose.
 *
 * WHY THE FILTER CHECKS BOTH HALVES, AND WHY THEY MUST AGREE
 *
 * Extension and mimetype are BOTH client-supplied, and checking either alone
 * fails in the opposite direction — so the interesting tests here are the
 * mismatch cases (`.pdf` declared `text/html`, `.html` declared
 * `application/pdf`), where each half is individually on the allowlist and
 * only the pair reveals the lie. A filter checking one field would pass the
 * obvious cases and still ship the vulnerability.
 */

process.env.NODE_ENV = 'test';
process.env.SKIP_DB_SETUP = 'true';

const path = require('path');
const fs = require('fs');

const {
  documentFileFilter,
  createDocumentFileFilter,
  ALLOWED_EXTENSIONS,
  ALLOWED_TYPES_BY_EXTENSION,
} = require('../../middleware/documentUploadFilter');

const REPO_ROOT = path.join(__dirname, '..', '..');

/** Run the filter synchronously and report what multer would have been told. */
function runFilter(originalname, mimetype, filter = documentFileFilter) {
  let outcome;
  filter({}, { originalname, mimetype }, (err, accepted) => {
    outcome = { accepted: accepted === true, err };
  });
  if (!outcome) throw new Error('fileFilter never invoked its callback');
  return outcome;
}

describe('#1195 document upload filter rejects dangerous types', () => {
  // The renderable types. `text/html` is the one that completes the stored-XSS
  // chain through ?disposition=inline; the script types matter because a
  // served .js can be pulled into a page via <script src>, and .svg renders
  // inline HTML/JS when navigated to directly.
  const dangerous = [
    ['evil.html', 'text/html'],
    ['evil.htm', 'text/html'],
    ['evil.xhtml', 'application/xhtml+xml'],
    ['evil.svg', 'image/svg+xml'],
    ['evil.js', 'application/javascript'],
    ['evil.js', 'text/javascript'],
    ['evil.sh', 'application/x-sh'],
    ['evil.exe', 'application/x-msdownload'],
    ['evil.bat', 'application/bat'],
    ['evil.php', 'application/x-httpd-php'],
    ['evil.jsp', 'application/octet-stream'],
    ['evil.war', 'application/octet-stream'],
  ];

  it.each(dangerous)('rejects %s declared as %s', (name, mime) => {
    const { accepted, err } = runFilter(name, mime);

    expect(accepted).toBe(false);
    expect(err).toBeInstanceOf(Error);
    // The global handler in app.js reads err.status, so this is what makes a
    // rejected upload answer 400 rather than becoming an unhandled 500.
    expect(err.status).toBe(400);
    expect(err.code).toBe('INVALID_FILE_TYPE');
  });

  it('rejects text/html however the filename is dressed up', () => {
    // Double extensions and case tricks all reduce to the real trailing
    // extension, which is what gets written to disk by documentRoutes'
    // `filename:` and what a static server would dispatch on.
    for (const name of [
      'invoice.pdf.html',
      'EVIL.HTML',
      'report.pdf.HtMl',
      'a.pdf.html',
    ]) {
      expect(runFilter(name, 'text/html').accepted).toBe(false);
    }
  });
});

describe('#1195 the mismatch cases a single-field filter would miss', () => {
  it('rejects an allowed extension carrying a renderable declared type', () => {
    // `.pdf` is allowed. `text/html` is the dangerous part, and it is what
    // gets STORED as contentType and echoed back by downloadDocument — so an
    // extension-only filter (the dataRoomUpload pattern) ships the XSS.
    const { accepted, err } = runFilter('invoice.pdf', 'text/html');

    expect(accepted).toBe(false);
    expect(err.message).toMatch(/does not match extension/i);
  });

  it('rejects an allowed declared type carrying a dangerous extension', () => {
    // `application/pdf` is allowed. `.html` is what documentRoutes' diskStorage
    // writes to disk verbatim — so a MIME-only filter (the
    // documentEmbeddingController pattern) writes evil.html to the upload dir.
    expect(runFilter('evil.html', 'application/pdf').accepted).toBe(false);
  });

  it.each([
    ['sheet.xlsx', 'text/html'],
    ['doc.docx', 'image/svg+xml'],
    ['notes.txt', 'text/html'],
    ['data.csv', 'application/javascript'],
    ['photo.png', 'text/html'],
  ])('rejects %s declared as %s — both allowed, pair is a lie', (name, mime) => {
    expect(runFilter(name, mime).accepted).toBe(false);
  });

  it('rejects octet-stream for text formats, where it would be an escape hatch', () => {
    // Accepted for .docx/.xlsx/.zip because browsers really do send it for
    // those, but NOT for text formats, where allowing it would let an
    // attacker pick the rendered type freely.
    expect(runFilter('notes.txt', 'application/octet-stream').accepted).toBe(false);
    expect(runFilter('data.csv', 'application/octet-stream').accepted).toBe(false);
    // ...while the binary-format concession still works.
    expect(runFilter('report.docx', 'application/octet-stream').accepted).toBe(true);
  });
});

describe('#1195 legitimate document uploads still succeed', () => {
  // Tightening a filter is only safe if real uploads keep working. A filter
  // that rejected everything would pass every test above.
  const legitimate = [
    ['board-consent.pdf', 'application/pdf'],
    ['cap-table.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ['cap-table.xls', 'application/vnd.ms-excel'],
    ['agreement.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ['agreement.doc', 'application/msword'],
    ['holders.csv', 'text/csv'],
    ['holders.csv', 'application/csv'],
    ['readme.txt', 'text/plain'],
    ['export.json', 'application/json'],
    ['diligence.zip', 'application/zip'],
    ['scan.jpg', 'image/jpeg'],
    ['scan.jpeg', 'image/jpeg'],
    ['logo.png', 'image/png'],
    ['chart.gif', 'image/gif'],
    ['chart.webp', 'image/webp'],
    ['fax.tiff', 'image/tiff'],
    ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ];

  it.each(legitimate)('accepts %s declared as %s', (name, mime) => {
    const { accepted, err } = runFilter(name, mime);

    // multer's accept signature is `cb(null, true)`, so a pass reports a null
    // error rather than an absent one.
    expect(err).toBeNull();
    expect(accepted).toBe(true);
  });

  it('accepts a charset parameter on the declared type, as browsers send', () => {
    // `text/csv; charset=utf-8` is normal. Failing to strip the parameter
    // would reject real spreadsheet exports.
    expect(runFilter('holders.csv', 'text/csv; charset=utf-8').accepted).toBe(true);
    expect(runFilter('readme.txt', 'text/plain;charset=UTF-8').accepted).toBe(true);
  });

  it('accepts uppercase extensions, which real files have', () => {
    expect(runFilter('SCAN.PDF', 'application/pdf').accepted).toBe(true);
    expect(runFilter('Report.DOCX', ALLOWED_TYPES_BY_EXTENSION['.docx'][0]).accepted).toBe(true);
  });
});

describe('#1195 malformed and adversarial filenames', () => {
  it('rejects a file with no extension at all', () => {
    expect(runFilter('payload', 'application/pdf').accepted).toBe(false);
  });

  it('rejects a dotfile with no real extension', () => {
    // path.extname('.env') === '', so this must land in the no-extension
    // branch and not be read as though ".env" were its own extension.
    expect(runFilter('.env', 'text/plain').accepted).toBe(false);
    expect(runFilter('.htaccess', 'text/plain').accepted).toBe(false);
  });

  it('rejects a trailing-dot filename', () => {
    // "evil.pdf." is a Windows-ism that can resolve back to "evil.pdf"; it
    // must not sneak through as an unrecognised-but-untested shape.
    expect(runFilter('evil.pdf.', 'application/pdf').accepted).toBe(false);
  });

  it('rejects an empty or missing filename', () => {
    expect(runFilter('', 'application/pdf').accepted).toBe(false);
    expect(runFilter(undefined, 'application/pdf').accepted).toBe(false);
  });

  it('rejects a missing declared content type', () => {
    expect(runFilter('report.pdf', '').accepted).toBe(false);
    expect(runFilter('report.pdf', undefined).accepted).toBe(false);
  });

  it('never throws, whatever it is handed', () => {
    // A throwing fileFilter surfaces as a 500 from inside multer, which is
    // both a worse response and a worse signal than a clean 400.
    for (const [name, mime] of [
      [null, null],
      [{}, {}],
      [123, 456],
      ['a'.repeat(5000) + '.pdf', 'application/pdf'],
    ]) {
      expect(() => runFilter(name, mime)).not.toThrow();
    }
  });
});

describe('#1195 all four upload configs actually wire the filter', () => {
  /**
   * The behavioural tests above prove the filter is correct; these prove it is
   * REACHED. A perfect filter that no route installs fixes nothing, and that is
   * the failure mode most likely to survive review — so assert on the route
   * sources, which is where the omission lived.
   */
  const CONFIGS = [
    'routes/v1/documentRoutes.js',
    'routes/v1/documentVersionRoutes.js',
    'routes/v1/fileStorageRoutes.js',
    // Not named in #1195. The derived ratchet below found it: same unfiltered
    // diskStorage shape as documentRoutes, and live at
    // POST /api/v1/spv/:id/documents. Four instances, not three.
    'routes/v1/spvRoutes.js',
  ];

  it.each(CONFIGS)('%s passes fileFilter to multer', (relPath) => {
    const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');

    expect(src).toMatch(/documentUploadFilter/);
    expect(src).toMatch(/fileFilter:\s*documentFileFilter/);
  });

  it.each(CONFIGS)('%s loads and exposes a working upload middleware', (relPath) => {
    // Catches the require path or export name being wrong — a mistake the
    // string assertions above cannot see.
    let mod;
    expect(() => {
      jest.isolateModules(() => {
        // eslint-disable-next-line global-require, import/no-dynamic-require
        mod = require(path.join(REPO_ROOT, relPath));
      });
    }).not.toThrow();
    expect(mod).toBeDefined();
  });

  it('no multer config in routes/ or middleware/ is left without a fileFilter', () => {
    // Ratchet. #1195 exists because three configs were added over time without
    // one, each reviewed in isolation. Derive the check instead of listing the
    // three, so a fourth cannot be added the same way.
    const offenders = [];
    const dirs = [path.join(REPO_ROOT, 'routes'), path.join(REPO_ROOT, 'middleware')];

    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith('.js')) {
          const src = fs.readFileSync(full, 'utf8');
          // Each `multer({ ... })` options object must mention fileFilter.
          const re = /multer\(\s*\{/g;
          let m;
          while ((m = re.exec(src)) !== null) {
            // Walk braces to find this options object's extent.
            let depth = 0;
            let i = m.index + m[0].length - 1;
            for (; i < src.length; i += 1) {
              if (src[i] === '{') depth += 1;
              else if (src[i] === '}') {
                depth -= 1;
                if (depth === 0) break;
              }
            }
            const optionsBlock = src.slice(m.index, i + 1);
            if (!/fileFilter/.test(optionsBlock)) {
              offenders.push(path.relative(REPO_ROOT, full));
            }
          }
        }
      }
    };
    dirs.forEach(walk);

    expect(offenders).toEqual([]);
  });

  it('finds multer configs to check, so the ratchet cannot pass vacuously', () => {
    let found = 0;
    const walk = (dir) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) {
          const src = fs.readFileSync(full, 'utf8');
          found += (src.match(/multer\(\s*\{/g) || []).length;
        }
      }
    };
    [path.join(REPO_ROOT, 'routes'), path.join(REPO_ROOT, 'middleware')].forEach(walk);

    expect(found).toBeGreaterThanOrEqual(4);
  });
});

describe('#1195 the stored-XSS chain this closes', () => {
  /**
   * Each assertion pins one link of the chain described in the file header, so
   * the severity argument is verified against the source rather than asserted
   * in a comment that can quietly go stale.
   */
  it('link 1: upload stores the CLIENT-declared mimetype as contentType', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'controllers', 'documentController.js'),
      'utf8'
    );
    expect(src).toMatch(/contentType:\s*file\.mimetype/);
    expect(src).toMatch(/mimeType:\s*file\.mimetype/);
  });

  it('link 2: download echoes the stored contentType into the Content-Type header', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'controllers', 'documentController.js'),
      'utf8'
    );
    expect(src).toMatch(/const contentType = document\.contentType \|\| document\.mimeType/);
    expect(src).toMatch(/setHeader\('Content-Type', contentType\)/);
  });

  it('link 3: ?disposition=inline renders it and relaxes framing to same-origin', () => {
    const src = fs.readFileSync(
      path.join(REPO_ROOT, 'controllers', 'documentController.js'),
      'utf8'
    );
    expect(src).toMatch(/disposition === 'inline'/);
    expect(src).toMatch(/X-Frame-Options['"],\s*['"]SAMEORIGIN/);
    expect(src).toMatch(/frame-ancestors 'self'/);
  });

  it('link 4 (the fix): text/html can no longer enter the chain', () => {
    // With links 1-3 unchanged and reachable, the upload filter is the only
    // thing standing between a caller and same-origin script execution.
    expect(runFilter('evil.html', 'text/html').accepted).toBe(false);
    expect(runFilter('evil.pdf', 'text/html').accepted).toBe(false);
    expect(runFilter('evil.svg', 'image/svg+xml').accepted).toBe(false);
  });
});

describe('#1195 the shared allowlist is canonical, not a sixth variant', () => {
  it('exposes a frozen allowlist so a caller cannot mutate it at runtime', () => {
    expect(Object.isFrozen(ALLOWED_TYPES_BY_EXTENSION)).toBe(true);
    expect(Object.isFrozen(ALLOWED_EXTENSIONS)).toBe(true);
  });

  it('allows the narrowing the issue suggested, for configs needing less', () => {
    // financialDataRoutes legitimately wants only tabular formats. The factory
    // lets a caller narrow without hand-rolling a seventh list.
    const tabular = createDocumentFileFilter({
      allowedExtensions: ['.csv', '.xlsx', '.xls', '.json'],
    });

    expect(runFilter('holders.csv', 'text/csv', tabular).accepted).toBe(true);
    expect(runFilter('board.pdf', 'application/pdf', tabular).accepted).toBe(false);
    // Narrowing must not weaken the mismatch rule.
    expect(runFilter('holders.csv', 'text/html', tabular).accepted).toBe(false);
  });

  it('never allows a renderable type for any extension', () => {
    // Structural guard on the table itself: no future edit can add text/html
    // or image/svg+xml to any row without failing here.
    const renderable = [
      'text/html',
      'application/xhtml+xml',
      'image/svg+xml',
      'application/javascript',
      'text/javascript',
      'text/xml',
      'application/xml',
    ];
    const violations = [];
    for (const [ext, mimes] of Object.entries(ALLOWED_TYPES_BY_EXTENSION)) {
      for (const mime of mimes) {
        if (renderable.includes(mime)) violations.push(`${ext} → ${mime}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
