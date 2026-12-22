// Shared helpers for image provider adapters

import { fetchPublic, assertPublicUrlResolved } from "../../../src/shared/utils/ssrfGuard.js";
import { MAX_IMAGE_BYTES, FETCH_TIMEOUT_MS, IMAGE_SIGNATURES } from "../../config/mediaConfig.js";

export const POLL_INTERVAL_MS = 1500;
export const POLL_TIMEOUT_MS = 120000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Map OpenAI size to provider-specific aspect ratio
export function sizeToAspectRatio(size) {
  if (!size || typeof size !== "string") return "1:1";
  const map = {
    "1024x1024": "1:1",
    "1024x1792": "9:16",
    "1792x1024": "16:9",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
  };
  return map[size] || "1:1";
}

// ---------------------------------------------------------------------------
// SSRF-hardened remote-image fetching.
//
// `urlToBase64` used to be a bare `fetch(url)`: any URL handed to it — a
// client-supplied input image (Cloudflare adapter) or a provider-reflected
// output URL (image generation core) — could point the server at loopback,
// link-local/cloud-metadata, or other internal hosts. It now goes through
// the shared SSRF guard (`fetchPublic`: literal + DNS-resolved IP checks and
// per-hop redirect re-validation), carries no credentials (no auth headers
// are ever attached, and URLs with userinfo are rejected outright), and is
// bounded by a timeout and a hard byte cap. The payload must also carry a
// recognised image signature, so a disguised non-image body is refused.
// ---------------------------------------------------------------------------

// Verify buffer magic bytes against the configured signatures (same source
// of truth as translator/concerns/image.js); return true when recognised.
function hasImageSignature(buf) {
  for (const { sig, offset, verifyWebp } of IMAGE_SIGNATURES) {
    if (buf.length < offset + sig.length) continue;
    let match = true;
    for (let i = 0; i < sig.length; i++) {
      if (buf[offset + i] !== sig[i]) { match = false; break; }
    }
    if (!match) continue;
    if (verifyWebp && !(buf.length >= 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50)) continue;
    return true;
  }
  return false;
}

// Normalise a trusted-origin list (array or comma-separated string) to a
// deduped list of `scheme://host[:port]` origins. Only http(s) entries
// without userinfo survive; anything else is dropped, never echoed.
export function normalizeTrustedOrigins(input) {
  const entries = typeof input === "string"
    ? input.split(",")
    : Array.isArray(input) ? input : [];
  const origins = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    try {
      const parsed = new URL(entry.trim());
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      if (parsed.origin === "null") continue;
      if (!origins.includes(parsed.origin)) origins.push(parsed.origin);
    } catch { /* invalid entry — ignore */ }
  }
  return origins;
}

// Operator-configured trusted origins for binary output fetched from a
// provider-returned URL. Env: IMAGE_BINARY_TRUSTED_ORIGINS (comma-separated
// origins, e.g. "https://v3.fal.media,https://cdn.example.com"). Read per
// call so it can be flipped in tests; unset/invalid means NO origin is
// trusted and callers must keep the JSON fallback instead of fetching.
export function getBinaryTrustedOrigins() {
  return normalizeTrustedOrigins(process.env.IMAGE_BINARY_TRUSTED_ORIGINS || "");
}

// Origin of a URL string, or null when it is not a usable http(s) URL.
export function getUrlOrigin(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.origin === "null" ? null : parsed.origin;
  } catch {
    return null;
  }
}

// True when `rawUrl` is http(s), carries no userinfo, and its exact origin
// is in the trusted list. URLs are never logged by this helper.
export function isTrustedImageOrigin(rawUrl, trustedOrigins) {
  const origins = normalizeTrustedOrigins(trustedOrigins);
  if (!origins.length) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return origins.includes(parsed.origin);
  } catch {
    return false;
  }
}

