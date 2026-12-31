// SSRF guard: block internal/private/metadata targets for server-side fetch.
//
// Three layers, each closing a distinct bypass class documented in #3714:
//   1. assertPublicUrl        - synchronous literal-IP/hostname checks (cheap, for
//                                immediate rejection of obviously-bad input at request-build time).
//   2. assertPublicUrlResolved - adds DNS resolution so a hostname that merely
//                                *resolves* to a private/loopback address (e.g. a
//                                nip.io/sslip.io wildcard-DNS domain, or an attacker's
//                                own domain pointed at 127.0.0.1) is also rejected.
//   3. fetchPublic             - wraps fetch() with manual redirect handling so a
//                                validated public URL can't 30x its way to an
//                                internal target without the redirect target being
//                                re-validated through layer 2 first.
//
// Layer 1 alone previously had matching bugs, not just missing coverage: hostname
// checks ran on the raw string without normalizing a trailing dot ("localhost."),
// and the IPv6 check only recognized one textual representation of an IPv4-mapped
// address (dotted "::ffff:a.b.c.d") while Node/WHATWG URL parsing can normalize the
// same address to hex form ("::ffff:7f00:1") — a mismatch, not an oversight.

import dns from "node:dns";

const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_SUFFIXES = [".internal", ".local", ".localhost"];

// Parse dotted IPv4 to 32-bit integer, or null if not a valid IPv4 literal.
function ipv4ToInt(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

// Private/reserved IPv4 ranges as [startInt, maskBits].
const BLOCKED_V4_RANGES = [
  [ipv4ToInt("0.0.0.0"), 8],
  [ipv4ToInt("10.0.0.0"), 8],
  [ipv4ToInt("100.64.0.0"), 10], // CGNAT — also used by some cloud metadata proxies
  [ipv4ToInt("127.0.0.0"), 8],
  [ipv4ToInt("169.254.0.0"), 16], // includes 169.254.169.254 cloud metadata
  [ipv4ToInt("172.16.0.0"), 12],
  [ipv4ToInt("192.168.0.0"), 16],
];

function isBlockedIpv4Int(ip) {
  return BLOCKED_V4_RANGES.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  });
}

export function isBlockedIpv4(host) {
  const ip = ipv4ToInt(host);
  if (ip === null) return false;
  return isBlockedIpv4Int(ip);
}

function parseHextets(s) {
  if (s === "") return [];
  const segs = s.split(":");
  const out = [];
  for (const seg of segs) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    out.push(parseInt(seg, 16));
  }
  return out;
}

// Parse any textual IPv6 representation (including an embedded dotted-IPv4 tail,
// "::" compression in any position, and full/partial forms) into 8 16-bit groups.
// Returns null if the string isn't a valid IPv6 literal. Parsing into groups once
// and reasoning about the numeric value — rather than pattern-matching the source
// string — is what makes this immune to "which textual form did the URL parser
// pick" bugs: "::ffff:127.0.0.1" and "::ffff:7f00:1" produce identical groups.
export function parseIPv6ToGroups(rawHost) {
  let host = rawHost.toLowerCase();

  const v4TailMatch = host.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let v4Groups = null;
  if (v4TailMatch) {
    const v4Int = ipv4ToInt(v4TailMatch[1]);
    if (v4Int === null) return null;
    v4Groups = [(v4Int >>> 16) & 0xffff, v4Int & 0xffff];
    host = host.slice(0, host.length - v4TailMatch[1].length);
    if (host.endsWith("::")) {
      // "::" compression marker itself — leave both colons, the removed IPv4
      // fills the gap it represents.
    } else if (host.endsWith(":")) {
      host = host.slice(0, -1); // was just the "prevgroup:ipv4" separator
    }
  }

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const head = parseHextets(doubleColonParts[0]);
    const tail = parseHextets(doubleColonParts[1]);
    if (head === null || tail === null) return null;
    const v4Len = v4Groups ? v4Groups.length : 0;
    const missing = 8 - head.length - tail.length - v4Len;
    if (missing < 0) return null;
    groups = [...head, ...new Array(missing).fill(0), ...tail, ...(v4Groups || [])];
  } else {
    const all = parseHextets(host);
    if (all === null) return null;
    groups = [...all, ...(v4Groups || [])];
  }
  return groups.length === 8 ? groups : null;
}

