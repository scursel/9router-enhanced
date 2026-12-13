import { vibeProxyConfigError } from "open-sse/executors/mistral-vibe.js";
import { isVibeKey } from "open-sse/services/usage/mistral.js";
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider, AI_PROVIDERS } from "@/shared/constants/providers";
import { getDefaultModel } from "open-sse/config/providerModels.js";
import { inspectAndWrapCommandCodeResponse } from "open-sse/executors/commandcode.js";
import { openaiToCommandCodeRequest } from "open-sse/translator/request/openai-to-commandcode.js";
import { buildCommandCodeHeaders } from "open-sse/shared/commandCodeHeaders.js";
import { ROLE } from "open-sse/translator/schema/index.js";
import { probeDesearchApiKey } from "open-sse/services/desearch.js";
import { ANTIGRAVITY_IDE_USER_AGENT } from "open-sse/providers/shared.js";
import { GOOGLE_AI_PLAN_USER_AGENT } from "open-sse/providers/registry/google-ai-plan.js";
import { probeBedrockCredentials } from "open-sse/executors/bedrock.js";
import { resolveOllamaLocalHost, PROVIDERS } from "open-sse/config/providers.js";
import { PROVIDER_MEDIA } from "open-sse/providers/index.js";
import { createKimiApiKeyProbe, isKimiApiKeyAccepted } from "open-sse/services/kimi.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { buildKiroIdentityHeaders } from "open-sse/shared/kiroIdentity.js";
import { CODEX_CLI_VERSION } from "open-sse/config/appConstants.js";
import { GROK_CLI_PAGER_USER_AGENT, GROK_CLI_VERSION } from "open-sse/config/grokCli.js";
import {
  NOUS_CHAT_COMPLETIONS_URL,
  NOUS_VALIDATION_MODEL,
  createNousApiKeyProbe,
  getNousApiKeyValidationError,
  isNousApiKeyAccepted,
} from "open-sse/services/nous.js";
import {
  refreshProviderCredentials,
  shouldRefreshCredentials,
} from "open-sse/services/oauthCredentialManager.js";
import {
  GEMINI_CONFIG,
  ANTIGRAVITY_CONFIG,
  KIRO_CONFIG,
  CLAUDE_CONFIG,
  CLINE_CONFIG,
  KILOCODE_CONFIG,
  KIMCHI_CONFIG,
  OPENCODE_CONSOLE_CONFIG,
} from "@/lib/oauth/constants/oauth";
import { buildClineHeaders } from "@/shared/utils/clineAuth";
import { hasWebIdentityProbe, fetchWebIdentity } from "open-sse/services/webIdentity.js";
import { assertPublicUrl } from "@/shared/utils/ssrfGuard";

// OAuth provider test endpoints
const OAUTH_TEST_CONFIG = {
  claude: { checkExpiry: true, refreshable: true },
  codex: {
    url: "https://chatgpt.com/backend-api/codex/responses",
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "Content-Type": "application/json", "originator": "codex_cli_rs", "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION}` },
    // Minimal invalid body — triggers fast 400 without consuming quota
    body: JSON.stringify({ model: "gpt-5.3-codex", input: [], stream: false, store: false }),
    // 400 (bad request) means auth succeeded; only 401/403 means token is bad
    acceptStatuses: [400],
    refreshable: true,
  },
  "gemini-cli": {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  antigravity: {
    url: "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: true,
  },
  "google-ai-plan": {
    // Plan quota lookup: proves the per-user quota grant without spending the allowance
    url: "https://generativelanguage.googleapis.com/v1alpha/models/gemini-4-hydrogen:getUsagePerUserQuota",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": GOOGLE_AI_PLAN_USER_AGENT },
    // A model outside the account's plan answers 400 "not supported for
    // per-user quota" — it still proves the token authenticated, so don't mark
    // the whole connection failed when Hydrogen isn't offered.
    acceptStatuses: [400],
    acceptBodyPattern: /not supported for per-user quota|aren't supported for this request|isn't supported for this request/i,
    refreshable: true,
  },
  github: {
    url: "https://api.github.com/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "User-Agent": "9Router", "Accept": "application/vnd.github+json" },
  },
  iflow: {
    // iFlow getUserInfo requires accessToken as query param, not header
    buildUrl: (token) => `https://iflow.cn/api/oauth/getUserInfo?accessToken=${encodeURIComponent(token)}`,
    method: "GET",
    noAuth: true,
  },
  kiro: { checkExpiry: true, refreshable: true },
  qoder: {
    // Test by hitting Qoder's userinfo endpoint with the device token.
    // refreshable: false because the device-flow refresh endpoint returns
    // 403 for our flow (users re-login when expired). No checkExpiry —
    // we want the actual URL probe to run so revoked tokens surface.
    url: "https://openapi.qoder.sh/api/v1/userinfo",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: false,
  },
  "qoder-cn": {
    // Same shape as intl qoder, CN host.
    url: "https://openapi.qoder.com.cn/api/v1/userinfo",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    refreshable: false,
  },
  kimi: { checkExpiry: true, refreshable: true },
  "kimi-coding": { checkExpiry: true, refreshable: true },
  cursor: { tokenExists: true },
  kilocode: {
    url: `${KILOCODE_CONFIG.apiBaseUrl}/api/profile`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  cline: { refreshable: true },
  gitlab: {
    // Test by hitting the GitLab user API — requires api or read_user scope
    url: "https://gitlab.com/api/v4/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
  },
  "codebuddy-cn": { tokenExists: true },
  // codebuddy-intl uses the same JWT token structure as codebuddy-cn
  // (access + refresh token pair, ~1-year expiry) — same test strategy (#4232).
  "codebuddy-intl": { tokenExists: true },
  kimchi: {
    url: KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      "User-Agent": "kimchi/0.1.40",
    },
    refreshable: false,
  },
  // Grok CLI / Grok Build — probe /v1/user (no inference quota). Headers mirror official CLI.
  "grok-cli": {
    url: PROVIDERS["grok-cli"]?.userUrl || "https://cli-chat-proxy.grok.com/v1/user",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: {
      Accept: "application/json",
      ...(PROVIDERS["grok-cli"]?.headers || {
        "User-Agent": GROK_CLI_PAGER_USER_AGENT,
        "x-xai-token-auth": "xai-grok-cli",
        "x-grok-client-identifier": "grok-pager",
        "x-grok-client-version": GROK_CLI_VERSION,
      }),
    },
    refreshable: true,
    // Subscription spending-limit is not an auth failure — token is fine, credits aren't.
    // Accept 402 so the connection stays "active" with a warning (same idea as Codex 400).
    acceptStatuses: [402],
    softFailMessage: {
      402: "Connected, but Grok Build credits are exhausted (spending limit). Add credits or upgrade SuperGrok.",
    },
  },
  // Muse Code subscription — probe /v1/models with the minted LLM|… key
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "x-api-version": "1.0.0" },
    refreshable: false,
  },
  nous: {
    url: NOUS_CHAT_COMPLETIONS_URL,
    method: "POST",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: NOUS_VALIDATION_MODEL,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 1,
      stream: false,
    }),
    refreshable: true,
    useApiKey: true,
  },
  // OpenCode Go / Zen — Console member endpoint proves the device-grant token is live
  // without spending inference quota.
  "opencode-go": {
    url: `${OPENCODE_CONSOLE_CONFIG.server}/api/user`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": OPENCODE_CONSOLE_CONFIG.userAgent },
    refreshable: true,
  },
  "opencode-zen": {
    url: `${OPENCODE_CONSOLE_CONFIG.server}/api/user`,
    method: "GET",
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    extraHeaders: { Accept: "application/json", "User-Agent": OPENCODE_CONSOLE_CONFIG.userAgent },
    refreshable: true,
  },
};

