'use strict';

/**
 * Issue #1531 — request-time SSRF enforcement on outbound HTTP.
 *
 * #345 gave `validateWebhookUrl` a hostname blocklist, checked when a webhook
 * is CREATED. #1531's two findings are that this cannot close the hole:
 *
 *   1. DNS rebinding — the check matches the hostname STRING, so a name that
 *      resolves to 169.254.169.254 passes it.
 *   2. No re-validation at send time at all, and axios follows redirects by
 *      default, so a validated URL can 302 the request somewhere internal.
 *
 * WHAT MAKES THESE TESTS NON-VACUOUS
 *
 * The obvious test — "assert validateWebhookUrl is called before axios" —
 * would have PASSED on the vulnerable code for finding 1, because calling the
 * string check again produces the same answer. These tests therefore assert on
 * the RESOLVED ADDRESS and on the ACTUAL SOCKET TARGET:
 *
 *   - `dns.lookup` is stubbed to return an internal address for a public-
 *     looking hostname. That IS the rebinding attack, expressed as a test.
 *   - the pinned `lookup` function axios is handed is invoked, so a check that
 *     were performed and then discarded would fail here.
 *
 * Verified against the pre-fix code: with `safeRequest` reverted to
 * `axios.post(webhook.url, ...)`, the rebinding and redirect cases fail.
 */

const path = require('path');

const GUARD = path.join(__dirname, '../../utils/ipRangeGuard');
const SAFE = path.join(__dirname, '../../utils/safeOutboundRequest');

