import { createHash, randomUUID } from "node:crypto";

import {
  ALIBABA_QUOTA_PROVIDERS,
  API_PREFIX,
  COMMODITY_CODE,
  EMPTY_TOKEN_RETRY_TTL_MS,
  GATEWAY_ACTION,
  GATEWAY_PRODUCT,
  GATEWAY_REGION,
  LAST_GOOD_TTL_MS,
  MAP_CAP,
  MAX_RESPONSE_BYTES,
  NEGATIVE_TTL_MS,
  OVERALL_DEADLINE_MS,
  QUOTA_COOKIE_KEYS,
  REQUEST_TIMEOUT_MS,
  SAFE_TIER_RE,
  SITE,
  TIER_TTL_MS,
  USAGE_TTL_MS,
  USER_AGENT,
  WINDOW_SPECS,
  isLoginRedirectUrl,
  validateQuotaCookieInput,
} from "../../config/alibabaQuotaConstants.js";
import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { num, resetAt } from "./quotaShared.js";

const INVALID_COOKIE_MESSAGE =
  "Cookie do console inválido: cole o header Cookie em uma linha ou exporte os cookies do domínio do console em JSON com o ticket de login válido.";
const SESSION_EXPIRED_MESSAGE =
  "Sessão do console expirada. Abra o console, faça login novamente e cole um cookie novo na edição da conexão.";
const NETWORK_ERROR_MESSAGE = "Não foi possível consultar a cota do Token Plan (falha de rede).";
const PROXY_CONFIG_ERROR_MESSAGE =
  "Não foi possível consultar a cota do Token Plan (configuração de proxy ou relay inválida).";
const H8_MESSAGE =
  "Nenhuma assinatura Personal/Solo do Token Plan internacional encontrada (Team/China não suportados)";
const TEMP_UNAVAILABLE_NOTICE = "Dados de cota temporariamente indisponíveis";

const TOKEN_ERROR_RE =
  /BailianGateway\.Workspace\.NotAuthorised|PostonlyOrTokenError|tokenerror|request has expired/i;
const SESSION_ERROR_RE = /NotLogined|NeedLogin/i;
const BENIGN_ENVELOPE_CODES = new Set(["200", "OK", "SUCCESS"]);

function getCacheStore() {
  if (!globalThis.__9rAlibabaQuotaCache) {
    globalThis.__9rAlibabaQuotaCache = {
      usage: new Map(),
      tier: new Map(),
      secToken: new Map(),
      inflight: new Map(),
      negative: new Map(),
      lastGood: new Map(),
      epoch: new Map(),
      controllers: new Map(),
    };
  }
  const store = globalThis.__9rAlibabaQuotaCache;
  if (!store.epoch) store.epoch = new Map();
  if (!store.controllers) store.controllers = new Map();
  return store;
}