/**
 * Classify an OAuth probe response as success / soft-success / hard-fail.
 * Soft success (e.g. 402 spending-limit on Grok CLI) means auth works but the
 * account cannot spend — keep connection active and surface a warning.
 * Exported for unit tests.
 */
export function classifyOAuthProbeResult(res, config, bodyText = "") {
  if (!res) return { valid: false, error: "No response", soft: false };
  const status = res.status;
  // acceptBodyPattern keeps a configured acceptStatus honest: the status only
  // counts as auth-proof when the body says why (e.g. a model the plan lacks).
  const bodyAccepted = !config?.acceptBodyPattern || config.acceptBodyPattern.test(bodyText || "");
  const accepted = res.ok || (config?.acceptStatuses && config.acceptStatuses.includes(status) && bodyAccepted);
  if (!accepted) {
    if (status === 401) return { valid: false, error: "Token invalid or revoked", soft: false };
    if (status === 403) return { valid: false, error: "Access denied", soft: false };
    return { valid: false, error: `API returned ${status}`, soft: false };
  }

  // Soft success only when the provider configured an explicit message for this
  // status (e.g. Grok CLI 402 spending-limit). Codex-style acceptStatuses:[400]
  // stays silent success — 400 there only proves auth, not a user-facing warning.
  if (!res.ok && config?.acceptStatuses?.includes(status)) {
    const softMap = config.softFailMessage || {};
    if (softMap[status]) {
      return { valid: true, error: softMap[status], soft: true };
    }
    return { valid: true, error: null, soft: false };
  }

  return { valid: true, error: null, soft: false };
}

async function probeClineAccessToken(accessToken) {
  const res = await fetch("https://api.cline.bot/api/v1/users/me", {
    method: "GET",
    headers: buildClineHeaders(accessToken, {
      Accept: "application/json",
    }),
  });

  return res;
}

const CLOUD_CODE_ASSIST_TEST_URL = "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const CLOUD_CODE_ASSIST_TEST_BODY = JSON.stringify({
  metadata: {
    ideType: "IDE_UNSPECIFIED",
    platform: "PLATFORM_UNSPECIFIED",
    pluginType: "GEMINI",
  },
});

function parseProviderErrorMessage(bodyText, fallback) {
  if (!bodyText) return fallback;
  try {
    const parsed = JSON.parse(bodyText);
    // `detail` covers FastAPI-style errors (`{detail: "..."}` and
    // `{detail: {message: "..."}}`), which several media/search APIs return.
    const message = parsed?.error?.message
      || parsed?.message
      || parsed?.error
      || parsed?.detail?.message
      || parsed?.detail?.error
      || parsed?.detail;
    if (typeof message === "string" && message.trim()) return message.trim();
    if (message) return JSON.stringify(message);
  } catch {
    // fall through
  }
  return bodyText.trim() || fallback;
}

async function probeCloudCodeAssistAccess(connection, accessToken, effectiveProxy = null) {
  const userAgent = connection.provider === "antigravity"
    ? (ANTIGRAVITY_CONFIG.loadCodeAssistUserAgent || ANTIGRAVITY_IDE_USER_AGENT)
    : "google-api-nodejs-client/9.15.1 gemini-cli/0.34.0";

  const res = await fetchWithConnectionProxy(CLOUD_CODE_ASSIST_TEST_URL, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": userAgent,
    },
    body: CLOUD_CODE_ASSIST_TEST_BODY,
  }, effectiveProxy);

  if (res.ok) return { valid: true, error: null };

  const bodyText = await res.text().catch(() => "");
  return {
    valid: false,
    error: parseProviderErrorMessage(bodyText, `API returned ${res.status}`),
    status: res.status,
  };
}

async function refreshOAuthToken(connection) {
  const provider = connection.provider;
  const refreshToken = connection.refreshToken;
  if (!refreshToken) return null;

  try {
    if (provider === "gemini-cli" || provider === "antigravity") {
      const config = provider === "gemini-cli" ? GEMINI_CONFIG : ANTIGRAVITY_CONFIG;
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (
      provider === "codex" ||
      provider === "google-ai-plan" ||
      provider === "grok-cli" ||
      provider === "xai" ||
      provider === "nous" ||
      provider === "opencode-go" ||
      provider === "opencode-zen"
    ) {
      return await refreshProviderCredentials(provider, connection, console);
    }

    if (provider === "claude") {
      // proxyAwareFetch, not bare fetch: the curved dispatcher is required to
      // survive the DPI that RSTs Node's default ClientHello.
      const response = await proxyAwareFetch(CLAUDE_CONFIG.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: CLAUDE_CONFIG.clientId,
        }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.access_token, expiresIn: data.expires_in, refreshToken: data.refresh_token || refreshToken };
    }

    if (provider === "kiro") {
      const psd = connection.providerSpecificData || {};
      const clientId = psd.clientId || connection.clientId;
      const clientSecret = psd.clientSecret || connection.clientSecret;
      const region = psd.region || connection.region;
      if (clientId && clientSecret) {
        const endpoint = `https://oidc.${region || "us-east-1"}.amazonaws.com/token`;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId, clientSecret, refreshToken, grantType: "refresh_token" }),
        });
        if (!response.ok) return null;
        const data = await response.json();
        return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
      }
      const response = await fetch(KIRO_CONFIG.socialRefreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buildKiroIdentityHeaders({ refreshToken }) },
        body: JSON.stringify({ refreshToken }),
      });
      if (!response.ok) return null;
      const data = await response.json();
      return { accessToken: data.accessToken, expiresIn: data.expiresIn || 3600, refreshToken: data.refreshToken || refreshToken };
    }

    if (provider === "cline") {
      const response = await fetch(CLINE_CONFIG.refreshUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          refreshToken,
          grantType: "refresh_token",
          clientType: "extension",
        }),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      const data = payload?.data || payload;
      const expiresIn = data?.expiresAt
        ? Math.max(1, Math.floor((new Date(data.expiresAt).getTime() - Date.now()) / 1000))
        : 3600;
      return {
        accessToken: data?.accessToken,
        expiresIn,
        refreshToken: data?.refreshToken || refreshToken,
      };
    }

    return null;
  } catch (err) {
    console.log(`Error refreshing ${provider} token:`, err.message);
    return null;
  }
}