describe('#1531 isBlockedIp classifies resolved addresses as IPs, not strings', () => {
  const { isBlockedIp } = require(GUARD);

  /**
   * The cases that motivate a separate module. Each of these is internal and
   * is NOT matched by #345's BLOCKED_HOSTS regexes — reusing those on a
   * resolved IP, as #1531's recommendation suggests, would let them through.
   */
  test.each([
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback — what a dual-stack resolver returns'],
    ['::ffff:169.254.169.254', 'IPv4-mapped cloud metadata'],
    ['::ffff:10.1.2.3', 'IPv4-mapped RFC1918'],
    ['::127.0.0.1', 'deprecated IPv4-compatible loopback'],
    ['100.64.0.1', 'RFC 6598 carrier-grade NAT'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['224.0.0.1', 'multicast'],
  ])('blocks %s (%s)', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  test('the hostname regexes genuinely do NOT cover those — this is why the module exists', () => {
    const { BLOCKED_HOSTS } = require('../../utils/urlValidator');
    const missedByStringCheck = ['::ffff:127.0.0.1', '100.64.0.1', '192.0.0.1'];
    for (const ip of missedByStringCheck) {
      expect(BLOCKED_HOSTS.some((r) => r.test(ip))).toBe(false); // string check misses it
      expect(isBlockedIp(ip)).toBe(true);                        // IP check catches it
    }
  });

  test.each([
    '127.0.0.1', '127.1.1.1', '10.0.0.1', '172.16.0.1', '192.168.1.1',
    '169.254.169.254', '0.0.0.0', '::1', 'fc00::1', 'fd00::1', 'fe80::1',
  ])('blocks the classic target %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(true);
  });

  test.each([
    '8.8.8.8', '1.1.1.1', '93.184.216.34',
    '172.15.0.1',  // just below the RFC1918 block — must stay reachable
    '172.32.0.1',  // just above it
    '100.63.255.255', '100.128.0.1', // either side of CGNAT
    '2606:4700::1111', '::ffff:8.8.8.8',
  ])('allows the public address %s', (ip) => {
    expect(isBlockedIp(ip)).toBe(false);
  });

  test('an unparseable address is DENIED, not allowed', () => {
    // #970: a check that cannot be performed is a refusal. Returning false
    // here would turn a parser bug into an open SSRF path.
    for (const junk of ['', 'not-an-ip', 'example.com', null, undefined, 42, {}]) {
      expect(isBlockedIp(junk)).toBe(true);
    }
  });
});

describe('#1531 finding 1 — DNS rebinding is refused at request time', () => {
  let safeRequest;
  let BlockedRequestError;
  let dnsLookup;

  beforeEach(() => {
    jest.resetModules();
    jest.doMock('dns', () => {
      const actual = jest.requireActual('dns');
      return { ...actual, promises: { ...actual.promises, lookup: (...a) => dnsLookup(...a) } };
    });
    ({ safeRequest, BlockedRequestError } = require(SAFE));
  });

  afterEach(() => { jest.resetModules(); jest.dontMock('dns'); });

  test('a PUBLIC-LOOKING hostname that resolves to the metadata endpoint is refused', async () => {
    // This is the whole attack: the string passes validateWebhookUrl, and the
    // resolution is what is actually hostile.
    dnsLookup = async () => [{ address: '169.254.169.254', family: 4 }];

    await expect(safeRequest({ method: 'post', url: 'https://attacker.example.com/hook' }))
      .rejects.toThrow(/internal address 169\.254\.169\.254/);
  });

  test('and the string check it defeats really does pass that same URL', () => {
    // Proves the test above is testing something #345 does not cover, rather
    // than duplicating it.
    const { validateWebhookUrl } = require('../../utils/urlValidator');
    expect(() => validateWebhookUrl('https://attacker.example.com/hook')).not.toThrow();
  });

  test('refuses when ANY resolved address is internal, not just the first', async () => {
    // A name with one public and one internal A record. Approving it because
    // records[0] was public would leave the internal one reachable on a retry
    // or a different resolver ordering.
    dnsLookup = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ];

    await expect(safeRequest({ method: 'post', url: 'https://mixed.example.com/hook' }))
      .rejects.toThrow(/internal address 127\.0\.0\.1/);
  });

  test('refuses an IPv4-mapped IPv6 answer', async () => {
    // The form a dual-stack resolver actually returns for a name pointed at
    // loopback — and the one a BLOCKED_HOSTS-based IP check would miss.
    dnsLookup = async () => [{ address: '::ffff:127.0.0.1', family: 6 }];

    await expect(safeRequest({ method: 'post', url: 'https://rebind.example.com/hook' }))
      .rejects.toThrow(/internal address/);
  });

  test('a name that does not resolve is refused, not attempted', async () => {
    dnsLookup = async () => { const e = new Error('nope'); e.code = 'ENOTFOUND'; throw e; };

    await expect(safeRequest({ method: 'post', url: 'https://nx.example.com/hook' }))
      .rejects.toThrow(/Cannot resolve/);
  });

  test('an empty resolver answer is refused', async () => {
    dnsLookup = async () => [];
    await expect(safeRequest({ method: 'post', url: 'https://empty.example.com/hook' }))
      .rejects.toThrow(/no addresses returned/);
  });

  test('a literal internal IP is refused without a lookup at all', async () => {
    let looked = false;
    dnsLookup = async () => { looked = true; return [{ address: '8.8.8.8', family: 4 }]; };

    await expect(safeRequest({ method: 'post', url: 'http://169.254.169.254/latest/meta-data/' }))
      .rejects.toThrow(/internal address 169\.254\.169\.254/);
    expect(looked).toBe(false);
  });

  test('BlockedRequestError carries a distinguishable code', async () => {
    dnsLookup = async () => [{ address: '10.0.0.5', family: 4 }];
    await expect(safeRequest({ method: 'post', url: 'https://x.example.com/' }))
      .rejects.toMatchObject({ name: 'BlockedRequestError', code: 'EBLOCKEDHOST' });
    expect(new BlockedRequestError('x').code).toBe('EBLOCKEDHOST');
  });

  test('non-HTTP schemes are refused', async () => {
    dnsLookup = async () => [{ address: '8.8.8.8', family: 4 }];
    for (const url of ['file:///etc/passwd', 'gopher://x.example.com/']) {
      await expect(safeRequest({ method: 'get', url })).rejects.toThrow(/non-HTTP protocol|Invalid URL/);
    }
  });
});

