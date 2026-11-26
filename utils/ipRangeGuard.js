'use strict';

/**
 * Resolved-IP SSRF guard.
 * Issue #1531.
 *
 * WHY THIS IS NOT `utils/urlValidator.js`'s BLOCKED_HOSTS
 *
 * #345's `BLOCKED_HOSTS` is a list of regexes matched against a HOSTNAME
 * STRING, and as a hostname check it is correct — it catches `localhost`,
 * `*.internal`, a literal `169.254.169.254` typed into the form.
 *
 * #1531 proposes reusing it on a RESOLVED IP ("resolve once, pin the IP in the
 * request, re-check it's not in a blocked range"). Reusing those regexes for
 * that would be unsound, and measurably so — every one of these is a loopback
 * or otherwise internal address that `BLOCKED_HOSTS` does NOT match:
 *
 *   ::ffff:127.0.0.1   IPv4-mapped IPv6 loopback — what a dual-stack resolver
 *                      actually hands back for a name pointed at 127.0.0.1
 *   2130706433         127.0.0.1 as a decimal integer
 *   0x7f.1             hex-shorthand loopback
 *   100.64.0.1         carrier-grade NAT (RFC 6598) — not private, not public
 *   192.0.0.1          IETF protocol assignments (RFC 6890)
 *
 * The first is the one that matters most: `dns.lookup` with default options on
 * a dual-stack host returns the mapped form, so a DNS-rebinding payload aimed
 * at loopback would pass a `BLOCKED_HOSTS`-based "IP check" on the exact path
 * that check exists to defend.
 *
 * So an IP is checked AS AN IP here — parsed to bytes, compared against CIDR
 * ranges — rather than as text. Text comparison is what made the original gap
 * possible; a second layer of text comparison would inherit it.
 *
 * This module deliberately does NOT replace `validateWebhookUrl`. That stays
 * as the creation-time check on user input (scheme, credentials, ports,
 * obviously-internal names — things an IP check cannot see). This is the
 * request-time half #1531 identifies as missing.
 */

const net = require('net');

/**
 * Blocked IPv4 ranges, as [first byte(s) predicate] CIDRs.
 *
 * Sourced from the IANA special-purpose registries (RFC 6890 and successors)
 * rather than the usual "private + loopback" shortlist: SSRF targets include
 * the link-local metadata endpoint (169.254.169.254), CGNAT space on some
 * hosting providers, and 0.0.0.0/8 which several stacks treat as "this host".
 */
const BLOCKED_IPV4_CIDRS = [
  '0.0.0.0/8',          // "this" network — often routes to localhost
  '10.0.0.0/8',         // RFC 1918 private
  '100.64.0.0/10',      // RFC 6598 carrier-grade NAT
  '127.0.0.0/8',        // loopback
  '169.254.0.0/16',     // link-local — AWS/GCP/Azure metadata lives at .169.254
  '172.16.0.0/12',      // RFC 1918 private
  '192.0.0.0/24',       // IETF protocol assignments
  '192.0.2.0/24',       // TEST-NET-1
  '192.168.0.0/16',     // RFC 1918 private
  '198.18.0.0/15',      // benchmarking
  '198.51.100.0/24',    // TEST-NET-2
  '203.0.113.0/24',     // TEST-NET-3
  '224.0.0.0/4',        // multicast
  '240.0.0.0/4',        // reserved
  '255.255.255.255/32', // broadcast
];

/** Blocked IPv6 ranges. */
const BLOCKED_IPV6_CIDRS = [
  '::/128',        // unspecified
  '::1/128',       // loopback
  'fc00::/7',      // unique local (covers fc00:: and fd00::)
  'fe80::/10',     // link-local
  'ff00::/8',      // multicast
  '2001:db8::/32', // documentation
  '100::/64',      // discard-only
];

