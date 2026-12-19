/**
 * Qoder model catalog fetcher.
 *
 * Calls /algo/api/v2/model/list (COSY-signed) on the inference host to get
 * the live catalog for an authenticated Qoder account, then caches the
 * per-model `model_config` blocks by key. Chat requests later look up the
 * exact server-published metadata for the model they want — Qoder's chat
 * endpoint silently downgrades to a different model when the wrong
 * model_config is sent.
 *
 * On any error the live cache stays empty and chatExecuteCall surfaces the
 * problem to the user as "model config not yet fetched, retry shortly".
 *
 * PAT (Personal Access Token, pt-...) connections: a PAT cannot sign COSY
 * requests directly, so we exchange it for a short-lived job token (jt-...)
 * via the region's jobToken/exchange endpoint (plain JSON POST), then use
 * that job token for signing. On intl, job-token traffic must hit api2.qoder.sh —
 * api3 rejects jt- with "Login expired" (403); CN serves it from the same
 * gateway host.
 *
 * The region (intl/cn) is derived from credentials.provider (or an explicit
 * options.region override) so the same catalog logic works for both sites.
 */

import { createHash } from "crypto";

import { proxyAwareFetch } from "../utils/proxyFetch.js";
import { buildCosyHeaders } from "../shared/qoder/cosy.js";
import {
  QODER_IDE_VERSION,
  QODER_CLIENT_TYPE,
  qoderRegionOf,
  qoderJobTokenExchangeUrl,
  qoderUserInfoUrl,
  qoderInferenceBase,
  QODER_STATIC_MODEL_CONFIGS,
} from "../shared/qoder/constants.js";

const FETCH_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h, same as the Kiro catalog
// A failed fetch caches no data, but /v1/models resolves the catalog on every
// visible-scope listing — an expired credential would otherwise put a
// FETCH_TIMEOUT_MS upstream call in front of each one. Suppress retries briefly
// instead. A thrown fetch (internal timeout, transport error) counts too — the
// caller's own abort does not. forceRefresh (chat's model_config fallback, the
// dashboard refresh, provider validate) always bypasses this.
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;

const PAT_PREFIX = "pt-";

// PAT → job-token cache: a job token is short-lived (24h), so we keep it per
// PAT and re-exchange once it is within 5 minutes of expiry.
const PAT_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const PAT_DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export function isQoderPat(token) {
  return typeof token === "string" && token.startsWith(PAT_PREFIX);
}

/**
 * Qoder's `price_factor` as a number, or null when the entry carries no usable
 * value. Number(null) and Number("") are both 0, so an explicitly-null factor
 * would otherwise read as "costs no credits" and tier the model free — same
 * guard modelTier.js applies to provider prices.
 */
function toPriceFactor(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** @type {Map<string, { accessToken: string, userId: string, expiresAt: number }>} */
const patJobCache = new Map();

/** @type {Map<string, { expiresAt: number, models: any[], rawConfigs: Map<string, object>, fetched: boolean }>} */
const catalogCache = new Map();

/** Cache key → timestamp until which a failed fetch suppresses retries. */
const failedAt = new Map();

/**
 * In-flight fetch promises keyed by cacheKey. Concurrent first-time
 * callers (parallel chat windows) all observe the same Promise so we
 * fan-out exactly one upstream request per credential per miss.
 * @type {Map<string, Promise<{ expiresAt: number, models: any[], rawConfigs: Map<string, object>, fetched: boolean } | null>>}
 */
const inflight = new Map();

/**
 * Exchange a Qoder PAT (pt-...) for a short-lived job token (jt-...).
 * This endpoint is plain JSON POST — NOT COSY-signed.
 */
async function exchangeJobToken(pat, proxyOptions = null, signal = null, region = "intl") {
  const res = await proxyAwareFetch(
    qoderJobTokenExchangeUrl(region),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "qodercli/1.0.0",
        "Cosy-Version": QODER_IDE_VERSION,
        "Cosy-ClientType": QODER_CLIENT_TYPE,
      },
      body: JSON.stringify({ personal_token: pat }),
      signal,
    },
    proxyOptions,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`qoder PAT exchange failed: ${res.status} ${text.slice(0, 200)}`);
  }
  const data = await res.json();
  if (!data.token) throw new Error("qoder PAT exchange returned no job token");

  let expiresAt = Date.now() + PAT_DEFAULT_TTL_MS;
  if (data.expires_at) {
    const parsed = Date.parse(data.expires_at);
    if (!Number.isNaN(parsed)) expiresAt = parsed;
  } else if (typeof data.expires_in === "number" && data.expires_in > 0) {
    expiresAt = Date.now() + data.expires_in;
  }
  return { jobToken: data.token, jobRefreshToken: data.refresh_token || "", expiresAt };
}

