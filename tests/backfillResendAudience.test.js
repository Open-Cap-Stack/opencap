/**
 * Tests: backfill-resend-audience script (#2241)
 *
 * The critical property: --dry-run (the DEFAULT) writes NOTHING — it must not
 * call the marketing service's upsert. Also covers the usable-email filter.
 */

jest.mock('../services/zerodbService', () => ({
  initialize: jest.fn().mockResolvedValue(true),
  queryTable: jest.fn()
}));

jest.mock('../services/marketingAudienceService', () => ({
  upsertContact: jest.fn().mockResolvedValue({ ok: true }),
  getConfig: jest.fn(() => ({ configured: true }))
}));

// The script builds its user list via createModel('users', {}).find(...).
const mockFind = jest.fn();
jest.mock('../models/base/ZeroDBModel', () => ({
  createModel: jest.fn(() => ({ find: mockFind }))
}));

const marketingAudienceService = require('../services/marketingAudienceService');

describe('backfill-resend-audience (#2241)', () => {
  const OLD_ARGV = process.argv;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockFind.mockResolvedValue([
      { userId: 'u1', email: 'a@example.com', firstName: 'A', lastName: 'One' },
      { userId: 'u2', email: 'b@example.com', firstName: 'B', lastName: 'Two' },
      { userId: 'u3', email: '', firstName: 'C', lastName: 'Three' }, // invalid -> skipped
      { userId: 'u4', firstName: 'D', lastName: 'Four' } // missing email -> skipped
    ]);
  });

  afterEach(() => {
    process.argv = OLD_ARGV;
    jest.restoreAllMocks();
  });

  // Load the script and the exact marketing-service instance it binds to, in a
  // single isolated module registry so the `svc` we assert on IS the one the
  // script calls (isolateModules gives each block a fresh registry).
  function loadScript(argv) {
    process.argv = ['node', 'scripts/backfill-resend-audience.js', ...argv];
    let mod;
    let svc;
    jest.isolateModules(() => {
      mod = require('../scripts/backfill-resend-audience');
      svc = require('../services/marketingAudienceService');
    });
    return { mod, svc };
  }

  test('DRY RUN is the default and writes nothing (no upsert calls)', async () => {
    const { mod, svc } = loadScript([]); // no flags
    expect(mod.DRY_RUN).toBe(true);

    await mod.run();

    expect(svc.upsertContact).not.toHaveBeenCalled();
  });

  test('--dry-run explicitly also writes nothing', async () => {
    const { mod, svc } = loadScript(['--dry-run']);
    await mod.run();
    expect(svc.upsertContact).not.toHaveBeenCalled();
  });

  test('hasUsableEmail filters blank / missing / malformed addresses', () => {
    const { mod: { hasUsableEmail } } = loadScript([]);
    expect(hasUsableEmail('a@example.com')).toBe(true);
    expect(hasUsableEmail('  a@example.com  ')).toBe(true);
    expect(hasUsableEmail('')).toBe(false);
    expect(hasUsableEmail('   ')).toBe(false);
    expect(hasUsableEmail(undefined)).toBe(false);
    expect(hasUsableEmail('noatsign')).toBe(false);
  });

  test('--apply calls upsert only for rows with a usable email', async () => {
    const { mod, svc } = loadScript(['--apply']);
    await mod.run();
    // 4 rows, 2 with usable emails.
    expect(svc.upsertContact).toHaveBeenCalledTimes(2);
  });
});
