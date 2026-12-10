import { getServerVersion, SERVER_VERSION } from '../src/version.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// src/version.ts is generated from package.json by scripts/gen-version.cjs
// (run in `pretest`). These tests assert it is in sync and not drifted.
const pkg = JSON.parse(
  readFileSync(join(process.cwd(), 'package.json'), 'utf8')
) as { version: string };

describe('getServerVersion', () => {
  it('matches the version in package.json (no hardcoded drift)', () => {
    expect(getServerVersion()).toBe(pkg.version);
  });

  it('exports the same value as SERVER_VERSION', () => {
    expect(getServerVersion()).toBe(SERVER_VERSION);
  });

  it('is not pinned to the old drifted value 1.10.0', () => {
    expect(getServerVersion()).not.toBe('1.10.0');
  });

  it('returns a semver-shaped string', () => {
    expect(getServerVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
