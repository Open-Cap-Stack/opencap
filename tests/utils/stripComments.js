'use strict';

/**
 * Issue #1544: strip comments from JS source for a static assertion, WITHOUT
 * swallowing real code.
 *
 * WHY THE OBVIOUS ONE-LINER IS WRONG
 *
 * Eight-plus test suites assert things about source files by first removing
 * comments, all of them with the same two steps:
 *
 *     src.replace(/\/\*[\s\S]*?\*\//g, '')          // block comments
 *        .split('\n').filter(l => !l.trim().startsWith('//'))
 *
 * That is not a tokeniser, and on `app.js` it already mispairs. The counts on
 * clean `main`:
 *
 *     total /*  : 8        total *\/ : 6
 *
 * The surplus `/*` tokens are NOT unbalanced comments. They are:
 *
 *   1. STRING LITERALS containing the delimiters — `express.raw({ type: '*\/*' })`
 *      appears twice, and each contributes a `*\/`.
 *   2. LINE comments containing `/*` — e.g. `// ... matches /api/v1/*` and
 *      `// intercepts EVERY /api/v1/* request`. Because the block pass runs
 *      BEFORE line comments are dropped, the `/*` inside a `//` comment is
 *      treated as opening a block comment.
 *
 * So the non-greedy regex pairs an opener from inside a line comment with a
 * closer thousands of characters later, and deletes everything between.
 *
 * MEASURED CONSEQUENCE
 *
 * On clean `main` the mispairing happens to land harmlessly. Insert one
 * ordinary doc comment after `app.js:375` and it shifts:
 *
 *     clean main                      -> registry line SURVIVES
 *     doc comment inserted after L375 -> registry line SWALLOWED
 *
 * The suite then fails with "Expected pattern:
 * /digitalSignatureRoutes:\s*safeRequire/" — which reads as *the router is no
 * longer registered*, while the line sits right there in the file. #1544 was
 * filed by someone who hit exactly this and reasonably assumed they had broken
 * the mount.
 *
 * NOTE: #1544 attributes the surplus token to `app.js:117`
 * (`catch { /* handled in controller *\/ }`). That line is BALANCED — one open,
 * one close. The real sources are (1) and (2) above, which is why adding a
 * comment near line 117 does not reproduce it and adding one after line 375
 * does.
 *
 * WHAT THIS DOES INSTEAD
 *
 * A single left-to-right scan that tracks which construct it is inside, so a
 * delimiter appearing in a string, a template literal, a regex literal or a
 * line comment is never mistaken for a block-comment boundary. Comment bodies
 * are replaced with equivalent whitespace rather than removed, so LINE NUMBERS
 * and offsets are preserved — a test that reports a match position still
 * reports a usable one.
 *
 * It is deliberately not a full JS parser; it handles the four constructs that
 * can contain comment delimiters. An unterminated block comment consumes to
 * end-of-input, which is what a compiler does too.
 */

/**
 * Remove comments from JavaScript source, preserving line structure.
 *
 * @param {string} source
 * @returns {string} the source with every comment blanked out
 */
function stripComments(source) {
  if (typeof source !== 'string') return '';

  const out = [];
  let i = 0;
  const n = source.length;

  // Keep newlines inside a blanked comment so line numbers do not shift.
  const blank = (text) => text.replace(/[^\n]/g, ' ');

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // --- line comment ---
    if (ch === '/' && next === '/') {
      let j = i + 2;
      while (j < n && source[j] !== '\n') j += 1;
      out.push(blank(source.slice(i, j)));
      i = j;
      continue;
    }

    // --- block comment ---
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      // Unterminated: consume to end of input, as a compiler would.
      const j = end === -1 ? n : end + 2;
      out.push(blank(source.slice(i, j)));
      i = j;
      continue;
    }

    // --- string / template literal ---
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (source[j] === '\\') { j += 2; continue; }
        if (source[j] === quote) { j += 1; break; }
        // A newline ends a non-template string; bail so an unterminated
        // literal cannot swallow the rest of the file.
        if (quote !== '`' && source[j] === '\n') break;
        j += 1;
      }
      out.push(source.slice(i, j));
      i = j;
      continue;
    }

    // --- regex literal ---
    //
    // Distinguished from division by what precedes it: a regex can only start
    // where a value is expected. Checking the previous significant character is
    // the standard heuristic and is sufficient here — the cost of getting it
    // wrong is a regex body scanned as code, which cannot swallow anything,
    // whereas the inverse (code scanned as a regex) could.
    if (ch === '/') {
      let k = out.join('').length - 1;
      const sofar = out.join('');
      while (k >= 0 && /\s/.test(sofar[k])) k -= 1;
      const prev = k >= 0 ? sofar[k] : '';
      const regexAllowedAfter = prev === '' || '(,=:[!&|?{};+-*%~^<>'.includes(prev);

      if (regexAllowedAfter) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n) {
          const c = source[j];
          if (c === '\\') { j += 2; continue; }
          if (c === '\n') break;            // unterminated: treat as division
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) { j += 1; closed = true; break; }
          j += 1;
        }
        if (closed) {
          // Include trailing flags.
          while (j < n && /[a-z]/i.test(source[j])) j += 1;
          out.push(source.slice(i, j));
          i = j;
          continue;
        }
      }
    }

    out.push(ch);
    i += 1;
  }

  return out.join('');
}

/**
 * Issue #1544: the same strip, but with each comment COLLAPSED rather than
 * blanked to equivalent whitespace.
 *
 * `stripComments` preserves line numbers by replacing a comment with spaces,
 * which is right when a test reports a match position. But it is wrong for a
 * test that slices a fixed-width window after an anchor —
 *
 *     const branch = codeOnly.split("key === 'x'")[1];
 *     expect(branch.slice(0, 200)).toMatch(/path = '\/api\/v1'/);
 *
 * — because a doc comment between the anchor and the assignment now fills that
 * window with spaces and the assertion fails on code that is perfectly correct.
 * That is the same class of false "this code is missing" failure #1544 is
 * about, so it would be perverse to introduce it while fixing it.
 *
 * This variant removes comments outright and squeezes the resulting runs of
 * blank space, so window-based assertions keep working. Line numbers are NOT
 * preserved; use `stripComments` when they matter.
 *
 * @param {string} source
 * @returns {string}
 */
function stripCommentsCompact(source) {
  return stripComments(source)
    // Collapse the whitespace a blanked comment left behind, but keep single
    // newlines so line-oriented filters still behave.
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]*\n+/g, '\n');
}

module.exports = { stripComments, stripCommentsCompact };
