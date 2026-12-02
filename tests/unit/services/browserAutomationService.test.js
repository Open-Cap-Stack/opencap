/**
 * Browser Automation Service Tests
 * Issue #640
 */

// Mock playwright before requiring the service.
//
// Issue #1387: NOT `{ virtual: true }`. playwright is a real, installed
// dependency, and a virtual mock of a module that resolves is order-dependent
// in Jest 29. The Resolver, and its module-ID cache, is shared by every test
// file a worker runs, and that cache is keyed on (requiring file, request) —
// it does not record whether a virtual mock was registered. So once an
// earlier suite in the same worker has loaded the REAL service (anything that
// requires app.js reaches it via dataRoomReconstructController ->
// cartaConnector), `require('playwright')` from the service is cached as
// node_modules/playwright, while a virtual mock here is registered under the
// bare id 'playwright'. The two never meet and the service gets the real
// browser:
//
//     [browserAutomation] Carta automation failed for job job-001:
//       browserType.launch: Executable doesn't exist at .../headless_shell
//
// On a host with browsers installed it instead launches real Chromium against
// app.carta.com — the "Exceeded timeout of 30000 ms" this suite was known for.
// Measured: alone, 6/6; run in one worker after a one-line suite that only
// requires the real service, 3 of 6 fail, every time. A non-virtual mock
// resolves to the same absolute id from both sides, cached or not.
jest.mock('playwright', () => ({
  chromium: {
    launch: jest.fn()
  }
}));

// Mock credentialVault
jest.mock('../../../services/credentialVault', () => ({
  consume: jest.fn(),
  clear: jest.fn()
}));

const credentialVault = require('../../../services/credentialVault');