/** Parse dotted-quad IPv4 to a 4-byte Buffer. Returns null if not IPv4. */
function ipv4ToBytes(ip) {
  if (net.isIPv4(ip) !== true) return null;
  const parts = ip.split('.').map((p) => Number(p));
  return Buffer.from(parts);
}

/**
 * Parse IPv6 to a 16-byte Buffer, expanding `::` and IPv4-mapped tails.
 *
 * The IPv4-mapped tail is the case that motivated this module: `::ffff:a.b.c.d`
 * has to end up with a.b.c.d in the last four bytes so the IPv4 ranges apply
 * to it, which is why this is a real parser and not a regex.
 */
function ipv6ToBytes(ip) {
  if (net.isIPv6(ip) !== true) return null;

  let text = ip;
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone); // strip scope id (fe80::1%eth0)

  // An embedded IPv4 tail becomes two hex groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToBytes(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    text = `${text.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const rear = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fillCount = halves.length === 2 ? 8 - head.length - rear.length : 0;
  if (fillCount < 0) return null;

  const groups = [...head, ...Array(fillCount).fill('0'), ...rear];
  if (groups.length !== 8) return null;

  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    const value = parseInt(groups[i] || '0', 16);
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) return null;
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  }
  return bytes;
}

/** Parse any IP literal to bytes, or null. */
function ipToBytes(ip) {
  if (typeof ip !== 'string' || !ip) return null;
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  return ipv4ToBytes(bare) ?? ipv6ToBytes(bare);
}

/** Does `bytes` fall inside `cidr`? Both must be the same family. */
function inCidr(bytes, cidr) {
  const slash = cidr.lastIndexOf('/');
  const base = ipToBytes(cidr.slice(0, slash));
  const prefix = Number(cidr.slice(slash + 1));
  if (!base || base.length !== bytes.length) return false;

  const fullBytes = prefix >> 3;
  for (let i = 0; i < fullBytes; i += 1) {
    if (bytes[i] !== base[i]) return false;
  }
  const remainder = prefix & 7;
  if (remainder === 0) return true;
  const mask = 0xff << (8 - remainder) & 0xff;
  return (bytes[fullBytes] & mask) === (base[fullBytes] & mask);
}

/**
 * Is this IP address one we must never make an outbound request to?
 *
 * An UNPARSEABLE address returns true — denied. A value that reached here and
 * is not a recognisable IP means the resolver handed back something unexpected,
 * and #970's rule applies: a check that cannot be performed is a denial, not a
 * pass. Returning false would make a parser bug into an open SSRF path.
 *
 * @param {string} ip
 * @returns {boolean} true if the address is blocked
 */
function isBlockedIp(ip) {
  const bytes = ipToBytes(ip);
  if (!bytes) return true;

  // An IPv4-mapped IPv6 address is an IPv4 address; check it as one, or
  // ::ffff:127.0.0.1 slips past every IPv4 range above.
  if (bytes.length === 16) {
    const mappedPrefix = Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]);
    if (bytes.subarray(0, 12).equals(mappedPrefix)) {
      return BLOCKED_IPV4_CIDRS.some((c) => inCidr(bytes.subarray(12), c));
    }
    // Also the deprecated IPv4-compatible form ::a.b.c.d, excluding :: and ::1
    // which the IPv6 list already covers.
    if (bytes.subarray(0, 12).equals(Buffer.alloc(12)) && !bytes.subarray(12).equals(Buffer.from([0, 0, 0, 0])) && !bytes.subarray(12).equals(Buffer.from([0, 0, 0, 1]))) {
      return BLOCKED_IPV4_CIDRS.some((c) => inCidr(bytes.subarray(12), c));
    }
    return BLOCKED_IPV6_CIDRS.some((c) => inCidr(bytes, c));
  }

  return BLOCKED_IPV4_CIDRS.some((c) => inCidr(bytes, c));
}

module.exports = {
  isBlockedIp,
  ipToBytes,
  inCidr,
  BLOCKED_IPV4_CIDRS,
  BLOCKED_IPV6_CIDRS,
};