/**
 * Resolve the Qoder userId for a job token (needed for COSY signing).
 * Returns "" on any failure — callers fall back to the stored userId.
 */
async function fetchUserIdForJobToken(jobToken, proxyOptions = null, signal = null, region = "intl") {
  try {
    const res = await proxyAwareFetch(
      qoderUserInfoUrl(region),
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${jobToken}`,
          Accept: "application/json",
          "User-Agent": "qodercli/1.0.0",
        },
        signal,
      },
      proxyOptions,
    );
    if (!res.ok) return "";
    const data = await res.json().catch(() => ({}));
    return data.id || data.userId || data.user_id || "";
  } catch {
    return "";
  }
}

/**
 * Resolve a PAT to a job-token credential, cached per-PAT-per-region.
 */
async function resolvePatCredential(pat, proxyOptions = null, signal = null, region = "intl") {
  const cacheKey = `${region}:${pat}`;
  const cached = patJobCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > PAT_REFRESH_BUFFER_MS) return cached;

  const { jobToken, expiresAt } = await exchangeJobToken(pat, proxyOptions, signal, region);
  const userId = await fetchUserIdForJobToken(jobToken, proxyOptions, signal, region);
  const resolved = { accessToken: jobToken, userId, expiresAt };
  patJobCache.set(cacheKey, resolved);
  return resolved;
}

/**
 * Resolve connection credentials to COSY-signable form:
 *   - PAT (pt-...) connections → exchanged to a job token (jt-...) + userId
 *   - everything else → passed through unchanged
 *
 * Region defaults to the one implied by credentials.provider (qoder-cn → cn).
 */
export async function resolveQoderCredentials(credentials, proxyOptions = null, signal = null, region) {
  const raw = credentials?.apiKey || credentials?.accessToken;
  if (isQoderPat(raw)) {
    const effRegion = region || qoderRegionOf(credentials?.provider);
    const resolved = await resolvePatCredential(raw, proxyOptions, signal, effRegion);
    return {
      ...credentials,
      accessToken: resolved.accessToken,
      apiKey: undefined,
      providerSpecificData: {
        authMethod: "pat",
        ...(credentials?.providerSpecificData || {}),
        userId: resolved.userId || credentials?.providerSpecificData?.userId || "",
        machineId: credentials?.providerSpecificData?.machineId || "",
      },
    };
  }
  return credentials;
}

/**
 * Stable cache key per credential+region (so different login sessions for the
 * same account share an entry, and the same PAT on both sites stays apart).
 */
function cacheKey(credentials) {
  const psd = credentials?.providerSpecificData || {};
  const seed = psd.userId || credentials?.refreshToken || credentials?.accessToken || "anonymous";
  const region = qoderRegionOf(credentials?.provider);
  return createHash("sha256").update(`qoder:${region}:${seed}`).digest("hex");
}

/** PAT token a connection will exchange, from apiKey (usual) or accessToken. */
function patTokenOf(credentials) {
  const raw = credentials?.apiKey || credentials?.accessToken;
  return isQoderPat(raw) ? raw : null;
}

/**
 * Suppression key for a PAT exchange that never produced a userId. The catalog
 * cacheKey would otherwise fall through to "anonymous" (a PAT lives in apiKey,
 * with no accessToken), and every distinct PAT would share one window. The map
 * stores only the hash — the raw token is not kept or logged.
 */
function patSuppressionKey(credentials, region) {
  const token = patTokenOf(credentials) || "";
  const effRegion = region || qoderRegionOf(credentials?.provider);
  return createHash("sha256").update(`qoder-pat:${effRegion}:${token}`).digest("hex");
}

function forgetPatSuppression(credentials) {
  if (!patTokenOf(credentials)) return;
  for (const region of ["intl", "cn"]) failedAt.delete(patSuppressionKey(credentials, region));
}

/**
 * Strip credential -> COSY creds for buildCosyHeaders.
 */
function cosyCredsFromConnection(credentials) {
  const psd = credentials?.providerSpecificData || {};
  return {
    userId: psd.userId,
    authToken: credentials.accessToken,
    name: credentials.displayName || "",
    email: credentials.email || "",
    machineId: psd.machineId || "",
  };
}

/**
 * Fetch the live model list for this credential. Returns:
 *   { models: [{ id, name, contextLength, isVL, isReasoning, ... }, ...],
 *     rawConfigs: Map<modelKey, modelConfigObject> }
 * or `null` on any error.
 */
async function fetchQoderCatalogRaw(credentials, signal, proxyOptions = null, region = "intl") {
  const creds = cosyCredsFromConnection(credentials);
  if (!creds.userId || !creds.authToken) return null;

  // Intl job-token traffic is rejected by api3 ("Login expired" 403) — the
  // official qodercli serves it from api2 instead; CN uses the single gateway.
  const modelListUrl = `${qoderInferenceBase(credentials, region)}/algo/api/v2/model/list`;

  const headers = {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    ...buildCosyHeaders(Buffer.alloc(0), modelListUrl, creds),
  };

  const controller = new AbortController();
  let timer = null;
  let abortListener = null;
  let response;
  try {
    timer = setTimeout(() => controller.abort("timeout"), FETCH_TIMEOUT_MS);
    if (signal && typeof signal.addEventListener === "function") {
      // If the parent signal already aborted before we got here, the
      // 'abort' event has already fired and addEventListener won't
      // re-trigger it. Propagate the cancellation immediately.
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        abortListener = () => controller.abort(signal.reason);
        signal.addEventListener("abort", abortListener);
      }
    }
    response = await proxyAwareFetch(
      modelListUrl,
      {
        method: "GET",
        headers,
        signal: controller.signal,
      },
      proxyOptions,
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && abortListener) signal.removeEventListener("abort", abortListener);
  }

  if (!response.ok) return null;

  const body = await response.json().catch(() => null);
  if (!body || !Array.isArray(body.chat)) return null;

  const models = [];
  const rawConfigs = new Map();
  for (const entry of body.chat) {
    if (!entry || typeof entry !== "object") continue;
    const key = entry.key;
    if (!key) continue;

    // enable:false 的模型仍可在 IDE 使用，保留其配置并展示上游名称。
    rawConfigs.set(key, entry);

    const display = entry.display_name || key;
    // The display default must never be persisted as a measurement.
    const rawLimit = entry.max_input_tokens;
    const reportedCtx = typeof rawLimit === "string" ? Number(rawLimit) : rawLimit;
    const hasReportedCtx = Number.isSafeInteger(reportedCtx) && reportedCtx > 0;
    const ctx = hasReportedCtx ? reportedCtx : 131_072;
    // Qoder bills in credits via `price_factor`; a promo zeroes it and sets
    // `is_free` (Qwen3.8-Flash / DeepSeek-Flash today). classifyTier() on the
    // dashboard side reads `is_free`, so keep the flag instead of collapsing it.
    const priceFactor = toPriceFactor(entry.price_factor);
    models.push({
      id: key,
      name: `${display}`,
      contextLength: ctx,
      ...(hasReportedCtx ? {} : { contextLengthEstimated: true }),
      isVL: !!entry.is_vl,
      isReasoning: !!entry.is_reasoning,
      maxOutputTokens: Number(entry.max_output_tokens) || 0,
      description: entry.description || "",
      is_free: entry.is_free === true || priceFactor === 0,
      priceFactor,
    });
  }

  return { models, rawConfigs };
}

/**
 * Get the cached model_config block for a given model key, fetching the
 * catalog first if needed. Returns null when the catalog can't be fetched
 * (so callers can fall back to the static registry).
 */
export async function getQoderModelConfig(credentials, modelKey, options = {}) {
  const cached = await resolveQoderModels(credentials, options);
  if (!cached) return null;
  const config = cached.rawConfigs.get(modelKey);
  if (!config) return null;
  // Defensive copy — chat code may mutate `key` to align with the alias path.
  return { ...config, key: modelKey };
}

/**
 * Resolve the live model catalog + raw configs for a credential. Caches
 * results for CACHE_TTL_MS so repeated chat requests don't re-fetch, and
 * deduplicates concurrent misses so parallel chat windows fan-out exactly
 * one upstream request per credential. A failed fetch — HTTP error, internal
 * timeout, or transport error — suppresses retries for NEGATIVE_CACHE_TTL_MS
 * and returns null. The caller's own abort is not suppressed. A failed PAT
 * exchange is suppressed the same way, keyed per token and region.
 * forceRefresh bypasses both caches.
 */
export async function resolveQoderModels(credentials, options = {}) {
  const region = options.region || qoderRegionOf(credentials?.provider);
  const patKey = patTokenOf(credentials) ? patSuppressionKey(credentials, region) : null;
  if (patKey && !options.forceRefresh) {
    const blockedUntil = failedAt.get(patKey);
    if (blockedUntil && blockedUntil > Date.now()) return null;
  }
  let resolved;
  try {
    resolved = await resolveQoderCredentials(credentials, options.proxyOptions, options.signal, region);
  } catch (error) {
    // A listing the client already cancelled must not pin this PAT for 60s.
    if (options.signal?.aborted) throw error;
    if (patKey) failedAt.set(patKey, Date.now() + NEGATIVE_CACHE_TTL_MS);
    options.log?.warn?.("QODER", `PAT exchange failed: ${error.message}`);
    return null;
  }
  if (patKey) failedAt.delete(patKey);
  if (!resolved?.accessToken || !(resolved.providerSpecificData || {}).userId) return null;
  // Stamp the provider so cacheKey/catalog derive the region even when the
  // caller's credentials object didn't carry a provider id (e.g. /v1/models).
  if (resolved && !resolved.provider) {
    resolved.provider = region === "cn" ? "qoder-cn" : "qoder";
  }

  const key = cacheKey(resolved);
  const now = Date.now();
  if (!options.forceRefresh) {
    const cached = catalogCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached;
    }
    // Return the same null callers already read as "no catalog". A sentinel
    // entry with empty models would instead make routableQoderModels collapse
    // to the static Sonus/Cantus fallbacks rather than fail open.
    const blockedUntil = failedAt.get(key);
    if (blockedUntil && blockedUntil > now) return null;
  }

  // Coalesce concurrent misses on the same credential into one upstream call.
  // forceRefresh callers still get their own fetch (they wanted fresh data).
  const existing = inflight.get(key);
  if (existing && !options.forceRefresh) {
    return existing;
  }

  const fetchPromise = (async () => {
    // Catch here, not inside fetchQoderCatalogRaw, so a rejection becomes the
    // same null as an HTTP failure and the finally below drops it from inflight.
    // Rethrowing the caller's abort leaves no suppression and still clears inflight.
    let fetched;
    try {
      fetched = await fetchQoderCatalogRaw(resolved, options.signal, options.proxyOptions, region);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      failedAt.set(key, Date.now() + NEGATIVE_CACHE_TTL_MS);
      return null;
    }
    if (!fetched) {
      failedAt.set(key, Date.now() + NEGATIVE_CACHE_TTL_MS);
      return null;
    }
    failedAt.delete(key);
    const entry = {
      expiresAt: Date.now() + CACHE_TTL_MS,
      models: fetched.models,
      rawConfigs: fetched.rawConfigs,
      fetched: true,
    };
    catalogCache.set(key, entry);
    return entry;
  })();

  inflight.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    // Clear only if this is still the in-flight entry — a forceRefresh
    // call that started later may have replaced it.
    if (inflight.get(key) === fetchPromise) {
      inflight.delete(key);
    }
  }
}

/**
 * Free signal on a raw catalog entry: upstream sets `is_free` and zeroes
 * `price_factor` for promo models. An entry with no usable factor (absent,
 * null, "") is never treated as free — see toPriceFactor.
 */
function rawConfigIsFree(cfg) {
  return cfg?.is_free === true || toPriceFactor(cfg?.price_factor) === 0;
}

/**
 * Every model key the chat endpoint accepts for this credential: the IDE-visible
 * models first, then catalog entries flagged `enable:false` (hidden in the IDE
 * picker, e.g. by an account policy, but still served by agent_chat_generation —
 * see fetchQoderCatalogRaw). /v1/models uses this so the advertised list matches
 * what the router will actually route instead of collapsing to one or two keys.
 */
export function routableQoderModels(catalog) {
  if (!catalog) return [];
  const out = [];
  const seen = new Set();

  // Static fallback keys first (Sonus `smodel` / Cantus `cmodel`). The live
  // catalog often omits them, yet the executor still routes them through
  // QODER_STATIC_MODEL_CONFIGS — so they must not vanish from /v1/models just
  // because the live catalog replaced the static provider list. A catalog entry
  // for the same key always wins.
  const catalogKeys = new Set([
    ...(catalog.models || []).map((m) => m?.id),
    ...(catalog.rawConfigs ? [...catalog.rawConfigs.keys()] : []),
  ]);
  for (const [key, cfg] of Object.entries(QODER_STATIC_MODEL_CONFIGS)) {
    if (!key || seen.has(key) || catalogKeys.has(key)) continue;
    seen.add(key);
    out.push({ id: key, name: cfg.display_name || key, hidden: false, is_free: rawConfigIsFree(cfg) });
  }

  for (const m of catalog.models || []) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push({ id: m.id, name: m.name || m.id, hidden: false, is_free: m.is_free === true });
  }
  for (const [key, cfg] of catalog.rawConfigs || []) {
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: key, name: cfg?.display_name || key, hidden: true, is_free: rawConfigIsFree(cfg) });
  }
  return out;
}

export function invalidateQoderCatalog(credentials) {
  if (!credentials) return;
  const key = cacheKey(credentials);
  catalogCache.delete(key);
  failedAt.delete(key);
  forgetPatSuppression(credentials);
}

export function clearQoderCatalog() {
  catalogCache.clear();
  failedAt.clear();
}