describe('#1531 finding 2 — the approved address is PINNED and redirects refused', () => {
  let safeRequest;
  let dnsLookup;
  let axiosCalls;

  beforeEach(() => {
    jest.resetModules();
    axiosCalls = [];
    jest.doMock('dns', () => {
      const actual = jest.requireActual('dns');
      return { ...actual, promises: { ...actual.promises, lookup: (...a) => dnsLookup(...a) } };
    });
    jest.doMock('axios', () => {
      const fn = jest.fn(async (config) => { axiosCalls.push(config); return { status: 200, data: {}, headers: {} }; });
      fn.post = jest.fn();
      fn.get = jest.fn();
      return fn;
    });
    ({ safeRequest } = require(SAFE));
  });

  afterEach(() => { jest.resetModules(); jest.dontMock('dns'); jest.dontMock('axios'); });

  test('maxRedirects is 0 — a 3xx is never followed to an internal address', async () => {
    dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await safeRequest({ method: 'post', url: 'https://good.example.com/hook', data: {} });

    expect(axiosCalls).toHaveLength(1);
    expect(axiosCalls[0].maxRedirects).toBe(0);
  });

  test('axios is handed a lookup that returns ONLY the approved address', async () => {
    // Pinning is what closes the TOCTOU window. If the check were performed
    // and then axios allowed to resolve again, the second lookup is exactly
    // where a rebind lands.
    dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await safeRequest({ method: 'post', url: 'https://good.example.com/hook', data: {} });

    const { lookup } = axiosCalls[0];
    expect(typeof lookup).toBe('function');

    // Single-answer form.
    const single = await new Promise((resolve) => {
      lookup('good.example.com', {}, (err, address, family) => resolve({ err, address, family }));
    });
    expect(single.err).toBeNull();
    expect(single.address).toBe('93.184.216.34');
    expect(single.family).toBe(4);

    // all:true form — must not widen back to the resolver's full answer.
    const all = await new Promise((resolve) => {
      lookup('good.example.com', { all: true }, (err, records) => resolve({ err, records }));
    });
    expect(all.records).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  test('a legitimate public request still goes through unchanged', async () => {
    // The guard must not break delivery — a hardening change that blocks real
    // webhooks would be worse than the gap it closes.
    dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const res = await safeRequest({
      method: 'post',
      url: 'https://hooks.partner.example.com/x',
      data: { a: 1 },
      headers: { 'X-Webhook-Signature': 'sig' },
      timeout: 30000,
    });

    expect(res.status).toBe(200);
    expect(axiosCalls[0]).toMatchObject({
      method: 'post',
      url: 'https://hooks.partner.example.com/x',
      data: { a: 1 },
      headers: { 'X-Webhook-Signature': 'sig' },
      timeout: 30000,
    });
  });
});

describe('#1531 the call sites actually use the guard', () => {
  const fs = require('fs');

  /**
   * Source assertions, because the behavioural tests above cover the guard
   * itself — these pin that the three delivery paths route THROUGH it. A guard
   * nothing calls is #767's bug: correct code, never reached.
   */
  const webhookSrc = fs.readFileSync(path.join(__dirname, '../../services/webhookService.js'), 'utf8');
  const dataSrc = fs.readFileSync(path.join(__dirname, '../../services/dataProcessing.js'), 'utf8');

  test('webhookService requires safeRequest', () => {
    expect(webhookSrc).toMatch(/require\(['"]\.\.\/utils\/safeOutboundRequest['"]\)/);
  });

  test('NEITHER webhook delivery path calls axios.post directly any more', () => {
    // Both paths — initial delivery and retry. The retry path is the one
    // #1531 notes at line 379, and it is the likelier rebind window since it
    // fires long after validation.
    expect(webhookSrc).not.toMatch(/axios\.post\(\s*webhook\.url/);
    expect(webhookSrc).not.toMatch(/axios\.post\(\s*delivery/);
  });

  test('both webhook delivery paths call safeRequest', () => {
    const occurrences = webhookSrc.match(/safeRequest\(/g) || [];
    expect(occurrences.length).toBeGreaterThanOrEqual(2);
  });

  test('loadFromAPI routes through the guard too — the call site #1531 does not mention', () => {
    const body = dataSrc.slice(dataSrc.indexOf('async loadFromAPI'));
    const method = body.slice(0, body.indexOf('\n  }'));
    expect(method).toMatch(/safeRequest\(/);
    expect(method).not.toMatch(/axios\.get\(safeEndpoint/);
  });

  test('loadFromAPI keeps the creation-time check as well as the new one', () => {
    // Both layers, not a swap: validateWebhookUrl sees scheme, credentials and
    // ports that an IP check cannot.
    const body = dataSrc.slice(dataSrc.indexOf('async loadFromAPI'));
    const method = body.slice(0, body.indexOf('\n  }'));
    expect(method).toMatch(/validateWebhookUrl\(endpoint\)/);
    expect(method.indexOf('validateWebhookUrl')).toBeLessThan(method.indexOf('safeRequest'));
  });
});
