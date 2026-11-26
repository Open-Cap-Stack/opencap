'use strict';

/**
 * Request-time SSRF enforcement for outbound HTTP.
 * Issue #1531.
 *
 * #345 validates a webhook URL when it is CREATED. #1531's two findings are
 * that creation-time validation cannot close this hole:
 *
 *   Finding 1 — DNS rebinding. `validateWebhookUrl` matches the hostname
 *   STRING. `https://attacker.example.com/hook` passes it no matter what the
 *   name resolves to, so a low-TTL record can point at a public IP while the
 *   webhook is registered and at 169.254.169.254 by the time delivery fires.
 *
 *   Finding 2 — redirects, and no re-validation at send time at all. Neither
 *   delivery path re-checked the URL, and axios follows up to 5 redirects by
 *   default, so even a URL that was honestly public at creation time can 302
 *   the request to an internal address.
 *
 * HOW THIS CLOSES BOTH, AND WHY IT IS NOT JUST A SECOND validateWebhookUrl CALL
 *
 * Re-calling `validateWebhookUrl` immediately before `axios.post` — the
 * obvious reading of "re-validate before each request" — fixes NEITHER
 * finding. It would re-check the same hostname string against the same
 * regexes and reach the same verdict it reached at creation time. The rebind
 * happens in DNS, which the string never sees.
 *
 * So the check here is on the RESOLVED ADDRESS, and the resolved address is
 * then PINNED for the connection:
 *
 *   1. resolve the hostname ourselves,
 *   2. refuse if any returned address is internal (`isBlockedIp`),
 *   3. hand axios a `lookup` that returns only the address we already
 *      approved.
 *
 * Step 3 is what makes this airtight rather than advisory. Checking and then
 * letting axios resolve again is a TOCTOU window — the classic rebinding
 * attack is precisely two lookups returning different answers. Pinning means
 * the socket connects to the address that was approved, or not at all.
 *
 * Redirects are refused outright (`maxRedirects: 0`) rather than followed and
 * re-checked. Following them safely would mean repeating resolve-check-pin per
 * hop; refusing is simpler and correct for this use case, since a webhook
 * endpoint that answers 3xx is misconfigured regardless. A 3xx is surfaced to
 * the caller as the response it is, so existing delivery bookkeeping records
 * it as a failed delivery rather than a thrown exception.
 */

const dns = require('dns').promises;
const net = require('net');
const axios = require('axios');
const { isBlockedIp } = require('./ipRangeGuard');

/** Thrown when a request is refused for pointing at an internal address. */
class BlockedRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BlockedRequestError';
    this.code = 'EBLOCKEDHOST';
  }
}

/**
 * Resolve a hostname and approve a single address to connect to.
 *
 * ALL returned addresses must pass, not just the one we pick. A name with both
 * a public and an internal A record is a deliberate attack shape, and
 * approving it because the first address happened to be public would let a
 * retry — or a different resolver ordering — reach the internal one.
 *
 * @param {string} hostname
 * @returns {Promise<{address: string, family: number}>}
 * @throws {BlockedRequestError}
 */
async function resolveAndApprove(hostname) {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;

  // An IP literal needs no resolution — check it directly. Without this branch
  // `dns.lookup` on a literal would still work, but going through the same
  // check explicitly keeps the refusal reason accurate.
  if (net.isIP(bare) !== 0) {
    if (isBlockedIp(bare)) {
      throw new BlockedRequestError(`Refusing request to internal address ${bare}`);
    }
    return { address: bare, family: net.isIPv6(bare) ? 6 : 4 };
  }

  let records;
  try {
    records = await dns.lookup(bare, { all: true, verbatim: true });
  } catch (error) {
    // #970: a check that cannot be completed is a denial. A name that does not
    // resolve cannot be proven safe, so it is refused rather than attempted.
    throw new BlockedRequestError(`Cannot resolve ${bare}: ${error.code || error.message}`);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new BlockedRequestError(`Cannot resolve ${bare}: no addresses returned`);
  }

  for (const record of records) {
    if (isBlockedIp(record.address)) {
      throw new BlockedRequestError(
        `Refusing request to ${bare}: resolves to internal address ${record.address}`
      );
    }
  }

  return { address: records[0].address, family: records[0].family };
}

/**
 * Perform an outbound HTTP request with the resolved address checked and pinned.
 *
 * @param {Object} config - axios config; `url` and `method` required.
 * @returns {Promise<Object>} the axios response
 * @throws {BlockedRequestError} if the target resolves to an internal address
 */
async function safeRequest(config) {
  const { url } = config;
  if (!url || typeof url !== 'string') {
    throw new BlockedRequestError('A URL is required');
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new BlockedRequestError(`Invalid URL: ${url}`);
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new BlockedRequestError(`Refusing non-HTTP protocol ${parsed.protocol}`);
  }

  const approved = await resolveAndApprove(parsed.hostname);

  return axios({
    ...config,
    // Refuse redirects rather than follow them — see the header note.
    maxRedirects: 0,
    // Pin the approved address. axios/Node call this instead of resolving
    // again, so the socket cannot connect somewhere else between our check
    // and the connect().
    lookup: (_hostname, options, callback) => {
      if (options && options.all) {
        callback(null, [{ address: approved.address, family: approved.family }]);
      } else {
        callback(null, approved.address, approved.family);
      }
    },
  });
}

module.exports = { safeRequest, resolveAndApprove, BlockedRequestError };