async function readLimitedBody(res, maxBytes) {
  const declared = Number.parseInt(res.headers?.get?.("content-length") || "", 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("Image response exceeds the size limit");
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new Error("Image response exceeds the size limit");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Image response exceeds the size limit");
  return buf;
}

// Fetch URL → base64, SSRF-hardened (see header note). Throws on any
// rejection — blocked host, redirect abuse, timeout, oversize payload, or
// non-image bytes — with messages that never echo the URL or credentials.
//
// options: { trustedOrigins, timeoutMs, maxBytes, maxRedirects, signal }
export async function urlToBase64(url, options = {}) {
  const {
    trustedOrigins = [],
    timeoutMs = FETCH_TIMEOUT_MS,
    maxBytes = MAX_IMAGE_BYTES,
    maxRedirects = 5,
    signal,
  } = options;

  let parsed;
  try { parsed = new URL(url); } catch { throw new Error("Invalid image URL"); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Blocked URL: unsupported protocol");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Blocked URL: credentials in URL are not allowed");
  }

  const controller = new AbortController();
  const timer = signal ? null : setTimeout(() => controller.abort(), timeoutMs);
  const fetchSignal = signal || controller.signal;
  try {
    const res = await fetchPublic(
      parsed.toString(),
      { signal: fetchSignal, headers: { Accept: "image/*" } },
      { trustedOrigins: normalizeTrustedOrigins(trustedOrigins), maxRedirects }
    );
    if (!res.ok) throw new Error(`Failed to fetch image: ${res.status}`);
    const buf = await readLimitedBody(res, maxBytes);
    if (!hasImageSignature(buf)) throw new Error("Blocked URL: response is not a recognised image");
    return buf.toString("base64");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Fetch a provider-returned image URL for binary output ONLY when its exact
// origin is trusted. Layers, in order:
//   1. trusted-origin gate (exact origin match; empty list trusts nothing);
//   2. IP/DNS verification via the SSRF guard — literal private/metadata
//      hosts and hostnames resolving to them are refused even when an
//      operator mistakenly trusts that origin;
//   3. `urlToBase64` with maxRedirects 0 — a redirect is never followed, so
//      bytes can only come from the trusted origin itself; no credentials
//      are sent, and size/timeout/signature limits apply.
// Returns base64, or null on any refusal/failure (caller keeps JSON).
export async function fetchTrustedImageBase64(rawUrl, trustedOrigins, options = {}) {
  const origins = normalizeTrustedOrigins(trustedOrigins);
  if (!origins.length) return null;
  if (!isTrustedImageOrigin(rawUrl, origins)) return null;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  try {
    await assertPublicUrlResolved(parsed.toString());
  } catch {
    return null;
  }
  try {
    return await urlToBase64(parsed.toString(), { ...options, trustedOrigins: [], maxRedirects: 0 });
  } catch {
    return null;
  }
}

const isTokenCount = (value) => Number.isSafeInteger(value) && value >= 0;

// Keep the original payload for API responses, but persist only verified counters.
export function readImageUsage(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokenCount;
  const output = raw.output_tokens ?? raw.completion_tokens ?? raw.candidatesTokenCount;
  if (!isTokenCount(input) || !isTokenCount(output)) return null;

  const tokens = { prompt_tokens: input, completion_tokens: output };
  const total = raw.total_tokens ?? raw.totalTokenCount ?? (input + output);
  const cached = raw.input_tokens_details?.cached_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? raw.cachedContentTokenCount;
  const reasoning = raw.output_tokens_details?.reasoning_tokens ?? raw.completion_tokens_details?.reasoning_tokens ?? raw.thoughtsTokenCount;
  if (isTokenCount(total)) tokens.total_tokens = total;
  if (isTokenCount(cached)) tokens.cached_tokens = cached;
  if (isTokenCount(reasoning)) tokens.reasoning_tokens = reasoning;
  return { reported: raw, tokens };
}

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}