export function isBlockedIpv6Groups(g) {
  const isZero = (n) => g[n] === 0;
  // loopback ::1
  if ([0, 1, 2, 3, 4, 5, 6].every(isZero) && g[7] === 1) return true;
  // unspecified ::
  if (g.every((x) => x === 0)) return true;
  // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  // unique local fc00::/7
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // IPv4-mapped ::ffff:0:0/96 (0:0:0:0:0:ffff:a.b.c.d — the 0xffff marker is
  // group index 5) and NAT64 well-known prefix 64:ff9b::/96 — both embed a
  // real IPv4 address in the low 32 bits; check it against the same IPv4
  // blocklist regardless of which prefix wraps it.
  const low32 = ((g[6] << 16) | g[7]) >>> 0;
  if ([0, 1, 2, 3, 4].every(isZero) && g[5] === 0xffff) return isBlockedIpv4Int(low32);
  if (g[0] === 0x0064 && g[1] === 0xff9b && [2, 3, 4, 5].every(isZero)) return isBlockedIpv4Int(low32);
  // IPv4-compatible ::a.b.c.d/96 (deprecated, still parseable) — excludes :: and ::1
  // which already matched above.
  if ([0, 1, 2, 3, 4, 5].every(isZero) && low32 !== 0 && low32 !== 1) return isBlockedIpv4Int(low32);
  return false;
}

function normalizeHost(hostname) {
  // A trailing dot marks an FQDN and is semantically insignificant
  // ("localhost." and "localhost" are the same host) but was being compared
  // as a literal character, letting it slip past every string-based check.
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function isBlockedHost(host) {
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) return true;
  if (isBlockedIpv4(host)) return true;
  if (host.includes(":")) {
    const groups = parseIPv6ToGroups(host.replace(/^\[|\]$/g, ""));
    if (groups && isBlockedIpv6Groups(groups)) return true;
  }
  return false;
}

// Throw if URL targets a non-public host by literal hostname/IP alone (no DNS
// resolution — see assertPublicUrlResolved for that). Caller should map to 400.
export function assertPublicUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");
}

async function resolveHost(host) {
  try {
    return await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    // Unknown is neither proof of a private host nor a reason to skip socket checks.
    return [];
  }
}

// An unknown DNS result must not become a permanent allow or deny during an upgrade.
export async function isInternalOnlyHost(hostname) {
  const host = normalizeHost(hostname).replace(/^\[|\]$/g, "");
  if (ipv4ToInt(host) !== null || host.includes(":")) return isBlockedHost(host);
  const addresses = await resolveHost(host);
  if (!addresses.length) return null;
  return addresses.every(({ address }) => isBlockedHost(address));
}

// Async: assertPublicUrl plus DNS resolution of non-literal hostnames, so a
// domain that merely *resolves* to a private/loopback/metadata address (wildcard-DNS
// services like nip.io/sslip.io, or an attacker-controlled domain with an A record
// pointed at 127.0.0.1) is rejected too, not just IPs typed directly into the URL.
export async function assertPublicUrlResolved(rawUrl, { requireDns = false } = {}) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");

  // Already a literal IPv4/IPv6 address — isBlockedHost above already covered it,
  // no DNS lookup applies (and dns.lookup would just echo it back anyway).
  const bracketless = host.replace(/^\[|\]$/g, "");
  if (ipv4ToInt(bracketless) !== null || bracketless.includes(":")) return;

  const addresses = await resolveHost(host);
  // A strict proxy may resolve a name differently. Require a local
  // decision before sending a redirect to an untrusted origin.
  if (requireDns && !addresses.length) throw new Error("Blocked URL: hostname resolution inconclusive");
  for (const { address, family } of addresses) {
    if (family === 4 ? isBlockedIpv4(address) : isBlockedIpv6Groups(parseIPv6ToGroups(address) || [])) {
      throw new Error("Blocked URL: hostname resolves to an internal host");
    }
  }
}

// True when the URL's origin is one the caller vouches for (an admin/deployment
// configured endpoint, e.g. a self-hosted SearXNG on loopback or a private
// Docker network). Such origins skip the public-only rule; nothing else does.
function isTrustedOrigin(rawUrl, trustedOrigins) {
  if (!trustedOrigins.length) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.origin === "null" || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
      return false;
    }
    return trustedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

// Credential-bearing request headers. Native fetch strips Authorization on a
// cross-origin redirect; a manual redirect loop that replays `init` verbatim
// would otherwise forward every credential the caller attached for the first
// origin — Authorization, provider API-key/token headers (X-API-Key,
// x-goog-api-key, X-Subscription-Token, …), Cookie — to whatever public origin
// the first hop redirects to. Matching is by name pattern, case-insensitively,
// so provider-specific spellings are covered without enumerating each one.
const CREDENTIAL_HEADER_EXACT = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "cookie2",
  "referer",
  "referrer",
]);

