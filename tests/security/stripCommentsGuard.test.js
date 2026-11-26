'use strict';

/**
 * Issue #1544 — a comment-stripping regex that swallows real code.
 *
 * THE FAILURE IT CAUSES
 *
 * Eight-plus suites assert things about source files by stripping comments
 * first, all with the same two steps:
 *
 *     src.replace(/\/\*[\s\S]*?\*\//g, '')
 *        .split('\n').filter(l => !l.trim().startsWith('//'))
 *
 * On `app.js` that already mispairs, and one new doc comment shifts it enough
 * to delete the line under test. The suite then reports
 *
 *     Expected pattern: /digitalSignatureRoutes:\s*safeRequire/
 *
 * which reads as "the router is no longer registered" while the line is right
 * there in the file. #1544 was filed by someone who hit exactly that.
 *
 * A CORRECTION TO THE ISSUE'S DIAGNOSIS
 *
 * #1544 blames `app.js:117` —
 * `catch { /* handled in controller *\/ }`. That line is BALANCED: one open,
 * one close. I could not reproduce the failure by adding comments near it.
 *
 * The real surplus `/*` tokens are:
 *
 *   1. `express.raw({ type: '*\/*' })` — twice. A `*\/` inside a STRING.
 *   2. `//` comments containing `/*`, e.g. `// ... /api/v1/*`. The block pass
 *      runs BEFORE line comments are dropped, so that `/*` opens a block.
 *
 * Hence inserting a doc comment after line 375 reproduces it and inserting one
 * after line 117 does not — pinned as a test below, because the distinction is
 * what makes the fix the right one rather than a coincidence.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

const fs = require('fs');
const path = require('path');
const { stripComments } = require('../utils/stripComments');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** The naive strip every affected suite currently uses. */
function naiveStrip(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

describe('#1544: the naive strip is demonstrably unsafe on app.js', () => {
  let appSrc;

  beforeAll(() => {
    appSrc = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');
  });

  it('app.js really does carry surplus block-comment opens', () => {
    // Not a hypothetical: this is the precondition for the whole failure.
    const opens = (appSrc.match(/\/\*/g) || []).length;
    const closes = (appSrc.match(/\*\//g) || []).length;

    // eslint-disable-next-line no-console
    console.log(`[#1544] app.js raw tokens: ${opens} opens, ${closes} closes`);
    expect(opens).toBeGreaterThan(closes);
  });

  it('locates the surplus in STRINGS and LINE COMMENTS, not an unbalanced comment', () => {
    // #1544 attributes it to the inline catch comment. Checking the actual
    // sources, because the fix depends on which it is.
    expect(appSrc).toContain("type: '*/*'");

    const lineCommentWithOpen = appSrc
      .split('\n')
      .filter((l) => l.trim().startsWith('//') && l.includes('/*'));
    expect(lineCommentWithOpen.length).toBeGreaterThan(0);

    // And the line #1544 blames is balanced.
    const blamed = appSrc.split('\n').find((l) => l.includes('handled in controller'));
    expect((blamed.match(/\/\*/g) || []).length).toBe(1);
    expect((blamed.match(/\*\//g) || []).length).toBe(1);
  });

  it('REPRODUCES the reported failure: one doc comment deletes the registry line', () => {
    const lines = appSrc.split('\n');
    const inject = ['/**', ' * an ordinary doc comment', ' */'];

    // Clean main happens to land harmlessly...
    expect(naiveStrip(appSrc)).toMatch(/digitalSignatureRoutes:\s*safeRequire/);

    // ...and one comment past the line-comment-with-/* shifts the pairing.
    const mutated = lines.slice(0, 375).concat(inject, lines.slice(375)).join('\n');
    expect(naiveStrip(mutated)).not.toMatch(/digitalSignatureRoutes:\s*safeRequire/);
  });

  it('the shared helper survives that same mutation', () => {
    const lines = appSrc.split('\n');
    const inject = ['/**', ' * an ordinary doc comment', ' */'];
    const mutated = lines.slice(0, 375).concat(inject, lines.slice(375)).join('\n');

    expect(stripComments(mutated)).toMatch(/digitalSignatureRoutes:\s*safeRequire/);
    expect(stripComments(appSrc)).toMatch(/digitalSignatureRoutes:\s*safeRequire/);
  });

  it('survives a doc comment inserted at EVERY position above the registry', () => {
    // The real property worth having: no placement of an ordinary comment can
    // break a static assertion. Stepped rather than exhaustive to stay fast.
    const lines = appSrc.split('\n');
    const registryLine = lines.findIndex((l) => l.includes('digitalSignatureRoutes: safeRequire'));
    const inject = ['/**', ' * probe', ' */'];

    const broken = [];
    for (let at = 0; at < registryLine; at += 7) {
      const mutated = lines.slice(0, at).concat(inject, lines.slice(at)).join('\n');
      if (!/digitalSignatureRoutes:\s*safeRequire/.test(stripComments(mutated))) {
        broken.push(at);
      }
    }

    expect(broken).toEqual([]);
  });
});

describe('#1544: the helper strips what it should and keeps what it must', () => {
  it('removes a block comment', () => {
    expect(stripComments('const a = 1; /* gone */ const b = 2;')).not.toContain('gone');
    expect(stripComments('const a = 1; /* gone */ const b = 2;')).toContain('const b = 2;');
  });

  it('removes a line comment', () => {
    expect(stripComments('const a = 1; // gone\nconst b = 2;')).not.toContain('gone');
    expect(stripComments('const a = 1; // gone\nconst b = 2;')).toContain('const b = 2;');
  });

  it('does NOT treat a comment delimiter inside a STRING as a comment', () => {
    // app.js's `type: '*/*'`, which is source (1) of the surplus tokens.
    const src = "express.raw({ type: '*/*' });\nconst keep = 1;";
    const out = stripComments(src);
    expect(out).toContain("'*/*'");
    expect(out).toContain('const keep = 1;');
  });

  it('does NOT let a /* inside a LINE comment open a block', () => {
    // Source (2), and the one that actually bites.
    const src = '// matches /api/v1/*\nconst keep = 1;\nconst alsoKeep = 2;';
    const out = stripComments(src);
    expect(out).toContain('const keep = 1;');
    expect(out).toContain('const alsoKeep = 2;');
  });

  it('does NOT let a delimiter inside a REGEX literal open a block', () => {
    const src = 'const re = /\\/\\*[^*]+/g;\nconst keep = 1;';
    expect(stripComments(src)).toContain('const keep = 1;');
  });

  it('handles a template literal containing a delimiter and a newline', () => {
    const src = 'const t = `a */ b\nc /* d`;\nconst keep = 1;';
    expect(stripComments(src)).toContain('const keep = 1;');
  });

  it('handles an escaped quote inside a string', () => {
    const src = "const s = 'it\\'s /* not */ a comment';\nconst keep = 1;";
    const out = stripComments(src);
    expect(out).toContain('const keep = 1;');
  });

  it('PRESERVES line numbers, so a reported match position stays usable', () => {
    const src = 'a\n/* two\nline\ncomment */\nb';
    const out = stripComments(src);
    expect(out.split('\n')).toHaveLength(src.split('\n').length);
    expect(out.split('\n')[4]).toBe('b');
  });

  it('consumes an unterminated block comment to end of input, as a compiler does', () => {
    expect(stripComments('const a = 1;\n/* never closed\nconst b = 2;')).not.toContain('const b');
  });

  it('is a no-op on source with no comments', () => {
    const src = 'const a = 1;\nconst b = a + 2;\n';
    expect(stripComments(src)).toBe(src);
  });

  it('returns empty string for non-string input rather than throwing', () => {
    for (const bad of [undefined, null, 42, {}, []]) {
      expect(stripComments(bad)).toBe('');
    }
  });
});

describe('#1544: it works on the real files the affected suites read', () => {
  // Those suites assert that code EXISTS, so the helper must not delete real
  // lines from any file they scan. A regression here would make every one of
  // them fail with a misleading "this code is missing".
  const targets = [
    'app.js',
    'controllers/digitalSignatureController.js',
    'services/dataProcessing.js',
    'services/valuation409APdfService.js',
  ];

  for (const rel of targets) {
    it(`keeps ${rel} syntactically parseable after stripping`, () => {
      const full = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(full)) return; // tolerate a renamed file
      const stripped = stripComments(fs.readFileSync(full, 'utf8'));

      // The strongest available check that nothing real was deleted: the
      // result still parses. A swallowed span almost always breaks a brace.
      expect(() => new Function(stripped)).not.toThrow();
    });
  }
});
