'use strict';

/**
 * Issue #1444 — `services/dataProcessing.js::loadFromAPI` fetched a
 * caller-named URL with no validation.
 *
 *     async loadFromAPI(endpoint, params = {}) {
 *       const axios = require('axios');
 *       const response = await axios.get(endpoint, { params });
 *       return DataFrame.fromArray(response.data);
 *     }
 *
 * `endpoint` arrives from `source.endpoint` in `loadDataFromSource`'s dispatch
 * with no scheme, host or allowlist check — the classic SSRF shape if a job
 * configuration is ever caller-supplied.
 *
 * REACHABILITY: latent, exactly as the issue states. A repo-wide grep finds no
 * caller of this service outside its own test; the similarly-named
 * `dataProcessingController` uses `batchProcessingService` instead. So this is
 * landmine removal, and the last test pins that claim so it stays verifiable
 * rather than drifting into folklore.
 *
 * WHY THE EXISTING VALIDATOR, NOT A NEW ONE
 *
 * `utils/urlValidator.js` was written for #345 to stop SSRF on webhook URLs,
 * and its blocklist already covers everything that matters here. Writing a
 * second URL validator would be the #984 drift waiting to happen: two lists
 * that must be corrected in step, where the next CVE-driven addition lands in
 * one and not the other.
 *
 * The name `validateWebhookUrl` is now slightly narrower than its use, which is
 * a fair criticism — but a shared validator with a stale name is strictly
 * better than two validators with accurate ones.
 *
 * WHY BLOCK THE INTERNAL SURFACE RATHER THAN ALLOWLIST HOSTS
 *
 * This loader exists to fetch arbitrary caller-named APIs, so there is no
 * legitimate host list to draw from — an allowlist would have to be invented
 * and would start empty, breaking the feature. Blocking the internal surface is
 * the control actually available.
 *
 * WHY THROW RATHER THAN RETURN EMPTY
 *
 * A blocked endpoint is a loud failure. Returning an empty DataFrame would let
 * a pipeline silently compute on no data and publish a confident wrong answer,
 * which is worse than a failed job.
 */

process.env.SKIP_DB_SETUP = 'true';
process.env.NODE_ENV = 'test';