function isCredentialHeader(name) {
  const n = String(name).trim().toLowerCase();
  return (
    CREDENTIAL_HEADER_EXACT.has(n) ||
    n.includes("api-key") ||
    n.includes("apikey") ||
    n.includes("auth") ||
    n.includes("token") ||
    n.includes("secret") ||
    n.includes("password") ||
    n.includes("passwd") ||
    n.includes("credential") ||
    n.includes("cookie")
  );
}

// Return a copy of `headers` (in the same HeadersInit shape) with every header
// matching `shouldRemove` dropped. The caller's object is never mutated:
// a Headers instance is cloned before deleting, arrays/objects are rebuilt.
function filterHeaders(headers, shouldRemove) {
  if (!headers) return headers;
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const copy = new Headers(headers);
    for (const name of [...copy.keys()]) {
      if (shouldRemove(name)) copy.delete(name);
    }
    return copy;
  }
  if (Array.isArray(headers)) {
    return headers.filter((entry) => entry && !shouldRemove(entry[0]));
  }
  const proto = Object.getPrototypeOf(headers);
  if (proto === Object.prototype || proto === null) {
    return Object.fromEntries(Object.entries(headers).filter(([name]) => !shouldRemove(name)));
  }
  try {
    const copy = new Headers(headers);
    for (const name of [...copy.keys()]) {
      if (shouldRemove(name)) copy.delete(name);
    }
    return copy;
  } catch {
    return headers;
  }
}

function urlOrigin(rawUrl) {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

function isCrossOrigin(a, b) {
  const oa = urlOrigin(a);
  const ob = urlOrigin(b);
  return !oa || !ob || oa === "null" || ob === "null" || oa !== ob;
}

// fetch() with SSRF-safe manual redirect handling: each hop's target is
// re-validated through assertPublicUrlResolved before being followed, so a
// validated public URL can't 30x its way to an internal target. Bounded to
// maxRedirects hops (fetch's own default following behavior has no bound
// relevant here since we never let it auto-follow).
//
// Credential hygiene on redirects (the manual loop must not replay `init`
// blindly): when a hop changes origin — host, scheme (incl. https->http
// downgrade) or port — credential headers and URL userinfo are stripped and
// never restored, even if a later hop returns to the original origin.
// Fetch-spec redirect semantics are applied: 303 (except HEAD) and 301/302
// POST become GET with the body and Content-* headers dropped. A body that
// would be replayed unchanged across origins (307/308) is refused outright,
// since a body can itself carry a credential (e.g. an OIDC client_secret).
//
// trustedOrigins exempts deployment-configured endpoints (which may be internal)
// from the public-only rule; every other hop — including a redirect out of a
// trusted origin — still goes through the full guard.
export async function fetchPublic(url, init = {}, {
  maxRedirects = 5,
  trustedOrigins = [],
  fetchImpl = fetch,
  conclusiveDnsOnCrossOriginRedirect = false,
} = {}) {
  const assertAllowed = async (target, requireDns = false) => {
    if (isTrustedOrigin(target, trustedOrigins)) return;
    await assertPublicUrlResolved(target, { requireDns });
  };
  await assertAllowed(url);
  let currentUrl = url;
  let currentInit = { ...init };
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(currentUrl, { ...currentInit, redirect: "manual" });
    const isRedirect = res.status >= 300 && res.status < 400;
    const location = isRedirect ? res.headers.get("location") : null;
    if (!location) return res;
    if (hop >= maxRedirects) throw new Error("Blocked URL: too many redirects");
    const next = new URL(location, currentUrl);
    const crossOrigin = isCrossOrigin(currentUrl, next.toString());
    await assertAllowed(next.toString(), conclusiveDnsOnCrossOriginRedirect && crossOrigin);
    const method = String(currentInit.method || "GET").toUpperCase();
    const becomesGet =
      res.status === 303 ? method !== "HEAD" : (res.status === 301 || res.status === 302) && method === "POST";
    if (crossOrigin) {
      next.username = "";
      next.password = "";
      currentInit = { ...currentInit, headers: filterHeaders(currentInit.headers, isCredentialHeader) };
      if (!becomesGet && currentInit.body !== undefined && currentInit.body !== null) {
        throw new Error("Blocked URL: cross-origin redirect with request body refused");
      }
    }
    if (becomesGet) {
      currentInit = {
        ...currentInit,
        method: "GET",
        headers: filterHeaders(currentInit.headers, (name) => String(name).toLowerCase().startsWith("content-")),
      };
      delete currentInit.body;
      delete currentInit.duplex;
    }
    currentUrl = next.toString();
  }
}