function pruneMap(map, ttlForEntry) {
  const now = Date.now();
  for (const [key, entry] of map) {
    const ttl = typeof ttlForEntry === "function" ? ttlForEntry(entry) : ttlForEntry;
    if (!entry?.fetchedAt || now - entry.fetchedAt > ttl) map.delete(key);
  }
  while (map.size > MAP_CAP) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function capSimpleMap(map) {
  while (map.size > MAP_CAP) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function cacheKey(connectionId, keyFingerprint) {
  return JSON.stringify([connectionId, keyFingerprint]);
}

function fingerprintOf(cookie, siteKey, proxyOptions, secTokenOverride) {
  const proxySummary = proxyOptions
    ? [
        proxyOptions.proxyPoolId || "",
        proxyOptions.proxySource || "",
        proxyOptions.connectionProxyEnabled === true ? "1" : "0",
        proxyOptions.connectionProxyUrl || proxyOptions.url || "",
        proxyOptions.connectionNoProxy || proxyOptions.noProxy || "",
        proxyOptions.vercelRelayUrl || "",
        proxyOptions.strictProxy === true ? "1" : "0",
      ].join("|")
    : "";
  return createHash("sha256")
    .update(`${siteKey}\n${cookie}\n${proxySummary}\n${secTokenOverride}`)
    .digest("hex");
}

function hasHttpsProtocol(rawUrl) {
  try {
    return new URL(String(rawUrl || "").trim()).protocol === "https:";
  } catch {
    return false;
  }
}

function quotaProxyOptionsOf(proxyOptions) {
  if (!proxyOptions) return null;
  const relayUrl = String(proxyOptions.vercelRelayUrl || "").trim();
  const proxyUrl = String(proxyOptions.connectionProxyUrl ?? proxyOptions.url ?? "").trim();
  const intended =
    proxyOptions.proxyIntended === true ||
    proxyOptions.unresolvedRequiredProxy === true ||
    proxyOptions.proxySource === "error" ||
    Boolean(proxyOptions.proxyPoolId) ||
    proxyOptions.enabled === true ||
    proxyOptions.connectionProxyEnabled === true ||
    Boolean(proxyUrl) ||
    Boolean(relayUrl);
  const strictProxy = proxyOptions.strictProxy === true || intended;
  const unresolvedRequiredProxy = Boolean(
    proxyOptions.unresolvedRequiredProxy === true ||
      (strictProxy && intended && !proxyUrl && !relayUrl) ||
      (relayUrl && !hasHttpsProtocol(relayUrl)),
  );
  return {
    ...proxyOptions,
    strictProxy,
    proxyIntended: intended,
    unresolvedRequiredProxy,
    requireHttpsRelay: true,
    disableEnvFallback: intended,
    suppressErrorLogs: true,
  };
}

function readCookie(psd) {
  for (const key of QUOTA_COOKIE_KEYS) {
    const check = validateQuotaCookieInput(psd?.[key]);
    if (check.kind === "absent" || check.kind === "empty") continue;
    if (check.kind === "invalid" || check.kind === "blank") {
      return { kind: "invalid", value: "" };
    }
    return { kind: "valid", value: check.value };
  }
  return { kind: "absent", value: "" };
}

function isAsciiCookie(cookie) {
  return typeof cookie === "string" && cookie.length > 0 && /^[\x20-\x7E]+$/.test(cookie);
}

function parseCookiePair(cookie, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`);
  const m = re.exec(cookie);
  if (!m) return "";
  const raw = m[1].trim();
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function resolveConsoleSite(cookie, provider) {
  const hasAli = /(?:^|;\s*)login_aliyunid_ticket=[^;\s]/.test(cookie);
  const hasQc = /(?:^|;\s*)login_qwencloud_ticket=[^;\s]/.test(cookie);
  if (hasAli && !hasQc) return SITE.ALIYUN;
  if (hasQc && !hasAli) return SITE.QWENCLOUD;
  if (provider === "qwencloud") return SITE.QWENCLOUD;
  return SITE.ALIYUN;
}

export function extractSecToken(html) {
  const match = /SEC_?TOKEN["']?\s*[:=]\s*["']([^"']+)["']/i.exec(String(html || ""));
  return match ? match[1] : null;
}

function toRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function tryParseJson(value) {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return value;
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function expandEmbeddedJson(value, depth = 0) {
  if (depth > 8) return value;
  const parsed = tryParseJson(value);
  if (parsed !== value) return expandEmbeddedJson(parsed, depth + 1);
  if (!parsed || typeof parsed !== "object") return parsed;
  if (Array.isArray(parsed)) return parsed.map((item) => expandEmbeddedJson(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = expandEmbeddedJson(v, depth + 1);
  }
  return out;
}

function findFirstStringForKeys(obj, keys, depth = 0) {
  if (depth > 8 || obj == null) return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findFirstStringForKeys(item, keys, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof obj !== "object") return null;
  for (const key of keys) {
    if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim();
  }
  for (const val of Object.values(obj)) {
    const found = findFirstStringForKeys(val, keys, depth + 1);
    if (found) return found;
  }
  return null;
}

function innerFrame(data) {
  const root = toRecord(expandEmbeddedJson(data));
  const d = toRecord(root.data);
  const v2 = toRecord(d.DataV2);
  return toRecord(expandEmbeddedJson(v2.data ?? v2));
}

function extractFrameError(frame) {
  const rec = toRecord(frame);
  const rawErrorCode = String(rec.errorCode || rec.Code || "").trim();
  const rawCode = String(rec.code || "").trim();
  const code =
    rawErrorCode || (rawCode && !BENIGN_ENVELOPE_CODES.has(rawCode.toUpperCase()) ? rawCode : "");
  const msg = String(rec.errorMsg || rec.Message || rec.message || "").trim();
  if (code || msg) return { code, msg };
  return null;
}

function frameErrors(data) {
  const root = toRecord(expandEmbeddedJson(data));
  const d = toRecord(root.data);
  const v2 = toRecord(d.DataV2);
  const inner = toRecord(expandEmbeddedJson(v2.data ?? v2));
  const candidates = [];
  for (const frame of [inner, v2, d, root]) {
    const err = extractFrameError(frame);
    if (err) candidates.push(err);
  }
  const actionable = candidates.find(
    (e) =>
      TOKEN_ERROR_RE.test(`${e.code} ${e.msg}`) ||
      SESSION_ERROR_RE.test(`${e.code} ${e.msg}`),
  );
  if (actionable) return actionable;
  const withCode = candidates.find((e) => Boolean(e.code));
  if (withCode) return withCode;
  return candidates[0] || { code: "", msg: "" };
}

function isTokenError(code, msg) {
  return TOKEN_ERROR_RE.test(`${code || ""} ${msg || ""}`);
}

function isLoginHtml(text) {
  const raw = String(text || "");
  if (!/(?:<!doctype\s+html|<html)/i.test(raw)) return false;
  return /(?:<form[^>]+(?:login|signin)|account\.alibabacloud\.com|passport\.aliyun\.com|login\.qwencloud\.com|login-box|signin-form|please\s+sign\s+in)/i.test(
    raw,
  );
}

function classifySessionError(code, msg, status, bodyText) {
  const combined = `${String(code || "")} ${String(msg || "")}`;
  const notLogined = /\bNotLogined\b/i.test(combined);
  if (notLogined || /\bNeedLogin\b/i.test(combined)) {
    return { isSession: true, notLogined };
  }
  if (status === 401 || status === 403) {
    return { isSession: true, notLogined: false };
  }
  if (isLoginHtml(bodyText)) {
    return { isSession: true, notLogined: false };
  }
  return { isSession: false, notLogined: false };
}

function innerSuccess(inner) {
  return inner.success === true || inner.success === "true";
}

export function parseAlibabaGatewayEnvelope(raw) {
  const root = expandEmbeddedJson(raw);
  if (root?.successResponse === false) {
    return { ok: false, error: frameErrors(root), payload: null };
  }
  const inner = innerFrame(root);
  if (!innerSuccess(inner)) {
    return { ok: false, error: frameErrors(root), payload: null };
  }
  const payload = inner.data ?? inner;
  return { ok: true, error: { code: "", msg: "" }, payload };
}

function toFiniteRatio(raw) {
  if (raw === null || raw === undefined || typeof raw === "boolean" || typeof raw === "object") {
    return NaN;
  }
  if (typeof raw === "string" && raw.trim() === "") return NaN;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
}

function buildCornerstone(site, consoleSite, cookie) {
  const cornerstone = {
    feTraceId: randomUUID().toLowerCase(),
    feURL: site.dashboardUrl,
    protocol: "V2",
    console: "ONE_CONSOLE",
    productCode: "p_efm",
    domain: site.domain,
    consoleSite,
    xsp_lang: "en-US",
  };
  if (site.includeUserFields) {
    cornerstone.switchUserType = 3;
    cornerstone.userNickName = "";
    cornerstone.userPrincipalName = "";
  }
  const cna = parseCookiePair(cookie, "cna");
  if (cna && isAsciiCookie(cna)) cornerstone["X-Anonymous-Id"] = cna;
  return cornerstone;
}

function buildGatewayParams(endpoint, site, consoleSite, cookie, includeCommodity) {
  const data = { cornerstoneParam: buildCornerstone(site, consoleSite, cookie) };
  if (includeCommodity) data.commodityCode = COMMODITY_CODE;
  return JSON.stringify({
    Api: `${API_PREFIX}${endpoint}`,
    V: "1.0",
    Data: data,
  });
}

function buildGatewayHeaders(site, cookie) {
  const headers = {
    Cookie: cookie,
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json, text/plain, */*",
    Origin: `https://${site.domain}`,
    Referer: site.refererUrl,
    "User-Agent": USER_AGENT,
    "X-Requested-With": "XMLHttpRequest",
  };
  const csrf = parseCookiePair(cookie, "login_aliyunid_csrf") || parseCookiePair(cookie, "csrf");
  if (csrf && isAsciiCookie(csrf)) {
    headers["x-xsrf-token"] = csrf;
    headers["x-csrf-token"] = csrf;
  }
  return headers;
}

function combinedSignal(deadlineSignal, deadlineAt) {
  const remaining = Math.max(100, deadlineAt - Date.now());
  const timeoutMs = Math.min(REQUEST_TIMEOUT_MS, remaining);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (deadlineSignal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([deadlineSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

async function readBoundedText(response) {
  const lenHeader = response.headers?.get?.("content-length");
  if (lenHeader) {
    const len = Number(lenHeader);
    if (Number.isFinite(len) && len > MAX_RESPONSE_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("Response exceeded byte limit");
    }
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new Error("Response exceeded byte limit");
  }
  return text;
}

function readLocationHeader(response) {
  return response.headers?.get?.("location") || response.headers?.get?.("Location") || "";
}

async function gatewayPost(
  endpoint,
  site,
  consoleSite,
  cookie,
  secToken,
  quotaProxyOptions,
  includeCommodity,
  deadlineSignal,
  deadlineAt,
) {
  const api = `${API_PREFIX}${endpoint}`;
  const url = `${site.gatewayHost}/data/api.json?product=${GATEWAY_PRODUCT}&action=${GATEWAY_ACTION}&api=${encodeURIComponent(api)}`;
  const body = new URLSearchParams({
    product: GATEWAY_PRODUCT,
    action: GATEWAY_ACTION,
    region: GATEWAY_REGION,
    language: "en-US",
    params: buildGatewayParams(endpoint, site, consoleSite, cookie, includeCommodity),
  });
  if (secToken) body.set("sec_token", secToken);

  let response;
  let text = "";
  try {
    response = await proxyAwareFetch(
      url,
      {
        method: "POST",
        headers: buildGatewayHeaders(site, cookie),
        body: body.toString(),
        redirect: "manual",
        strictTls: true,
        signal: combinedSignal(deadlineSignal, deadlineAt),
      },
      quotaProxyOptions,
    );

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      const loc = readLocationHeader(response);
      if (loc) {
        try {
          const target = new URL(loc, url);
          if (isLoginRedirectUrl(target)) {
            return { ok: false, kind: "session", notLogined: false, status: response.status, parsed: null, text: "" };
          }
        } catch {}
      }
      return { ok: false, kind: "error", status: response.status, parsed: null, text: "" };
    }

    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, kind: "session", notLogined: false, status: response.status, parsed: null, text: "" };
    }

    text = await readBoundedText(response);
  } catch {
    return { ok: false, kind: "network", status: 0, parsed: null, text: "" };
  }

  if (response.status !== 200) {
    if (isLoginHtml(text)) {
      return { ok: false, kind: "session", notLogined: false, status: response.status, parsed: null, text };
    }
    return { ok: false, kind: "error", status: response.status, parsed: null, text };
  }

  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }

  if (!parsed) {
    if (isLoginHtml(text)) {
      return { ok: false, kind: "session", notLogined: false, status: response.status, parsed: null, text };
    }
    return { ok: false, kind: "error", status: response.status, parsed: null, text };
  }

  const envelope = parseAlibabaGatewayEnvelope(parsed);
  if (!envelope.ok) {
    const err = envelope.error || { code: "", msg: "" };
    if (isTokenError(err.code, err.msg)) {
      return { ok: false, kind: "token", status: response.status, parsed, text };
    }
    const sess = classifySessionError(err.code, err.msg, response.status, text);
    if (sess.isSession) {
      return {
        ok: false,
        kind: "session",
        notLogined: sess.notLogined,
        status: response.status,
        parsed,
        text,
      };
    }
    return { ok: false, kind: "error", status: response.status, parsed, text, err };
  }

  return { ok: true, kind: "ok", status: response.status, payload: envelope.payload, parsed, text };
}

async function followSameOriginRedirects(
  initialUrl,
  cookie,
  quotaProxyOptions,
  deadlineSignal,
  deadlineAt,
  maxHops = 3,
) {
  let url = initialUrl;
  const origin = new URL(initialUrl);
  for (let hop = 0; hop <= maxHops; hop++) {
    let response;
    try {
      response = await proxyAwareFetch(
        url,
        {
          method: "GET",
          headers: {
            Cookie: cookie,
            Accept: "text/html",
            "User-Agent": USER_AGENT,
            Referer: `https://${origin.host}/`,
            "Sec-Fetch-Site": "same-origin",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Dest": "document",
          },
          redirect: "manual",
          strictTls: true,
          signal: combinedSignal(deadlineSignal, deadlineAt),
        },
        quotaProxyOptions,
      );
    } catch {
      return { html: "", sessionExpired: false };
    }

    const status = response.status;
    if (status >= 300 && status < 400) {
      await response.body?.cancel?.().catch(() => {});
      if (hop >= maxHops) return { html: "", sessionExpired: false };
      const location = readLocationHeader(response);
      if (!location) return { html: "", sessionExpired: false };
      let target;
      try {
        target = new URL(location, url);
      } catch {
        return { html: "", sessionExpired: false };
      }
      if (target.origin !== origin.origin || target.protocol !== "https:") {
        return { html: "", sessionExpired: isLoginRedirectUrl(target) };
      }
      url = target.toString();
      continue;
    }

    if (status !== 200) {
      await response.body?.cancel?.().catch(() => {});
      return { html: "", sessionExpired: false };
    }

    try {
      const html = await readBoundedText(response);
      return { html, sessionExpired: false };
    } catch {
      return { html: "", sessionExpired: false };
    }
  }
  return { html: "", sessionExpired: false };
}

function readSiteSecTokenOverride(psd, site) {
  const raw = String(psd?.[site.secTokenKey] ?? "").trim();
  return raw && isAsciiCookie(raw) ? raw : "";
}

async function resolveSecToken(
  site,
  cookie,
  psd,
  cacheK,
  connectionId,
  store,
  quotaProxyOptions,
  {
    ignoreOverride = false,
    rejectedTokens = new Set(),
    isCurrentEpoch = () => true,
    deadlineSignal,
    deadlineAt = Date.now() + OVERALL_DEADLINE_MS,
  } = {},
) {
  const cached = store.secToken.get(cacheK);
  if (cached) {
    const ttl = cached.isEmpty ? EMPTY_TOKEN_RETRY_TTL_MS : TIER_TTL_MS;
    if (Date.now() - cached.fetchedAt < ttl && !rejectedTokens.has(cached.token)) {
      return { sessionExpired: false, token: cached.token };
    }
  }

  const cacheToken = (token, isEmpty = false) => {
    if (isCurrentEpoch()) {
      store.secToken.set(cacheK, {
        connectionId,
        token,
        isEmpty,
        fetchedAt: Date.now(),
      });
      pruneMap(store.secToken, (e) => (e?.isEmpty ? EMPTY_TOKEN_RETRY_TTL_MS : TIER_TTL_MS));
    }
  };

  if (!ignoreOverride) {
    const override = readSiteSecTokenOverride(psd, site);
    if (override && !rejectedTokens.has(override)) {
      cacheToken(override, false);
      return { sessionExpired: false, token: override };
    }
  }

  const { html, sessionExpired } = await followSameOriginRedirects(
    site.dashboardUrl,
    cookie,
    quotaProxyOptions,
    deadlineSignal,
    deadlineAt,
  );
  if (sessionExpired) return { sessionExpired: true, token: "" };

  const scraped = extractSecToken(html);
  if (scraped && isAsciiCookie(scraped) && !rejectedTokens.has(scraped)) {
    cacheToken(scraped, false);
    return { sessionExpired: false, token: scraped };
  }

  const fromCookie = parseCookiePair(cookie, "sec_token");
  if (fromCookie && isAsciiCookie(fromCookie) && !rejectedTokens.has(fromCookie)) {
    cacheToken(fromCookie, false);
    return { sessionExpired: false, token: fromCookie };
  }

  try {
    const infoUrl = `https://${site.domain}/tool/user/info.json`;
    const response = await proxyAwareFetch(
      infoUrl,
      {
        method: "GET",
        headers: {
          Cookie: cookie,
          Accept: "application/json, text/plain, */*",
          Referer: `https://${site.domain}/`,
          "User-Agent": USER_AGENT,
        },
        redirect: "manual",
        strictTls: true,
        signal: combinedSignal(deadlineSignal, deadlineAt),
      },
      quotaProxyOptions,
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel?.().catch(() => {});
      const loc = readLocationHeader(response);
      if (loc) {
        try {
          if (isLoginRedirectUrl(new URL(loc, infoUrl))) {
            return { sessionExpired: true, token: "" };
          }
        } catch {}
      }
    } else if (response.status === 401 || response.status === 403) {
      await response.body?.cancel?.().catch(() => {});
      return { sessionExpired: true, token: "" };
    } else if (response.status === 200) {
      const text = await readBoundedText(response);
      const parsed = tryParseJson(text);
      const expanded = parsed && typeof parsed === "object" ? expandEmbeddedJson(parsed) : null;
      const token = expanded ? findFirstStringForKeys(expanded, ["secToken", "sec_token"]) : "";
      if (token && isAsciiCookie(token) && !rejectedTokens.has(token)) {
        cacheToken(token, false);
        return { sessionExpired: false, token };
      }
    } else {
      await response.body?.cancel?.().catch(() => {});
    }
  } catch {
    // best-effort
  }

  cacheToken("", true);
  return { sessionExpired: false, token: "" };
}

function tierLimitFor(spec, tierLimits) {
  for (const key of spec.tierKeys) {
    const val = num(tierLimits?.[key], NaN);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

function buildQuotaRows(usagePayload, tierLimits) {
  const obj = toRecord(usagePayload);
  const quotas = {};
  for (const spec of WINDOW_SPECS) {
    for (const [pctField, resetField] of spec.pairs) {
      const rawRatio = toFiniteRatio(obj[pctField]);
      if (!Number.isFinite(rawRatio)) continue;
      const clamped = Math.min(Math.max(rawRatio, 0), 1);
      const tierLimit = tierLimitFor(spec, tierLimits);
      const total = tierLimit ?? 100;
      const used = Math.round(clamped * total * 100) / 100;
      quotas[spec.label] = {
        used,
        total,
        remainingPercentage: Math.round((1 - clamped) * 1000) / 10,
        resetAt: resetAt(obj[resetField]),
        unlimited: false,
        limitReached: rawRatio >= 1,
        unit: tierLimit ? "credits" : "%",
      };
      break;
    }
  }
  return { quotas };
}

function sanitizeTierLabel(specCode) {
  const trimmed = String(specCode || "").trim();
  if (!trimmed || !SAFE_TIER_RE.test(trimmed)) return null;
  return trimmed;
}

function planLabel(site, tier) {
  const safeTier = sanitizeTierLabel(tier);
  if (safeTier) return `${site.planLabel} (${safeTier})`;
  return site.planLabel;
}

function resolveTier(subscriptionPayload) {
  const raw = Array.isArray(subscriptionPayload)
    ? subscriptionPayload[0]
    : (subscriptionPayload?.list?.[0] ?? subscriptionPayload?.subscriptions?.[0] ?? subscriptionPayload);
  const sub = toRecord(raw);
  return (
    String(sub.specCode || sub.spec_code || sub.planName || sub.plan_name || "").trim() || null
  );
}

function resolveTierLimits(quotaConfigPayload, specCode) {
  const config = toRecord(quotaConfigPayload);
  const map = toRecord(config.configMap || config);
  let tierRaw = specCode ? map[specCode] : null;
  if (!tierRaw && specCode) {
    const lower = specCode.toLowerCase();
    const matched = Object.entries(map).find(([k]) => k.toLowerCase() === lower);
    if (matched) tierRaw = matched[1];
  }
  const tier = toRecord(tierRaw);
  return {
    five_hour: num(tier.five_hour ?? tier.fiveHour, NaN),
    fiveHour: num(tier.fiveHour ?? tier.five_hour, NaN),
    weekly: num(tier.weekly, NaN),
    monthly: num(tier.monthly, NaN),
  };
}

function sessionExpiredResult() {
  return { message: SESSION_EXPIRED_MESSAGE, quotas: {} };
}

function rememberNegative(store, cacheK, connectionId) {
  store.negative.set(cacheK, { connectionId, fetchedAt: Date.now() });
  pruneMap(store.negative, NEGATIVE_TTL_MS);
}

function abortConnectionRequests(store, connectionId) {
  const set = store.controllers.get(connectionId);
  if (!set) return;
  for (const ctrl of set) {
    try {
      ctrl.abort();
    } catch {}
  }
  store.controllers.delete(connectionId);
}

function clearConnectionCaches(store, connectionId, { retainNegative = false, bumpEpoch = false } = {}) {
  if (bumpEpoch) {
    store.epoch.set(connectionId, (store.epoch.get(connectionId) || 0) + 1);
    capSimpleMap(store.epoch);
    abortConnectionRequests(store, connectionId);
  }
  const maps = retainNegative
    ? [store.usage, store.tier, store.secToken, store.inflight, store.lastGood]
    : [store.usage, store.tier, store.secToken, store.inflight, store.negative, store.lastGood];
  for (const map of maps) {
    for (const [key, entry] of [...map.entries()]) {
      if (entry?.connectionId === connectionId) map.delete(key);
    }
  }
}

export function invalidateAlibabaTokenPlanCache(connectionId) {
  const id = String(connectionId || "").trim();
  if (!id) return;
  clearConnectionCaches(getCacheStore(), id, { bumpEpoch: true });
}

function getFreshLastGood(store, cacheK) {
  const last = store.lastGood.get(cacheK);
  if (!last?.result || !last.fetchedAt) return null;
  if (Date.now() - last.fetchedAt > LAST_GOOD_TTL_MS) {
    store.lastGood.delete(cacheK);
    return null;
  }
  return last.result;
}

async function postUsage(
  siteRef,
  consoleSiteVal,
  cookieVal,
  secTokenVal,
  proxyOpts,
  deadlineSignal,
  deadlineAt,
) {
  return gatewayPost(
    "usage",
    siteRef,
    consoleSiteVal,
    cookieVal,
    secTokenVal,
    proxyOpts,
    true,
    deadlineSignal,
    deadlineAt,
  );
}

async function postUsageWithFallback(
  site,
  activeConsoleSite,
  cookie,
  secToken,
  quotaProxyOptions,
  deadlineSignal,
  deadlineAt,
) {
  const res = await postUsage(
    site,
    activeConsoleSite,
    cookie,
    secToken,
    quotaProxyOptions,
    deadlineSignal,
    deadlineAt,
  );
  if (
    res.kind === "session" &&
    res.notLogined === true &&
    site.key === "ALIYUN" &&
    activeConsoleSite === site.consoleSitePrimary
  ) {
    const fallbackRes = await postUsage(
      site,
      site.consoleSiteFallback,
      cookie,
      secToken,
      quotaProxyOptions,
      deadlineSignal,
      deadlineAt,
    );
    if (fallbackRes.kind === "network" || fallbackRes.kind === "error") {
      return { res, consoleSite: activeConsoleSite };
    }
    return {
      res: fallbackRes,
      consoleSite: fallbackRes.kind !== "session" ? site.consoleSiteFallback : activeConsoleSite,
    };
  }
  return { res, consoleSite: activeConsoleSite };
}

async function fetchUsageWithTier(ctx, site, cookie, cacheK, store, quotaProxyOptions, force) {
  const connectionId = String(ctx.connectionId || ctx.id || "unknown").trim();
  const emptyDelay = Math.max(0, Math.min(2000, num(ctx.emptyUsageRetryDelayMs, 500)));

  if (!force) {
    const neg = store.negative.get(cacheK);
    if (neg && Date.now() - neg.fetchedAt < NEGATIVE_TTL_MS) return sessionExpiredResult();
    const hit = store.usage.get(cacheK);
    if (hit && Date.now() - hit.fetchedAt < USAGE_TTL_MS) return hit.result;
  }

  const startEpoch = store.epoch.get(connectionId) || 0;
  const existingInflight = store.inflight.get(cacheK);
  if (existingInflight && (!force || (existingInflight.force && existingInflight.epoch === startEpoch))) {
    return existingInflight.promise;
  }

  if (!existingInflight && store.inflight.size >= MAP_CAP) {
    return { message: TEMP_UNAVAILABLE_NOTICE, quotas: {} };
  }

  const isCurrentEpoch = () => (store.epoch.get(connectionId) || 0) === startEpoch;
  const controller = new AbortController();
  const deadlineAt = Date.now() + OVERALL_DEADLINE_MS;
  let connSet = store.controllers.get(connectionId);
  if (!connSet) {
    connSet = new Set();
    store.controllers.set(connectionId, connSet);
    capSimpleMap(store.controllers);
  }
  connSet.add(controller);

  const work = (async () => {
    const rejectedTokens = new Set();
    let tokenRetried = false;

    const refreshTokenAfterReject = async (badToken) => {
      tokenRetried = true;
      if (badToken) rejectedTokens.add(badToken);
      if (isCurrentEpoch()) store.secToken.delete(cacheK);
      return resolveSecToken(
        site,
        cookie,
        ctx.providerSpecificData || {},
        cacheK,
        connectionId,
        store,
        quotaProxyOptions,
        {
          ignoreOverride: true,
          rejectedTokens,
          isCurrentEpoch,
          deadlineSignal: controller.signal,
          deadlineAt,
        },
      );
    };

    const handleSessionFailure = () => {
      if (isCurrentEpoch()) {
        rememberNegative(store, cacheK, connectionId);
        clearConnectionCaches(store, connectionId, { retainNegative: true });
      }
      return sessionExpiredResult();
    };

    let sec = await resolveSecToken(
      site,
      cookie,
      ctx.providerSpecificData || {},
      cacheK,
      connectionId,
      store,
      quotaProxyOptions,
      {
        rejectedTokens,
        isCurrentEpoch,
        deadlineSignal: controller.signal,
        deadlineAt,
      },
    );
    if (sec?.sessionExpired) return handleSessionFailure();
    let secToken = sec.token;

    let activeConsoleSite = site.consoleSitePrimary;
    let attempt = await postUsageWithFallback(
      site,
      activeConsoleSite,
      cookie,
      secToken,
      quotaProxyOptions,
      controller.signal,
      deadlineAt,
    );
    let usageRes = attempt.res;
    activeConsoleSite = attempt.consoleSite;

    if (usageRes.kind === "token" && !tokenRetried) {
      sec = await refreshTokenAfterReject(secToken);
      if (sec?.sessionExpired) return handleSessionFailure();
      secToken = sec.token;
      attempt = await postUsageWithFallback(
        site,
        activeConsoleSite,
        cookie,
        secToken,
        quotaProxyOptions,
        controller.signal,
        deadlineAt,
      );
      usageRes = attempt.res;
      activeConsoleSite = attempt.consoleSite;
    }

    if (usageRes.kind === "session") return handleSessionFailure();

    if (usageRes.kind === "network" || !usageRes.ok) {
      const last = getFreshLastGood(store, cacheK);
      if (last) return { ...last, notice: TEMP_UNAVAILABLE_NOTICE };
      return { message: NETWORK_ERROR_MESSAGE, quotas: {} };
    }

    let usagePayload = usageRes.payload;
    let initialRows = buildQuotaRows(usagePayload, null);
    let usageConfirmedEmpty = false;

    if (Object.keys(initialRows.quotas).length === 0) {
      await new Promise((r) => setTimeout(r, emptyDelay));
      let retry = await postUsage(
        site,
        activeConsoleSite,
        cookie,
        secToken,
        quotaProxyOptions,
        controller.signal,
        deadlineAt,
      );
      if (retry.kind === "token" && !tokenRetried) {
        sec = await refreshTokenAfterReject(secToken);
        if (sec?.sessionExpired) return handleSessionFailure();
        secToken = sec.token;
        retry = await postUsage(
          site,
          activeConsoleSite,
          cookie,
          secToken,
          quotaProxyOptions,
          controller.signal,
          deadlineAt,
        );
      }
      if (retry.kind === "session") return handleSessionFailure();
      if (retry.ok) {
        const retryRows = buildQuotaRows(retry.payload, null);
        if (Object.keys(retryRows.quotas).length > 0) {
          usagePayload = retry.payload;
          initialRows = retryRows;
        } else {
          usageConfirmedEmpty = true;
        }
      }
    }

    const callMetadata = async (endpoint, includeCommodity) => {
      let res = await gatewayPost(
        endpoint,
        site,
        activeConsoleSite,
        cookie,
        secToken,
        quotaProxyOptions,
        includeCommodity,
        controller.signal,
        deadlineAt,
      );
      if (res.kind === "token" && !tokenRetried) {
        sec = await refreshTokenAfterReject(secToken);
        if (sec?.sessionExpired) return { kind: "session" };
        secToken = sec.token;
        res = await gatewayPost(
          endpoint,
          site,
          activeConsoleSite,
          cookie,
          secToken,
          quotaProxyOptions,
          includeCommodity,
          controller.signal,
          deadlineAt,
        );
      }
      return res;
    };

    if (Object.keys(initialRows.quotas).length === 0) {
      if (usageConfirmedEmpty) {
        const tierCached = store.tier.get(cacheK);
        const cachedSpec =
          tierCached && Date.now() - tierCached.fetchedAt < TIER_TTL_MS ? tierCached.specCode : undefined;
        if (cachedSpec === null) {
          return { message: H8_MESSAGE, quotas: {} };
        }
        if (cachedSpec === undefined) {
          const subRes = await callMetadata("subscription", true);
          if (subRes.kind === "session") return handleSessionFailure();
          if (subRes.ok && !resolveTier(subRes.payload)) {
            return { message: H8_MESSAGE, quotas: {} };
          }
        }
      }
      const last = getFreshLastGood(store, cacheK);
      if (last) return { ...last, notice: TEMP_UNAVAILABLE_NOTICE };
      return { message: TEMP_UNAVAILABLE_NOTICE, quotas: {} };
    }

    const tierCached = store.tier.get(cacheK);
    let tierInfo = tierCached && Date.now() - tierCached.fetchedAt < TIER_TTL_MS ? tierCached : null;

    if (!tierInfo) {
      const [configRes, subRes] = await Promise.all([
        callMetadata("quota-config", site.includeCommodityOnQuotaConfig === true),
        callMetadata("subscription", true),
      ]);
      if (configRes.kind === "session" || subRes.kind === "session") {
        return handleSessionFailure();
      }
      const specCode = resolveTier(subRes.ok ? subRes.payload : null);
      const tierLimits = resolveTierLimits(configRes.ok ? configRes.payload : null, specCode);
      tierInfo = { connectionId, specCode, tierLimits, subOk: subRes.ok, fetchedAt: Date.now() };
      if (subRes.ok && configRes.ok && isCurrentEpoch()) {
        store.tier.set(cacheK, tierInfo);
        pruneMap(store.tier, TIER_TTL_MS);
      }
    }

    const { quotas } = buildQuotaRows(usagePayload, tierInfo.tierLimits);
    const result = {
      plan: planLabel(site, tierInfo.specCode),
      status: "ok",
      source: "console-cookie",
      fetchedAt: new Date().toISOString(),
      quotas,
    };

    if (isCurrentEpoch()) {
      store.negative.delete(cacheK);
      store.usage.set(cacheK, { connectionId, result, fetchedAt: Date.now() });
      store.lastGood.set(cacheK, { connectionId, result, fetchedAt: Date.now() });
      pruneMap(store.usage, USAGE_TTL_MS);
      pruneMap(store.lastGood, LAST_GOOD_TTL_MS);
    }
    return result;
  })();

  store.inflight.set(cacheK, {
    connectionId,
    promise: work,
    force,
    epoch: startEpoch,
    fetchedAt: Date.now(),
  });
  try {
    return await work;
  } finally {
    const activeSet = store.controllers.get(connectionId);
    if (activeSet) {
      activeSet.delete(controller);
      if (activeSet.size === 0) store.controllers.delete(connectionId);
    }
    if (store.inflight.get(cacheK)?.promise === work) {
      store.inflight.delete(cacheK);
    }
  }
}

export async function getAlibabaTokenPlanUsage(ctx = {}) {
  const provider = String(ctx.provider || "").trim();
  if (!ALIBABA_QUOTA_PROVIDERS.has(provider)) {
    return { message: `Coletor de cota Alibaba não disponível para ${provider}.`, quotas: {} };
  }

  const psd = ctx.providerSpecificData || {};
  const cookieRes = readCookie(psd);
  if (cookieRes.kind === "absent") {
    const site = resolveConsoleSite("", provider);
    return { message: site.missingCookieMessage, quotas: {} };
  }
  if (cookieRes.kind !== "valid") {
    return { message: INVALID_COOKIE_MESSAGE, quotas: {} };
  }

  const quotaProxyOptions = quotaProxyOptionsOf(ctx.proxyOptions);
  if (quotaProxyOptions?.unresolvedRequiredProxy) {
    return { message: PROXY_CONFIG_ERROR_MESSAGE, quotas: {} };
  }

  const cookie = cookieRes.value;
  const site = resolveConsoleSite(cookie, provider);
  const connectionId = String(ctx.connectionId || ctx.id || "unknown").trim();
  const secOverride = readSiteSecTokenOverride(psd, site);
  const hash = fingerprintOf(cookie, site.key, quotaProxyOptions, secOverride);
  const cacheK = cacheKey(connectionId, hash);
  const store = getCacheStore();
  const force = ctx.force === true;

  return fetchUsageWithTier(ctx, site, cookie, cacheK, store, quotaProxyOptions, force);
}