// `axios.create` is needed by a transitive dependency (zerodbService, pulled in
// via memoryService), so the mock has to provide it as well as the `get` this
// suite actually asserts on.
jest.mock('axios', () => {
  const instance = {
    get: jest.fn(), post: jest.fn(), put: jest.fn(),
    patch: jest.fn(), delete: jest.fn(),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  // #1531: callable, because safeOutboundRequest invokes `axios(config)` so it
  // can pass a `lookup` that pins the already-checked address.
  const fn = jest.fn();
  Object.assign(fn, instance, { create: jest.fn(() => instance) });
  return fn;
});
/**
 * Issue #1531: resolve the fixture hostnames to a public address.
 *
 * `loadFromAPI` now goes through `utils/safeOutboundRequest`, which resolves
 * the target and refuses internal answers before connecting. Without this stub
 * these tests would depend on real DNS for `api.legit-partner.test`, which
 * does not resolve — and the guard would (correctly) refuse the request,
 * failing the "a legitimate external API is still reached" cases for a reason
 * that has nothing to do with what they assert.
 */
jest.mock('dns', () => {
  const actual = jest.requireActual('dns');
  return {
    ...actual,
    promises: {
      ...actual.promises,
      lookup: jest.fn(async () => [{ address: '93.184.216.34', family: 4 }]),
    },
  };
});

jest.mock('../../services/streamingService', () => ({
  publishEvent: jest.fn(async () => ({})),
}));

const axios = require('axios');

/**
 * Issue #1531: a view of the callable axios mock in the old positional shape.
 *
 * The fetch is now `axios({ method: 'get', url, params })`, because
 * safeOutboundRequest needs a config object to carry the pinned `lookup`.
 * This adapts each recorded call back to (url, config) so every assertion
 * below keeps its original meaning instead of being relaxed to fit.
 */
const axiosGet = {
  get mock() {
    return {
      calls: axios.mock.calls
        .filter(([c]) => c && (c.method === 'get' || c.method === 'GET'))
        .map(([{ url, params }]) => [url, { params }]),
    };
  },
  mockResolvedValue: (v) => axios.mockResolvedValue(v),
};


// The service exports a singleton; grab the class instance it exposes.
const dataProcessing = require('../../services/dataProcessing');

/** The instance that actually carries loadFromAPI. */
const svc = typeof dataProcessing.loadFromAPI === 'function'
  ? dataProcessing
  : dataProcessing.dataProcessingService || dataProcessing.default;

beforeEach(() => {
  jest.clearAllMocks();
  axiosGet.mockResolvedValue({ data: [{ a: 1 }] });
});

// ---------------------------------------------------------------------------
// The SSRF vectors
// ---------------------------------------------------------------------------

describe('#1444 loadFromAPI refuses to fetch internal targets', () => {
  test.each([
    // The one that matters most: IMDS on AWS and GCP both answer here, and a
    // successful fetch returns role credentials.
    ['AWS/GCP metadata by IP', 'http://169.254.169.254/latest/meta-data/iam/security-credentials/'],
    ['GCP metadata by name', 'http://metadata.google.internal/computeMetadata/v1/'],
    ['AWS EC2 metadata by name', 'http://instance-data.ec2.internal/latest/meta-data/'],
    ['the app itself', 'http://localhost:5000/api/v1/users'],
    ['loopback by IP', 'http://127.0.0.1:6379/'],
    ['private class A', 'http://10.0.0.5/internal'],
    ['private class B', 'http://172.16.0.1/internal'],
    ['private class C', 'http://192.168.1.1/admin'],
    ['IPv6 loopback', 'http://[::1]:5000/'],
    ['mDNS .local', 'http://redis.local/'],
    ['.internal domain', 'http://vault.internal/v1/secret'],
  ])('%s is blocked', async (_label, endpoint) => {
    await expect(svc.loadFromAPI(endpoint)).rejects.toThrow();
    // The assertion that matters: no request was made at all. A validator that
    // rejected AFTER the fetch would have already leaked the response.
    expect(axiosGet.mock.calls).toHaveLength(0);
  });

  test.each([
    ['file:', 'file:///etc/passwd'],
    ['gopher: (Redis protocol smuggling)', 'gopher://127.0.0.1:6379/_SET%20x%20y'],
    ['ftp:', 'ftp://internal.example/secrets'],
  ])('non-HTTP scheme %s is blocked', async (_label, endpoint) => {
    await expect(svc.loadFromAPI(endpoint)).rejects.toThrow();
    expect(axiosGet.mock.calls).toHaveLength(0);
  });

  test('embedded credentials are blocked', async () => {
    // A port-scanning and credential-smuggling vector even against an external
    // host, so it is refused regardless of where it points.
    await expect(svc.loadFromAPI('http://user:pass@evil.test/')).rejects.toThrow();
    expect(axiosGet.mock.calls).toHaveLength(0);
  });

  test('a restricted service port is blocked even on an external host', async () => {
    await expect(svc.loadFromAPI('http://evil.test:22/')).rejects.toThrow();
    expect(axiosGet.mock.calls).toHaveLength(0);
  });

  test.each([
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['a number', 1234],
    ['not a URL', 'not-a-url'],
    ['an object', { href: 'http://evil.test' }],
  ])('a malformed endpoint (%s) is refused, not fetched', async (_label, endpoint) => {
    await expect(svc.loadFromAPI(endpoint)).rejects.toThrow();
    expect(axiosGet.mock.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The feature must still work
// ---------------------------------------------------------------------------

describe('#1444 a legitimate external API is still reached', () => {
  /**
   * These assert that the guard LETS THE FETCH HAPPEN for a safe URL — not
   * that the method returns successfully.
   *
   * UPDATED BY #1480. When this was written the method could not return
   * successfully: `DataFrame.fromArray` does not exist on data-forge and this
   * file called it at nine sites, so every loader threw after its fetch. This
   * case therefore asserted `rejects.toThrow(/fromArray/)` — deliberately
   * pinning the *other* defect — and noted that asserting `axios.get` was
   * called with the validated URL was "the strongest honest claim available".
   *
   * #1480 fixed those nine sites, so the honest claim is now stronger: the
   * loader both reaches the fetch AND returns usable rows. Asserting the
   * success is strictly better evidence that the guard admits safe URLs than
   * asserting a downstream TypeError was reached, which could in principle
   * have been thrown before the request too.
   *
   * The `axios.get` assertion is kept, because it is what proves the
   * VALIDATED url was the one fetched rather than the raw input.
   */
  test('an https endpoint reaches the fetch, with the validated URL', async () => {
    const result = await svc.loadFromAPI('https://api.legit-partner.test/v1/data');

    // #1480: a real DataFrame now, not a TypeError.
    expect(typeof result.toArray).toBe('function');

    expect(axiosGet.mock.calls[0]).toEqual(
      ['https://api.legit-partner.test/v1/data', { params: {} }]);
  });

  test('query params are still forwarded', async () => {
    await svc.loadFromAPI('https://api.legit-partner.test/v1/data', { since: '2026-01-01' })
      .catch(() => {});

    expect(axiosGet.mock.calls[0]).toEqual([
      'https://api.legit-partner.test/v1/data',
      { params: { since: '2026-01-01' } }]);
  });

  test('loadDataFromSource routes an api source through the same guard', async () => {
    // The dispatch path the issue names, so the guard is proven to cover the
    // real entry point rather than only the method in isolation.
    await expect(
      svc.loadDataFromSource({ type: 'api', endpoint: 'http://169.254.169.254/' }),
    ).rejects.toThrow();
    // Blocked BEFORE any request.
    expect(axiosGet.mock.calls).toHaveLength(0);

    // A safe endpoint gets through the guard to the fetch.
    await svc.loadDataFromSource({
      type: 'api', endpoint: 'https://api.legit-partner.test/v1/data',
    }).catch(() => {});
    expect(axiosGet.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  test('the blocked path throws BEFORE the pre-existing fromArray defect', async () => {
    // Distinguishes the two failures, so a future fix to fromArray cannot make
    // the SSRF tests pass for the wrong reason.
    await expect(svc.loadFromAPI('http://169.254.169.254/')).rejects.not.toThrow(/fromArray/);
  });
});

// ---------------------------------------------------------------------------
// Structural claims
// ---------------------------------------------------------------------------

describe('#1444 structural guarantees', () => {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(
    path.join(__dirname, '../../services/dataProcessing.js'), 'utf8');

  test('it reuses the shared validator rather than a second local one', () => {
    // #984: two URL blocklists would have to be corrected in step, and the
    // next addition would land in one and not the other.
    expect(SRC).toMatch(/require\(['"]\.\.\/utils\/urlValidator['"]\)/);
    expect(SRC).toMatch(/validateWebhookUrl/);
  });

  test('axios.get is never called with the unvalidated endpoint', () => {
    // Pins the ORDER, which is the whole control: validate, then fetch.
    const body = SRC.slice(SRC.indexOf('async loadFromAPI'));
    const method = body.slice(0, body.indexOf('\n  }'));
    // #1531: the fetch is now `safeRequest({ ..., url: safeEndpoint })`. The
    // ORDER claim — validate, then fetch — is what this test is for, and it
    // still holds. Pinning the literal `axios.get(safeEndpoint)` spelling
    // would break on a change that made the request STRICTER, which is the
    // wrong way round for a security test.
    expect(method.indexOf('validateWebhookUrl')).toBeLessThan(method.indexOf('safeRequest'));
    expect(method).toMatch(/safeRequest\(\{[^}]*url:\s*safeEndpoint/);
    expect(method).not.toMatch(/axios\.get\(/);
  });

  test('this service is still not wired into any caller', () => {
    // Pins the issue's reachability claim. If someone wires it up later this
    // fails and points them here — the same approach taken for #1190.
    const root = path.join(__dirname, '../..');
    const dirs = ['controllers', 'routes', 'services', 'middleware'];
    const callers = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(p); continue; }
        if (!entry.name.endsWith('.js')) continue;
        if (p.endsWith('services/dataProcessing.js')) continue;
        const text = fs.readFileSync(p, 'utf8');
        if (/require\([^)]*['"][^'"]*\/dataProcessing['"]\)/.test(text)) callers.push(p);
      }
    };
    for (const d of dirs) walk(path.join(root, d));

    expect(callers).toEqual([]);
  });
});
