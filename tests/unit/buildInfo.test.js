/**
 * Issue #1767: nothing let an agent read the deployed commit from the running
 * service, so deploy verification depended wholly on Railway CLI/MCP access.
 * When that broke mid-session, six agents independently wrote "could not verify
 * the deploy" on at least seven issues before finding the thread explaining it.
 *
 * The issue proposed surfacing `BUILD_SHA`. These tests pin why that specific
 * fix would have been WRONG and what is done instead: `BUILD_SHA` on production
 * is the hand-set label `v3-requirejwt` (with `BUILD_TIME` stuck at 11 May
 * 2026), `/health` was already echoing it, and promoting a frozen label to
 * `commit` would hand every agent a confidently wrong answer that gets trusted
 * and compared — strictly worse than the absence it replaced.
 *
 * So the invariant under test is narrow and absolute: `commit` is a real git SHA
 * or `null`. Never a placeholder, never a label, never an unexpanded variable.
 */

const { getBuildInfo, resolveCommit, COMMIT_SOURCES } = require('../../utils/buildInfo');

const SHA = 'c6ff80ae09cf80a530317cd8ac5a4d97b107ca42';

describe('#1767 the deployed commit is readable, and never faked', () => {
  describe('resolving a real commit', () => {
    it('reports the Railway-injected commit SHA and names its source', () => {
      const { commit, commitSource } = resolveCommit({ RAILWAY_GIT_COMMIT_SHA: SHA });
      expect(commit).toBe(SHA);
      // Provenance matters: a verifier that cannot tell where the value came
      // from cannot tell a real deploy hash from a stamped-in guess.
      expect(commitSource).toBe('RAILWAY_GIT_COMMIT_SHA');
    });

    it('accepts an abbreviated SHA, which is what humans paste', () => {
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: 'c6ff80ae' }).commit).toBe('c6ff80ae');
    });

    it('normalises case and surrounding whitespace', () => {
      const { commit } = resolveCommit({ RAILWAY_GIT_COMMIT_SHA: `  ${SHA.toUpperCase()}\n` });
      expect(commit).toBe(SHA);
    });

    it('prefers the Railway variable over the generic fallbacks', () => {
      const { commit, commitSource } = resolveCommit({
        RAILWAY_GIT_COMMIT_SHA: SHA,
        GIT_COMMIT_SHA: 'aaaaaaa',
        SOURCE_COMMIT: 'bbbbbbb',
      });
      expect(commit).toBe(SHA);
      expect(commitSource).toBe('RAILWAY_GIT_COMMIT_SHA');
    });

    it('falls back to a CI-stamped variable when Railway provides none', () => {
      // Keeps working if the service moves off Railway, rather than silently
      // reporting null forever.
      const { commit, commitSource } = resolveCommit({ GIT_COMMIT_SHA: SHA });
      expect(commit).toBe(SHA);
      expect(commitSource).toBe('GIT_COMMIT_SHA');
    });
  });

  /**
   * THE CORE OF THIS ISSUE. Each case below is a value that must NOT be served
   * as `commit`, and the first is the exact fix #1767 originally asked for.
   */
  describe('refusing to present a non-commit as the deployed commit', () => {
    it('does NOT use BUILD_SHA, the real production value, as the commit', () => {
      // Verbatim from the production service config. This is the regression
      // that matters: had `BUILD_SHA` been promoted, every agent would read
      // `v3-requirejwt` as the deployed commit, forever.
      const env = {
        BUILD_SHA: 'v3-requirejwt',
        BUILD_REVISION: 'v2-mcp-fix',
        BUILD_TIME: '20260511034729',
      };
      expect(resolveCommit(env).commit).toBeNull();
      expect(getBuildInfo(env).commit).toBeNull();
      expect(COMMIT_SOURCES).not.toContain('BUILD_SHA');
    });

    it('reports null rather than a placeholder when nothing is set', () => {
      const info = getBuildInfo({});
      expect(info.commit).toBeNull();
      expect(info.commitSource).toBeNull();
      // Specifically not these: a verifier comparing strings would treat any of
      // them as a value and report a mismatch instead of "unknown".
      expect(info.commit).not.toBe('unknown');
      expect(info.commit).not.toBe('');
    });

    it('rejects an unexpanded shell variable', () => {
      // A real way this goes wrong: `BUILD_ARG=$RAILWAY_GIT_COMMIT_SHA` in a
      // context where the variable is not set yet.
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: '$RAILWAY_GIT_COMMIT_SHA' }).commit).toBeNull();
    });

    it.each([
      ['a branch name', 'main'],
      ['a version label', 'v3-requirejwt'],
      ['a semver tag', '1.10.0'],
      ['too short to be a SHA', 'abc123'],
      ['non-hex characters', 'zzzzzzzz'],
      ['longer than a SHA', 'a'.repeat(41)],
      ['empty', ''],
      ['whitespace only', '   '],
    ])('rejects %s', (_label, value) => {
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: value }).commit).toBeNull();
    });

    it('skips an invalid high-priority source and uses a valid lower one', () => {
      // Otherwise a malformed Railway value would mask a good CI-stamped one.
      const { commit, commitSource } = resolveCommit({
        RAILWAY_GIT_COMMIT_SHA: 'not-a-sha',
        GIT_COMMIT_SHA: SHA,
      });
      expect(commit).toBe(SHA);
      expect(commitSource).toBe('GIT_COMMIT_SHA');
    });

    it('tolerates non-string env values without throwing', () => {
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: undefined }).commit).toBeNull();
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: null }).commit).toBeNull();
      expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: 12345 }).commit).toBeNull();
    });
  });

  describe('the stale labels are still reported, but plainly as labels', () => {
    it('keeps BUILD_SHA/BUILD_REVISION under a labels key, not as the commit', () => {
      const info = getBuildInfo({ BUILD_SHA: 'v3-requirejwt', BUILD_REVISION: 'v2-mcp-fix' });
      expect(info.labels.buildSha).toBe('v3-requirejwt');
      expect(info.labels.buildRevision).toBe('v2-mcp-fix');
      // The note is the part that stops the next reader repeating #1767's
      // proposal, so assert it actually says what it needs to.
      expect(info.labels.note).toMatch(/not the deployed commit/i);
    });

    it('omits labels entirely when unset, so absence is unambiguous', () => {
      // Rendering "unknown" here would reintroduce a value-shaped non-value.
      expect(getBuildInfo({})).not.toHaveProperty('labels');
    });

    it('a label is never promoted to commit even when it is the only value', () => {
      const info = getBuildInfo({ BUILD_SHA: 'v3-requirejwt' });
      expect(info.commit).toBeNull();
      expect(info.labels.buildSha).toBe('v3-requirejwt');
    });
  });

  describe('deployment context, for telling two environments apart', () => {
    it('reports branch and environment when Railway provides them', () => {
      const info = getBuildInfo({
        RAILWAY_GIT_COMMIT_SHA: SHA,
        RAILWAY_GIT_BRANCH: 'main',
        RAILWAY_ENVIRONMENT_NAME: 'production',
      });
      expect(info).toMatchObject({ commit: SHA, branch: 'main', environment: 'production' });
    });

    it('falls back to NODE_ENV for environment', () => {
      expect(getBuildInfo({ NODE_ENV: 'test' }).environment).toBe('test');
    });

    it('nulls absent context rather than omitting the keys', () => {
      // Keys always present keeps a consumer's shape stable across deploys.
      const info = getBuildInfo({});
      expect(info).toHaveProperty('branch', null);
      expect(info).toHaveProperty('deployedAt', null);
    });
  });

  /**
   * ANTI-VACUITY FLOOR.
   *
   * A validator this strict could pass every test above while rejecting
   * literally everything, which would make `commit` permanently null and the
   * whole change pointless — and null is the *expected* value in most cases
   * here, so the suite would stay green. Pin that a genuine SHA is accepted.
   */
  describe('the validator is not simply rejecting everything', () => {
    it('accepts real SHAs of both common lengths from this repo', () => {
      for (const sha of [SHA, 'c6ff80ae', '639ab9f4', '524aaaf4de0000000000000000000000000000ab']) {
        expect(resolveCommit({ RAILWAY_GIT_COMMIT_SHA: sha }).commit).toBe(sha.toLowerCase());
      }
    });

    it('every declared source is actually honoured', () => {
      // A source listed but never read would be dead config that looks like
      // coverage.
      expect(COMMIT_SOURCES.length).toBeGreaterThan(0);
      for (const key of COMMIT_SOURCES) {
        expect(resolveCommit({ [key]: SHA }).commitSource).toBe(key);
      }
    });
  });
});