function isTokenExpired(connection) {
  return shouldRefreshCredentials(connection.provider, connection);
}

async function testOAuthConnection(connection, effectiveProxy = null) {
  const config = OAUTH_TEST_CONFIG[connection.provider];
  if (!connection.accessToken) return { valid: false, error: "No access token", refreshed: false };

  // OAuth provider with no hand-written probe (clinepass, xai, xiaomi-mimo,
  // codebuddy-intl, zed): use the registry metadata instead of refusing to test.
  // An OAuth access token is sent exactly like an API key.
  if (!config) {
    const result = await probeGenericProvider(
      { ...connection, apiKey: connection.apiKey || connection.accessToken },
      effectiveProxy,
    );
    return { ...result, refreshed: false };
  }

  // Cursor uses protobuf API - can only verify token exists, not test endpoint
  if (config.tokenExists) {
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  let accessToken = config.useApiKey ? (connection.apiKey || connection.accessToken) : connection.accessToken;
  let refreshed = false;
  let newTokens = null;

  const tokenExpired = isTokenExpired(connection);
  if (config.refreshable && tokenExpired && connection.refreshToken) {
    const tokens = await refreshOAuthToken(connection);
    if (tokens) {
      accessToken = config.useApiKey ? (tokens.apiKey || tokens.accessToken) : tokens.accessToken;
      refreshed = true;
      newTokens = tokens;
    } else {
      return { valid: false, error: "Token expired and refresh failed", refreshed: false };
    }
  }

  if (config.checkExpiry) {
    if (refreshed) return { valid: true, error: null, refreshed, newTokens };
    if (tokenExpired) return { valid: false, error: "Token expired", refreshed: false };
    return { valid: true, error: null, refreshed: false, newTokens: null };
  }

  if (connection.provider === "gemini-cli" || connection.provider === "antigravity") {
    const initial = await probeCloudCodeAssistAccess(connection, accessToken, effectiveProxy);
    if (initial.valid) return { valid: true, error: null, refreshed, newTokens };

    if (initial.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection);
      if (tokens?.accessToken) {
        const retry = await probeCloudCodeAssistAccess(connection, tokens.accessToken, effectiveProxy);
        if (retry.valid) return { valid: true, error: null, refreshed: true, newTokens: tokens };
        return { valid: false, error: retry.error, refreshed: true, newTokens: tokens };
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: initial.error, refreshed };
  }

  if (connection.provider === "cline") {
    const tryProbe = async (token) => {
      const res = await probeClineAccessToken(token);
      if (res.ok) return { valid: true, error: null, refreshed, newTokens };
      if (res.status === 401) return { valid: false, error: "Token invalid or revoked", refreshed };
      if (res.status === 403) return { valid: false, error: "Access denied", refreshed };
      return { valid: false, error: `API returned ${res.status}`, refreshed };
    };

    const initial = await tryProbe(accessToken);
    if (initial.valid || initial.error !== "Token invalid or revoked" || !connection.refreshToken) {
      return initial;
    }

    const tokens = await refreshOAuthToken(connection);
    if (!tokens?.accessToken) {
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    refreshed = true;
    newTokens = tokens;
    accessToken = tokens.accessToken;
    return await tryProbe(accessToken);
  }

  try {
    const testUrl = config.buildUrl ? config.buildUrl(accessToken) : config.url;
    const headers = config.noAuth
      ? { ...config.extraHeaders }
      : { [config.authHeader]: `${config.authPrefix}${accessToken}`, ...config.extraHeaders };
    const fetchOpts = { method: config.method, headers };
    if (config.body) fetchOpts.body = config.body;
    const res = await fetchWithConnectionProxy(testUrl, fetchOpts, effectiveProxy);
    const bodyText = !res.ok ? await res.text().catch(() => "") : "";

    const classified = classifyOAuthProbeResult(res, config, bodyText);
    if (classified.valid) {
      return {
        valid: true,
        // soft success surfaces warning text without marking connection error
        error: classified.soft ? classified.error : null,
        warning: classified.soft ? classified.error : null,
        refreshed,
        newTokens,
      };
    }

    if (res.status === 401 && config.refreshable && !refreshed && connection.refreshToken) {
      const tokens = await refreshOAuthToken(connection);
      if (tokens) {
        const retryToken = config.useApiKey ? (tokens.apiKey || tokens.accessToken) : tokens.accessToken;
        const retryUrl = config.buildUrl ? config.buildUrl(retryToken) : testUrl;
        const retryHeaders = config.noAuth
          ? { ...config.extraHeaders }
          : { [config.authHeader]: `${config.authPrefix}${retryToken}`, ...config.extraHeaders };
        const retryOpts = { method: config.method, headers: retryHeaders };
        if (config.body) retryOpts.body = config.body;
        const retryRes = await fetchWithConnectionProxy(retryUrl, retryOpts, effectiveProxy);
        const retryBody = !retryRes.ok ? await retryRes.text().catch(() => "") : "";
        const retryClassified = classifyOAuthProbeResult(retryRes, config, retryBody);
        if (retryClassified.valid) {
          return {
            valid: true,
            error: retryClassified.soft ? retryClassified.error : null,
            warning: retryClassified.soft ? retryClassified.error : null,
            refreshed: true,
            newTokens: tokens,
          };
        }
      }
      return { valid: false, error: "Token invalid or revoked", refreshed: false };
    }

    return { valid: false, error: classified.error, refreshed };
  } catch (err) {
    return { valid: false, error: err.message, refreshed };
  }
}

async function fetchWithConnectionProxy(url, options = {}, effectiveProxy = null) {
  // Add a 15-second timeout to prevent connection testing from hanging indefinitely
  // and exhausting the browser/Node.js connection pools.
  if (!options.signal) {
    options.signal = AbortSignal.timeout(15000);
  }

  // Vercel relay: forward via relay URL
  if (effectiveProxy?.vercelRelayUrl) {
    const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
    return proxyAwareFetch(url, options, {
      vercelRelayUrl: effectiveProxy.vercelRelayUrl,
    });
  }

  if (!effectiveProxy?.connectionProxyEnabled || !effectiveProxy?.connectionProxyUrl) {
    return fetch(url, options);
  }

  const { proxyAwareFetch } = await import("open-sse/utils/proxyFetch.js");
  return proxyAwareFetch(url, options, {
    connectionProxyEnabled: true,
    connectionProxyUrl: effectiveProxy.connectionProxyUrl,
    connectionNoProxy: effectiveProxy.connectionNoProxy || "",
  });
}

// ---------------------------------------------------------------------------
// Generic probe fallback
//
// The per-provider switch in testApiKeyConnection covers only part of the
// registry, and OAUTH_TEST_CONFIG only part of the OAuth providers. Anything
// else used to answer "Provider test not supported" — which is not a diagnosis:
// the credentials were never actually tried. Every registry entry carries
// enough metadata (transport.validateUrl, transport.baseUrl, the per-kind media
// configs) to make a real call, so providers without a hand-written probe run
// the ordered fallback below and the first decisive answer wins.
// ---------------------------------------------------------------------------

// Media/search configs, in probe order, each with the smallest body that
// satisfies its field validation. One kind is enough: every kind on a provider
// shares the same credential, so a second probe would only repeat the answer.
//
// The two-step matters. An empty body is tried first because auth-first APIs
// reject it for free; but FastAPI-style APIs validate the body *before* the
// credential and answer 422 for an empty body — with a wrong key too. Taking
// that 422 as proof of a valid credential marked dead connections "active"
// (verified against Tavily: a bogus key returns 422, not 401). So a body
// rejection triggers one retry with the shaped body below, and only the retry's
// answer decides. The retry does reach the real endpoint, which is why it stays
// minimal — and why `transport.usage` (free, auth-first) is probed before it.
const MEDIA_CONFIG_BODIES = {
  embeddingConfig: { input: "ping" },
  ttsConfig: { text: "ping" },
  sttConfig: null, // multipart upload in reality — no JSON body can satisfy it
  imageConfig: { prompt: "ping" },
  imageToTextConfig: { prompt: "ping" },
  videoConfig: { prompt: "ping" },
  musicConfig: { prompt: "ping" },
  searchConfig: { query: "ping" },
  fetchConfig: { url: "https://example.com" },
};

// Statuses that mean "the request never got past validation", so the body is
// the problem and not the credential.
const BODY_REJECTED_STATUSES = new Set([400, 422]);

// "Credentials are fine, the account cannot spend" — 402 (payment required) and
// 432 (Tavily's plan-limit status). Same treatment the explicit Grok CLI 402 case
// already gets: keep the connection active and surface the reason as a warning
// instead of calling a working key broken.
const QUOTA_EXHAUSTED_STATUSES = new Set([402, 432]);

// Mirrors open-sse/handlers/sttCore.js buildAuthHeaders so a probe authenticates
// exactly like the real request would.
function buildMediaAuthHeaders(cfg, token) {
  if (!token) return {};
  switch (cfg?.authHeader) {
    case "token": return { "Authorization": `Token ${token}` };
    case "x-api-key": return { "x-api-key": token };
    case "key": return { "Authorization": `Key ${token}` };
    case "xi-api-key": return { "xi-api-key": token };
    case "x-subscription-token": return { "x-subscription-token": token };
    case "basic": return { "Authorization": `Basic ${token}` };
    case "none": return {};
    case "bearer":
    case "authorization":
    default: return { "Authorization": `Bearer ${token}` };
  }
}

// Registry transport headers may add benign context (version, client name) but
// must never carry credentials or override the probe's own framing. Matching is
// deliberately broad: a false drop only loses a cosmetic header.
const RESERVED_TRANSPORT_HEADER = /(auth|token|key|cookie|secret)/;
const FRAMING_TRANSPORT_HEADERS = new Set(["content-type", "content-length", "host"]);

function isReservedTransportHeader(name) {
  const lower = name.toLowerCase();
  return FRAMING_TRANSPORT_HEADERS.has(lower) || RESERVED_TRANSPORT_HEADER.test(lower);
}

// Providers built for a host on the local machine or LAN: their user-supplied
// baseUrl is legitimately private, so the public-URL guard must not apply.
const LOCAL_BASEURL_PROVIDERS = new Set([
  "selfhosted-embedding",
  "selfhosted-tts",
  "selfhosted-stt",
  "comfyui",
  "sdwebui",
]);

// True when a user-supplied baseUrl may receive the connection's bearer key.
// Only http(s) is probeable, for every provider. Custom embedding nodes are
// user-created for the user's own server (often on the LAN), so like the
// local-host providers they are exempt from the public-URL guard.
// assertPublicUrl only inspects the literal IP/hostname: it does no DNS
// resolution and follows no redirects, so a hostname that resolves to a private
// address (or redirects there) is not caught here. It still blocks the direct
// cases (cloud metadata, loopback, RFC1918 literals) at no async cost.
function isProbeableBaseUrl(provider, baseUrl) {
  const raw = String(baseUrl);
  let protocol;
  try {
    protocol = new URL(raw).protocol;
  } catch {
    return false;
  }
  if (protocol !== "http:" && protocol !== "https:") return false;
  if (LOCAL_BASEURL_PROVIDERS.has(provider) || isCustomEmbeddingProvider(provider)) return true;
  try {
    assertPublicUrl(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ordered probes for a provider with no hand-written case.
 *
 * `acceptedStatuses` marks a probe that proves the credential even on a
 * non-2xx answer: an endpoint that rejects the deliberately minimal body
 * (400/404/422) still had to authenticate the request first. Only 401/403 means
 * the key itself is bad — the same convention the explicit cases already use.
 *
 * Exported for unit tests.
 */
export function buildGenericProbes(connection) {
  // Both maps are built from open-sse/providers/registry, so every provider that
  // declares a transport or a media kind is probeable — including the ones the
  // explicit switch above never covered.
  const transport = PROVIDERS[connection.provider] || {};
  const media = PROVIDER_MEDIA[connection.provider] || {};
  const psd = connection.providerSpecificData || {};
  const token = connection.apiKey || connection.accessToken || "";
  const model = connection.defaultModel
    || getDefaultModel(connection.provider)
    || "gpt-4o-mini";
  const bearer = { "Authorization": `Bearer ${token}` };
  const jsonBearer = { "Content-Type": "application/json", ...bearer };
  const transportHeaders = Object.fromEntries(Object.entries(transport.headers || {})
    .filter(([name]) => !isReservedTransportHeader(name)));
  const transportBearer = { ...transportHeaders, ...bearer };
  const probes = [];

  // 1. User-supplied base URL — self-hosted and gateway connections.
  if (psd.baseUrl && isProbeableBaseUrl(connection.provider, psd.baseUrl)) {
    probes.push({ name: "baseUrl/models", method: "GET", url: `${String(psd.baseUrl).replace(/\/$/, "")}/models`, headers: bearer });
  }

  // 2. Registry-declared validation endpoint (a plain model list).
  if (transport.validateUrl) {
    probes.push({ name: "transport.validateUrl", method: "GET", url: transport.validateUrl, headers: transportBearer });
  }

  // 3. Registry-declared usage/quota endpoint. These exist to report quota, so
  //    they are auth-first and cost nothing — the cheapest decisive probe there
  //    is, and it runs before anything that can spend quota.
  const usageUrl = typeof transport.usage?.url === "string"
    ? transport.usage.url
    : Array.isArray(transport.usage?.urls) ? transport.usage.urls[0] : null;
  if (usageUrl) {
    probes.push({ name: "transport.usage", method: "GET", url: usageUrl, headers: transportBearer });
  }

  // 4. Registry-declared transport endpoint. The minimal body keeps the probe
  //    cheap — providers answer 400/422 without running any inference.
  if (transport.baseUrl) {
    probes.push({
      name: "transport.baseUrl",
      method: "POST",
      url: transport.baseUrl,
      headers: { ...transportHeaders, ...jsonBearer },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
      acceptedStatuses: (status) => status !== 401 && status !== 403,
    });
  }

  // 5. Media/search providers: first the empty body (free when auth runs first),
  //    then the kind-shaped body when the endpoint rejects the empty one.
  for (const [key, probeBody] of Object.entries(MEDIA_CONFIG_BODIES)) {
    const cfg = media[key];
    if (!cfg?.baseUrl) continue;
    probes.push({
      name: key,
      method: "POST",
      url: cfg.baseUrl,
      headers: { "Content-Type": "application/json", ...buildMediaAuthHeaders(cfg, token) },
      body: "{}",
      minimalBody: true,
      ...(probeBody ? { retryBody: JSON.stringify(probeBody) } : {}),
      acceptedStatuses: (status) => status !== 401 && status !== 403,
    });
    break;
  }

  return probes;
}

/**
 * Turn a thrown fetch into something actionable. Node's undici reports every
 * transport failure as a bare "fetch failed" and hides the real reason in
 * `cause`, which left a dead host (huggingface's retired api-inference) showing
 * the user nothing at all.
 */
function describeFetchFailure(err, url) {
  let host = String(url);
  try {
    host = new URL(url).host;
  } catch { /* keep the raw string */ }
  const cause = err?.cause;
  const reason = cause?.code || cause?.message || err?.message || "network error";
  return `Unreachable: ${host} (${reason})`;
}

/**
 * Run the generic probes in order. Returns the first decisive verdict; when
 * every probe is inconclusive, returns the last real error instead of a
 * "not supported" placeholder.
 */
async function probeGenericProvider(connection, effectiveProxy = null) {
  const probes = buildGenericProbes(connection);
  if (probes.length === 0) {
    return { valid: false, error: `No test endpoint known for provider '${connection.provider}'` };
  }

  const failures = [];

  const send = async (probe, body) => fetchWithConnectionProxy(probe.url, {
    method: probe.method,
    headers: probe.headers,
    ...(body ? { body } : {}),
  }, effectiveProxy);

  for (const probe of probes) {
    let res;
    try {
      res = await send(probe, probe.body);
    } catch (err) {
      failures.push({ probe: probe.name, error: describeFetchFailure(err, probe.url) });
      continue;
    }

    if (res.ok) return { valid: true, error: null };

    // The endpoint rejected the body, so it never judged the credential — with a
    // wrong key it answers exactly the same way. Retry once with the kind-shaped
    // body and let that answer decide.
    if (probe.retryBody && BODY_REJECTED_STATUSES.has(res.status)) {
      await res.text().catch(() => "");
      try {
        res = await send(probe, probe.retryBody);
      } catch (err) {
        failures.push({ probe: probe.name, error: describeFetchFailure(err, probe.url) });
        continue;
      }
      if (res.ok) return { valid: true, error: null };
    }

    // A rejected credential is decisive: no other probe can succeed with it.
    if (res.status === 401 || res.status === 403) {
      const bodyText = await res.text().catch(() => "");
      return {
        valid: false,
        error: parseProviderErrorMessage(bodyText, res.status === 401 ? "Invalid API key" : "Access denied"),
        status: res.status,
      };
    }

    // Out of quota, not out of credentials: the key authenticated the request.
    // `warning` carries the message itself — testSingleConnection stores
    // `result.warning || result.error` as lastError, so a boolean here would
    // persist `true` instead of the reason (the Grok CLI 402 path does the same).
    if (QUOTA_EXHAUSTED_STATUSES.has(res.status)) {
      const bodyText = await res.text().catch(() => "");
      const message = parseProviderErrorMessage(bodyText, `Quota exhausted (HTTP ${res.status})`);
      return { valid: true, error: message, warning: message, status: res.status };
    }

    // Without a shaped retry body a 400/422 stays inconclusive: it may have been
    // rejected before the credential was ever read. Probes that send a real,
    // well-formed body (the chat probe) keep the existing convention that a 400
    // there means the request was understood — and therefore authenticated.
    const inconclusive = probe.minimalBody && BODY_REJECTED_STATUSES.has(res.status);
    if (!inconclusive && probe.acceptedStatuses?.(res.status)) return { valid: true, error: null };

    const bodyText = await res.text().catch(() => "");
    failures.push({
      probe: probe.name,
      status: res.status,
      inconclusive,
      error: parseProviderErrorMessage(bodyText, `API returned ${res.status}`),
    });
  }

  const last = failures[failures.length - 1];
  return {
    valid: false,
    error: last?.inconclusive
      ? `Could not verify credentials — ${last.error}`
      : last?.error || "Provider test failed",
    status: last?.status ?? null,
    probesTried: probes.map((probe) => probe.name),
  };
}

// Read only the first complete NDJSON event; a start event already proves auth.
// Keep its metadata because the executor normalizes error codes to HTTP statuses.
async function inspectCommandCodeProbe(response, model, signal) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const abort = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split("\n");
      buffer = done ? "" : lines.pop();
      for (const line of lines) {
        const text = line.trim().replace(/^data:\s*/, "");
        if (!text) continue;
        let event;
        try { event = JSON.parse(text); } catch { continue; }
        if (!event || typeof event !== "object" || typeof event.type !== "string" || !event.type) {
          throw new Error("CommandCode returned an unrecognized health event");
        }
        const inspected = await inspectAndWrapCommandCodeResponse(
          new Response(`${JSON.stringify(event)}\n`), model
        );
        return { response: inspected, event };
      }
      if (done) throw new Error("CommandCode returned no health event");
    }
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function testApiKeyConnection(connection, effectiveProxy = null) {
  if (connection.provider === "desearch") {
    return probeDesearchApiKey(connection.apiKey, (url, options) =>
      fetchWithConnectionProxy(url, options, effectiveProxy)
    );
  }

  if (isOpenAICompatibleProvider(connection.provider)) {
    const modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      const res = await fetchWithConnectionProxy(`${modelsBase.replace(/\/$/, "")}/models`, {
        headers: { "Authorization": `Bearer ${connection.apiKey}` },
      }, effectiveProxy);
      return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  if (isAnthropicCompatibleProvider(connection.provider)) {
    let modelsBase = connection.providerSpecificData?.baseUrl;
    if (!modelsBase) return { valid: false, error: "Missing base URL" };
    try {
      modelsBase = modelsBase.replace(/\/$/, "");
      if (modelsBase.endsWith("/messages")) modelsBase = modelsBase.slice(0, -9);
      const messagesUrl = `${modelsBase}/v1/messages`;
      const model = connection.defaultModel || "claude-3-haiku-20240307";
      const res = await fetchWithConnectionProxy(messagesUrl, {
        method: "POST",
        headers: {
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          messages: [{ role: "user", content: "test" }],
        }),
      }, effectiveProxy);
      // 400/529 still confirms key accepted; only 401/403 = bad key
      const valid = res.status !== 401 && res.status !== 403;
      return { valid, error: valid ? null : "Invalid API key or base URL" };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  // AWS-signed providers (Bedrock): without this every Test ends in the switch's default,
  // "Provider test not supported", and marks a working connection as errored.
  if (AI_PROVIDERS[connection.provider]?.credentialForm === "aws") {
    try {
      return await probeBedrockCredentials(
        connection,
        (url, options) => fetchWithConnectionProxy(url, options, effectiveProxy),
      );
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }

  // Web-cookie providers: a session probe (identity/lightweight endpoint) is the
  // only meaningful test — the generic key probes have no way to read a cookie
  // header. An inconclusive probe keeps the connection active so a network
  // hiccup cannot mark a healthy session as broken.
  if (hasWebIdentityProbe(connection.provider)) {
    const identity = await fetchWebIdentity(connection.provider, connection.apiKey || "");
    if (identity.status === "valid") return { valid: true, error: null };
    if (identity.status === "invalid") return { valid: false, error: identity.error };
    return { valid: true, error: `Could not verify the session: ${identity.error}` };
  }

  try {
    switch (connection.provider) {
      case "cloudflare-ai": {
        const psd = connection.providerSpecificData || {};
        const accountId = psd.accountId;
        if (!accountId) return { valid: false, error: "Missing Account ID" };
        const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`;
        const res = await fetchWithConnectionProxy(url, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel("cloudflare-ai"), messages: [{ role: "user", content: "test" }], max_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403 && res.status !== 404;
        return { valid, error: valid ? null : "Invalid API token or Account ID" };
      }
      case "azure": {
        const psd = connection.providerSpecificData || {};
        const endpoint = (psd.azureEndpoint || "").replace(/\/$/, "");
        const deployment = psd.deployment || "gpt-4";
        const apiVersion = psd.apiVersion || "2024-10-01-preview";
        const url = `${endpoint}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`;
        const headers = { "api-key": connection.apiKey, "Content-Type": "application/json" };
        if (psd.organization) headers["OpenAI-Organization"] = psd.organization;
        const res = await fetchWithConnectionProxy(url, {
          method: "POST", headers,
          body: JSON.stringify({ messages: [{ role: "user", content: "test" }], max_completion_tokens: 1 }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key or Azure configuration" };
      }
      case "commandcode": {
        const cfg = PROVIDERS.commandcode;
        const model = getDefaultModel("commandcode");
        const signal = AbortSignal.timeout(15000);
        const payload = openaiToCommandCodeRequest(model, {
          messages: [{ role: ROLE.USER, content: "ping" }], max_tokens: 1,
        }, true);
        let res;
        try {
          res = await fetchWithConnectionProxy(cfg.baseUrl, {
            method: "POST",
            headers: buildCommandCodeHeaders({ apiKey: connection.apiKey, sessionId: payload.threadId }),
            body: JSON.stringify(payload),
            signal,
          }, effectiveProxy);
          let event;
          if (res.ok && !res.body) throw new Error("CommandCode returned no health event");
          if (res.ok) {
            ({ response: res, event } = await inspectCommandCodeProbe(res, model, signal));
          }
          if (res.ok) return { valid: true, error: null };
          const bodyText = await res.text();
          let error;
          try { error = JSON.parse(bodyText)?.error; } catch { /* plain-text error */ }
          const originalError = event?.error || error;
          let message = parseProviderErrorMessage(bodyText, `API returned ${res.status}`);
          if (res.status === 403 && originalError?.code === "upgrade_required") {
            if (originalError.minVersion) message += ` (minimum CLI version: ${originalError.minVersion})`;
            return { valid: true, warning: message, error: message };
          }
          if (QUOTA_EXHAUSTED_STATUSES.has(res.status)) {
            return { valid: true, warning: message, error: message };
          }
          return { valid: false, error: message };
        } finally {
          if (res?.body && !res.body.locked) await res.body.cancel().catch(() => {});
        }
      }
      case "openai": {
        const res = await fetchWithConnectionProxy("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "vercel-ai-gateway": {
        const res = await fetchWithConnectionProxy("https://ai-gateway.vercel.sh/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "anthropic": {
        const res = await fetchWithConnectionProxy("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-3-haiku-20240307", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "gemini": {
        const res = await fetchWithConnectionProxy(`https://generativelanguage.googleapis.com/v1/models?key=${connection.apiKey}`, {}, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "openrouter": {
        const res = await fetchWithConnectionProxy("https://openrouter.ai/api/v1/auth/key", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nous": {
        // /models is public on Nous; a minimal chat request is required to
        // distinguish an accepted Portal key from an arbitrary Bearer value.
        const probe = createNousApiKeyProbe(connection.apiKey);
        const res = await fetchWithConnectionProxy(probe.url, {
          ...probe.options,
          signal: AbortSignal.timeout(8000),
        }, effectiveProxy);
        const valid = isNousApiKeyAccepted(res.status);
        return {
          valid,
          error: valid ? null : getNousApiKeyValidationError(res.status),
        };
      }
      case "glm": {
        const res = await fetchWithConnectionProxy("https://api.z.ai/api/anthropic/v1/messages", {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "glm-4.7", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "glm-cn": {
        const res = await fetchWithConnectionProxy("https://open.bigmodel.cn/api/coding/paas/v4/chat/completions", {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "glm-4.7", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "minimax":
      case "minimax-cn": {
        const endpoints = { minimax: "https://api.minimax.io/anthropic/v1/messages", "minimax-cn": "https://api.minimaxi.com/anthropic/v1/messages" };
        const res = await fetchWithConnectionProxy(endpoints[connection.provider], {
          method: "POST",
          headers: { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "minimax-m2", max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "kimi": {
        const probe = createKimiApiKeyProbe(connection.apiKey);
        const res = await fetchWithConnectionProxy(probe.url, probe.options, effectiveProxy);
        const valid = isKimiApiKeyAccepted(res.status);
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "alicode":
      case "alicode-intl":
      case "alims-intl": {
        // Aliyun Coding Plan uses OpenAI-compatible API; alims-intl uses Model Studio compatible-mode
        const aliBaseUrl = connection.provider === "alicode-intl"
          ? "https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions"
          : connection.provider === "alims-intl"
          ? "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions"
          : "https://coding.dashscope.aliyuncs.com/v1/chat/completions";
        const res = await fetchWithConnectionProxy(aliBaseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel(connection.provider), max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "volcengine-ark":
      case "byteplus": {
        const res = await fetchWithConnectionProxy(PROVIDERS[connection.provider]?.baseUrl, {
          method: "POST",
          headers: { "Authorization": `Bearer ${connection.apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({ model: getDefaultModel(connection.provider), max_tokens: 1, messages: [{ role: "user", content: "test" }] }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "deepseek": {
        const res = await fetchWithConnectionProxy("https://api.deepseek.com/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "groq": {
        const res = await fetchWithConnectionProxy("https://api.groq.com/openai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "mistral-vibe": {
        const valid = await isVibeKey(connection.apiKey, (url, init) => fetchWithConnectionProxy(url, init, effectiveProxy));
        return { valid, error: valid ? null : "A Mistral Vibe plan key is required" };
      }
      case "mistral": {
        const res = await fetchWithConnectionProxy("https://api.mistral.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "xai": {
        const res = await fetchWithConnectionProxy("https://api.x.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nvidia": {
        const res = await fetchWithConnectionProxy("https://integrate.api.nvidia.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "perplexity": {
        const res = await fetchWithConnectionProxy("https://api.perplexity.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "together": {
        const res = await fetchWithConnectionProxy("https://api.together.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fireworks": {
        const res = await fetchWithConnectionProxy("https://api.fireworks.ai/inference/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cerebras": {
        const res = await fetchWithConnectionProxy("https://api.cerebras.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "cohere": {
        const res = await fetchWithConnectionProxy("https://api.cohere.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nebius": {
        const res = await fetchWithConnectionProxy("https://api.studio.nebius.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "siliconflow": {
        const res = await fetchWithConnectionProxy("https://api.siliconflow.com/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "hyperbolic": {
        const res = await fetchWithConnectionProxy("https://api.hyperbolic.xyz/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "tokenharbor":
      case "dahl":
      case "atria":
      case "agnes":
      case "bai":
      case "muse":
      case "runcrate":
      case "opendesign-go":
      case "deeprelay":
      case "qwencloud":
      case "synthetic": {
        const cfg = PROVIDERS[connection.provider];
        const res = await fetchWithConnectionProxy(cfg.validateUrl, { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama": {
        const res = await fetch("https://ollama.com/api/tags", { headers: { Authorization: `Bearer ${connection.apiKey}` } });
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "ollama-local": {
        const host = resolveOllamaLocalHost(connection);
        const res = await fetch(`${host}/api/tags`);
        return { valid: res.ok, error: res.ok ? null : `Ollama not reachable at ${host}` };
      }
      case "deepgram": {
        const res = await fetchWithConnectionProxy("https://api.deepgram.com/v1/projects", { headers: { Authorization: `Token ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "assemblyai": {
        const res = await fetchWithConnectionProxy("https://api.assemblyai.com/v1/account", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "nanobanana": {
        const res = await fetchWithConnectionProxy("https://api.nanobananaapi.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "fal-ai": {
        const res = await fetchWithConnectionProxy("https://api.fal.ai/v1/models?limit=1", { headers: { Authorization: `Key ${connection.apiKey}` } }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "chutes": {
        const res = await fetchWithConnectionProxy("https://llm.chutes.ai/v1/models", { headers: { Authorization: `Bearer ${connection.apiKey}` } }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "grok-web": {
        const token = connection.apiKey.startsWith("sso=") ? connection.apiKey.slice(4) : connection.apiKey;
        const randomHex = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
        const statsigId = Buffer.from("e:TypeError: Cannot read properties of null (reading 'children')").toString("base64");
        const res = await fetchWithConnectionProxy("https://grok.com/rest/app-chat/conversations/new", {
          method: "POST",
          headers: {
            Accept: "*/*", "Content-Type": "application/json",
            Cookie: `sso=${token}`, Origin: "https://grok.com", Referer: "https://grok.com/",
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            "x-statsig-id": statsigId, "x-xai-request-id": crypto.randomUUID(),
            traceparent: `00-${randomHex(16)}-${randomHex(8)}-00`,
          },
          body: JSON.stringify({ temporary: true, modelName: "grok-4", message: "ping", fileAttachments: [], imageAttachments: [], disableSearch: false, enableImageGeneration: false, sendFinalMetadata: true }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid SSO cookie" };
      }
      case "perplexity-web": {
        let sessionToken = connection.apiKey;
        if (sessionToken.startsWith("__Secure-next-auth.session-token=")) sessionToken = sessionToken.slice("__Secure-next-auth.session-token=".length);
        const res = await fetchWithConnectionProxy("https://www.perplexity.ai/api/auth/session", {
          method: "GET",
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
            Cookie: `__Secure-next-auth.session-token=${sessionToken}`,
          },
        }, effectiveProxy);
        if (!res.ok) return { valid: false, error: "Invalid session cookie" };
        const data = await res.json().catch(() => null);
        const valid = !!(data && data.user);
        return { valid, error: valid ? null : "Session expired — re-paste cookie" };
      }
      case "opencode": {
        const res = await fetchWithConnectionProxy("https://opencode.ai/zen/v1/models", {
          headers: { Authorization: "Bearer public", "User-Agent": "opencode/1.18.31" },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "OpenCode free tier unavailable" };
      }
      case "opencode-go": {
        const res = await fetchWithConnectionProxy("https://opencode.ai/inference/go/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${connection.apiKey}` },
          body: JSON.stringify({ model: getDefaultModel("opencode-go"), messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false }),
        }, effectiveProxy);
        const valid = res.status !== 401 && res.status !== 403;
        return { valid, error: valid ? null : "Invalid API key" };
      }
      case "xiaomi-mimo":
      case "xiaomi-tokenplan": {
        const baseUrls = { "xiaomi-mimo": "https://api.xiaomimimo.com/v1", "xiaomi-tokenplan": "https://token-plan-sgp.xiaomimimo.com/v1" };
        const res = await fetchWithConnectionProxy(`${baseUrls[connection.provider]}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "blackbox": {
        const baseUrl = PROVIDERS["blackbox"]?.baseUrl?.replace(/\/chat\/completions$/, "") || "https://api.blackbox.ai/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key" };
      }
      case "qoder":
      case "qoder-cn": {
        // PAT (pt-...) exchange → job token. A successful exchange proves the PAT.
        const exchangeUrl = provider === "qoder-cn"
          ? "https://openapi.qoder.com.cn/api/v1/jobToken/exchange"
          : "https://openapi.qoder.sh/api/v1/jobToken/exchange";
        const raw = connection.apiKey || "";
        const pat = raw.startsWith("pt-") ? raw : `pt-${raw}`;
        const exRes = await fetchWithConnectionProxy(
          exchangeUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "Cosy-Version": "1.0.1",
              "Cosy-ClientType": "5",
            },
            body: JSON.stringify({ personal_token: pat }),
          },
          effectiveProxy,
        );
        return { valid: exRes.ok, error: exRes.ok ? null : "Invalid Personal Access Token" };
      }
      case "llm7": {
        const customBaseUrl = connection.providerSpecificData?.baseUrl;
        if (customBaseUrl && !isProbeableBaseUrl(connection.provider, customBaseUrl)) {
          return { valid: false, error: "Invalid base URL" };
        }
        const baseUrl = customBaseUrl ? String(customBaseUrl).trim() : "https://api.llm7.io/v1";
        const res = await fetchWithConnectionProxy(`${baseUrl.replace(/\/+$/, "")}/models`, {
          headers: { Authorization: `Bearer ${connection.apiKey}` },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key or base URL" };
      }
      case "sensenova":
      case "sensenova-intl": {
        // China and international sites are separate providers; each registry entry owns its host.
        const validateUrl = PROVIDERS[connection.provider]?.validateUrl;
        if (!validateUrl) return { valid: false, error: "Provider test not supported" };
        const res = await fetchWithConnectionProxy(validateUrl, {
          method: "GET",
          headers: {
            Authorization: "Bearer " + connection.apiKey,
            Accept: "application/json",
          },
        }, effectiveProxy);
        const valid = res.ok;
        return {
          valid,
          error: valid ? null : res.status === 401 || res.status === 403
            ? "Invalid API key"
            : `SenseNova API error (${res.status})`,
        };
      }
      case "kimchi": {
        // Dual-auth: same validation endpoint as the OAuth flow — the token (API key
        // or OAuth access token) is sent as Authorization: Bearer.
        const url = KIMCHI_CONFIG.validationUrl || "https://api.cast.ai/v1/llm/openai/supported-providers";
        const res = await fetchWithConnectionProxy(url, {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${connection.apiKey}`,
            "User-Agent": "kimchi/0.1.40",
          },
        }, effectiveProxy);
        return { valid: res.ok, error: res.ok ? null : "Invalid API key", refreshed: false };
      }
      default:
        return await probeGenericProvider(connection, effectiveProxy);
    }
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

/**
 * Test a single connection by ID, update DB, and return result.
 */
export async function testSingleConnection(id) {
  const connection = await getProviderConnectionById(id);
  if (!connection) return { valid: false, error: "Connection not found", latencyMs: 0, testedAt: new Date().toISOString() };

  // Vibe cannot enforce a proxy. Reject the stored config before any network
  // call, and skip the proxy preflight even when the config is already clear.
  if (connection.provider === "mistral-vibe") {
    const proxyError = vibeProxyConfigError(connection.providerSpecificData);
    if (proxyError) {
      const testedAt = new Date().toISOString();
      await updateProviderConnection(id, { testStatus: "error", lastError: proxyError, lastErrorAt: testedAt });
      return { valid: false, error: proxyError, latencyMs: 0, testedAt };
    }
  }

  const effectiveProxy = connection.provider === "mistral-vibe"
    ? null
    : await resolveConnectionProxyConfig(connection.providerSpecificData || {});

  if (effectiveProxy?.connectionProxyEnabled && effectiveProxy.connectionProxyUrl && !effectiveProxy.vercelRelayUrl) {
    const proxyResult = await testProxyUrl({ proxyUrl: effectiveProxy.connectionProxyUrl });
    if (!proxyResult.ok) {
      const proxyError = proxyResult.error || `Proxy test failed with status ${proxyResult.status}`;
      await updateProviderConnection(id, {
        testStatus: "error",
        lastError: proxyError,
        lastErrorAt: new Date().toISOString(),
      });
      return { valid: false, error: proxyError, latencyMs: 0, testedAt: new Date().toISOString() };
    }
  }

  const start = Date.now();
  let result;

  if (connection.authType === "apikey" || connection.authType === "cookie") {
    result = await testApiKeyConnection(connection, effectiveProxy);
  } else {
    result = await testOAuthConnection(connection, effectiveProxy);
  }

  const latencyMs = Date.now() - start;

  // Soft success (e.g. Grok CLI 402 spending-limit): credentials are good, account is
  // out of credits. Keep testStatus active; surface the message as lastError so the
  // dashboard can show a warning without marking the connection broken.
  const softWarning = result.valid && (result.warning || result.error);
  const updateData = {
    testStatus: result.valid ? "active" : "error",
    lastError: result.valid ? (softWarning || null) : result.error,
    lastErrorAt: result.valid
      ? softWarning
        ? new Date().toISOString()
        : null
      : new Date().toISOString(),
  };

  if (result.refreshed && result.newTokens) {
    if (result.newTokens.accessToken) updateData.accessToken = result.newTokens.accessToken;
    if (result.newTokens.refreshToken) updateData.refreshToken = result.newTokens.refreshToken;
    if (result.newTokens.apiKey) updateData.apiKey = result.newTokens.apiKey;
    if (result.newTokens.idToken) updateData.idToken = result.newTokens.idToken;
    if (result.newTokens.lastRefreshAt) updateData.lastRefreshAt = result.newTokens.lastRefreshAt;
    if (result.newTokens.expiresIn) updateData.expiresIn = result.newTokens.expiresIn;
    if (result.newTokens.expiresIn) {
      updateData.expiresAt = new Date(Date.now() + result.newTokens.expiresIn * 1000).toISOString();
    } else if (result.newTokens.expiresAt) {
      updateData.expiresAt = result.newTokens.expiresAt;
    }
    if (result.newTokens.providerSpecificData) {
      updateData.providerSpecificData = {
        ...(connection.providerSpecificData || {}),
        ...result.newTokens.providerSpecificData,
      };
    }
  }

  await updateProviderConnection(id, updateData);

  return { valid: result.valid, error: result.error, refreshed: !!result.refreshed, latencyMs, testedAt: new Date().toISOString() };
}