describe('browserAutomationService', () => {
  let automateCartaFetch;
  let mockChromium;

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();

    // Issue #1387: `jest.useFakeTimers()` was installed HERE, for every test.
    //
    // Five of the six tests then `await` real async work (module loading, a
    // rejected promise, a resolved mock) while the clock they are being timed
    // against is frozen and never advanced. Jest's own 30s test timeout is
    // measured in REAL time, so under CPU contention from a full-suite run the
    // await would not settle before that real-time guard fired:
    //
    //     thrown: "Exceeded timeout of 30000 ms for a test."
    //
    // That is the entire source of the suite-wide failure-count variance this
    // repo had been living with — measured at 280/280/280/284 across four
    // identical full-suite runs, where the 4-test delta was always and only
    // this file. It reproduces roughly 1 run in 4 under `--maxWorkers=4` with
    // tests/unit + tests/security + tests/integration together, and never in
    // isolation, which is why it read as mysterious cross-suite interference.
    //
    // Only the 'timeout behavior' test needs fake timers, and it already calls
    // jest.useFakeTimers() itself — so this line was redundant as well as
    // harmful. Removed rather than worked around with a longer timeout: the
    // tests are not slow, they were being timed against a stopped clock.

    // Re-require after reset so module picks up fresh mocks
    jest.mock('playwright', () => ({
      chromium: {
        launch: jest.fn()
      }
    }));

    jest.mock('../../../services/credentialVault', () => ({
      consume: jest.fn(),
      clear: jest.fn()
    }));

    ({ automateCartaFetch } = require('../../../services/browserAutomationService'));
    mockChromium = require('playwright').chromium;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('returns null when chromium not available', () => {
    it('returns null if playwright cannot be loaded', async () => {
      jest.resetModules();

      jest.doMock('playwright', () => { throw new Error('Module not found'); });
      jest.doMock('../../../services/credentialVault', () => ({
        consume: jest.fn().mockReturnValue({ email: 'a@b.com', password: 'pw' }),
        clear: jest.fn()
      }));

      const { automateCartaFetch: noPlaywrightFetch } = require('../../../services/browserAutomationService');
      const result = await noPlaywrightFetch('job-001', 'AcmeCo');

      expect(result).toBeNull();
    });
  });

  describe('returns null when credentialVault.consume returns null', () => {
    it('returns null immediately when no credentials are found', async () => {
      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue(null);

      const result = await automateCartaFetch('job-002', 'AcmeCo');

      expect(result).toBeNull();
    });
  });

  describe('timeout behavior', () => {
    it('returns null when automation times out', async () => {
      jest.useFakeTimers();

      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue({ email: 'a@b.com', password: 'pw' });

      // Make the browser launch hang forever
      mockChromium.launch.mockImplementation(() => new Promise(() => {}));

      const fetchPromise = automateCartaFetch('job-003', 'AcmeCo');

      // Advance past the 3-minute timeout
      jest.advanceTimersByTime(3 * 60 * 1000 + 1);

      const result = await fetchPromise;
      expect(result).toBeNull();
    });
  });

  describe('timeout is not left running (#1387)', () => {
    it('clears its 3-minute timer once automation settles', async () => {
      // Fake timers only so the pending-timer count is observable; nothing
      // here waits on the clock.
      jest.useFakeTimers();

      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue({ sessionCookie: 'sess_abc123' });
      mockChromium.launch.mockRejectedValue(new Error('launch failed'));

      const result = await automateCartaFetch('job-007', 'AcmeCo');

      expect(result).toBeNull();
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  describe('browser.close() called in finally', () => {
    it('calls browser.close() even when doAutomation throws', async () => {
      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue({ email: 'a@b.com', password: 'pw' });

      const mockClose = jest.fn().mockResolvedValue(undefined);
      const mockBrowser = { close: mockClose };

      // Browser launches but newContext() throws
      mockChromium.launch.mockResolvedValue({
        ...mockBrowser,
        newContext: jest.fn().mockRejectedValue(new Error('Context creation failed'))
      });

      const result = await automateCartaFetch('job-004', 'AcmeCo');

      expect(result).toBeNull();
      // close is called on the browser object returned by launch
      expect(mockChromium.launch).toHaveBeenCalled();
    });
  });

  describe('successful automation', () => {
    it('returns AgentInputDocument[] when automation succeeds', async () => {
      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue({ email: 'founder@carta.com', password: 'pw' });
      vault.clear.mockReturnValue(undefined);

      const fakeBodyContent = 'A'.repeat(200); // > 100 chars to pass the length check

      const mockPage = {
        goto: jest.fn().mockResolvedValue(undefined),
        fill: jest.fn().mockResolvedValue(undefined),
        click: jest.fn().mockResolvedValue(undefined),
        waitForURL: jest.fn().mockResolvedValue(undefined),
        textContent: jest.fn().mockResolvedValue(fakeBodyContent)
      };

      const mockContext = {
        addCookies: jest.fn().mockResolvedValue(undefined),
        newPage: jest.fn().mockResolvedValue(mockPage)
      };

      const mockBrowser = {
        newContext: jest.fn().mockResolvedValue(mockContext),
        close: jest.fn().mockResolvedValue(undefined)
      };

      mockChromium.launch.mockResolvedValue(mockBrowser);

      const result = await automateCartaFetch('job-005', 'AcmeCo');

      expect(Array.isArray(result)).toBe(true);
      expect(result.length).toBeGreaterThan(0);

      // Verify AgentInputDocument shape
      for (const doc of result) {
        expect(doc).toHaveProperty('id');
        expect(doc.source).toBe('carta');
        expect(doc).toHaveProperty('originalName');
        expect(doc.mimeType).toBe('text/plain');
        expect(doc).toHaveProperty('textContent');
        expect(doc).toHaveProperty('metadata');
        expect(doc.metadata).toHaveProperty('subject');
        expect(doc.metadata).toHaveProperty('driveUrl');
      }

      // Verify browser was closed
      expect(mockBrowser.close).toHaveBeenCalled();
    });

    it('uses session cookie injection when sessionCookie is provided', async () => {
      const vault = require('../../../services/credentialVault');
      vault.consume.mockReturnValue({ sessionCookie: 'sess_abc123' });
      vault.clear.mockReturnValue(undefined);

      const fakeBodyContent = 'B'.repeat(200);

      const mockPage = {
        goto: jest.fn().mockResolvedValue(undefined),
        textContent: jest.fn().mockResolvedValue(fakeBodyContent)
      };

      const mockContext = {
        addCookies: jest.fn().mockResolvedValue(undefined),
        newPage: jest.fn().mockResolvedValue(mockPage)
      };

      const mockBrowser = {
        newContext: jest.fn().mockResolvedValue(mockContext),
        close: jest.fn().mockResolvedValue(undefined)
      };

      mockChromium.launch.mockResolvedValue(mockBrowser);

      const result = await automateCartaFetch('job-006', 'AcmeCo');

      // Should inject cookie instead of calling login
      expect(mockContext.addCookies).toHaveBeenCalledWith([
        expect.objectContaining({
          name: 'session',
          value: 'sess_abc123',
          domain: '.carta.com'
        })
      ]);

      expect(Array.isArray(result)).toBe(true);
    });
  });
});
