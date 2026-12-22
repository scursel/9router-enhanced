import { REGISTRY_MODEL_ENDPOINTS } from "@/shared/utils/selectableModels";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { FILTERS } from "@/app/api/providers/suggested-models/filters.js";
import { buildKimiHeaders } from "open-sse/config/appConstants.js";
import { isKimiPlatformApiKey, KIMI_PLATFORM_MODELS_URL } from "open-sse/services/kimi.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { checkAndRefreshToken, updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { PROVIDERS, resolveOllamaLocalHost, resolveXiaomiTokenplanBaseUrl } from "open-sse/config/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { ANTIGRAVITY_IDE_BASE_URL, ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels, routableQoderModels } from "open-sse/services/qoderModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { buildDiscoveryProxyPolicy, createDiscoveryFetchImpl, fetchDiscoveryPublic, modelsUrlFromBase, originOf } from "@/lib/network/discoveryTransport.js";
import { readListedCapabilities, readListedContextLength } from "@/shared/utils/importProviderModels.js";
import { classifyTier } from "@/shared/utils/modelTier.js";
import { isAnthropicCompatibleProvider, isOpenAICompatibleProvider } from "@/shared/constants/providers";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveClineModels, resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { NOUS_MODELS_URL, normalizeNousModels } from "open-sse/services/nous.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveMiniMaxModels } from "open-sse/services/minimaxModels.js";
import { resolveCodeBuddyModels } from "open-sse/services/codebuddyModels.js";
import { installCodeBuddyMetadataSource } from "open-sse/providers/codebuddyMetadataOverride.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import codexProvider from "open-sse/providers/registry/codex.js";

/**
 * Fill in what the provider omitted, in the field names the pickers already read.
 *
 * Live catalogs are inconsistent: commandcode reports isVL / isReasoning /
 * contextLength, cursor and zed report almost nothing. Consumers that seed a
 * model's capabilities (CLI-tool cards) otherwise fall back to a text-only,
 * non-reasoning default for every live model. The local registry already knows
 * most of it, so only fill gaps and never overwrite what the provider said.
 */
export const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];

  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;

    const caps = getCapabilitiesForModel(provider, id);
    const levels = getThinkingLevels(provider, id);

    // The listing's own context beats the name guess. A filled-in guess is flagged so
    // Detect and the import picker never store it as a provider-reported fact.
    const listedContext = readListedContextLength(model);
    const displayContext = model.contextLengthEstimated ? model.contextLength : null;

    return {
      ...model,
      contextLength: listedContext ?? displayContext ?? caps.contextWindow,
      ...(listedContext == null || model.contextLengthEstimated ? { contextLengthEstimated: listedContext == null } : {}),
      // MiniMax advertises its own output limit per model; without it the
      // generic rule hides the value the catalogue reports.
      ...(provider === "minimax" ? { maxOutputTokens: model.maxOutputTokens ?? caps.maxOutput } : {}),
      isVL: model.isVL ?? caps.vision,
      isReasoning: model.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length > 0 ? { thinking_levels: levels } : {}),
    };
  });
};

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

// Model discovery must identify as the same Codex CLI version as inference.
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const parseGeminiCliModels = (data) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .map((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return null;
        return { id, name: item?.displayName || item?.name || id };
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .map(([id, info]) => ({
        id,
        name: info?.displayName || info?.name || id,
      }));
  }

  return [];
};

const appendCodexReviewModels = (models) => models.flatMap((model) => {
  const id = model?.id || model?.slug || model?.model || model?.name;
  if (typeof id !== "string" || model.visibility === "hide" || model.disabled) return [];
  const name = model?.display_name || model?.displayName || model?.name || id;
  const normalized = { ...model, id, name };
  const isChatModel = !nonChatKind(model, id);
  if (!isChatModel || id.endsWith("-review")) return [normalized];
  return [
    normalized,
    {
      ...normalized,
      id: `${id}-review`,
      name: `${name} Review`,
      upstreamModelId: id,
      quotaFamily: "review",
    },
  ];
});

const parseCodexModels = (data) => appendCodexReviewModels(parseOpenAIStyleModels(data));

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: parseOpenAIStyleModels
});

const getStaticProviderModels = (providerId) =>
  getModelsByProviderId(providerId).map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
  }));

const REQUEST_TIMEOUT_MS = 15_000;
const DIRECT_RESOLVERS = new Set(["github", "kiro", "cline", "clinepass", "cursor", "zed"]);

// Discovery carries the account credential, so every request follows the connection's
// egress policy and fails closed when a required proxy is unavailable.
async function catalogProxy(connection) {
  const { policy, egressBlocked } = await buildDiscoveryProxyPolicy(connection.providerSpecificData || {});
  if (egressBlocked) throw new Error("Blocked URL: required proxy unavailable");
  return policy;
}

async function fetchCatalog(connection, url, options) {
  const policy = await catalogProxy(connection);
  const init = { cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options, redirect: "error" };
  return createDiscoveryFetchImpl(policy)(url, init);
}

// The user typed this base URL: its own origin is trusted (local nodes work), but every
// redirect hop is checked again and credentials never follow to another origin.
function fetchUserCatalog(connection, url, options) {
  return fetchDiscoveryPublic(url, {
    cache: "no-store", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...options,
  }, { providerSpecificData: connection.providerSpecificData, trustedOrigins: [originOf(url)].filter(Boolean) });
}

// Qoder shares one resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the connection's provider so qoderModels picks the right
// region's catalog endpoint, and the ids keep the provider prefix.
function buildQoderModelsResolver(providerId) {
  return {
    customResolver: async (connection) => {
      const credentials = {
        provider: providerId,
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        email: connection.email,
        displayName: connection.displayName,
        providerSpecificData: connection.providerSpecificData || {},
      };
      let warning;
      try {
        const result = await resolveQoderModels(credentials, {
          forceRefresh: true,
          proxyOptions: await catalogProxy(connection),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (result?.models?.length) {
          return {
            routable: routableQoderModels(result).map((m) => m.id),
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              contextLength: m.contextLength,
              // A service-side default is not a measurement: keep the row inconclusive.
              ...(m.contextLengthEstimated === true ? { contextLengthEstimated: true, listingIncomplete: true } : {}),
              isVL: m.isVL,
              isReasoning: m.isReasoning,
              maxOutputTokens: m.maxOutputTokens,
              description: m.description,
              is_free: m.is_free === true,
            })),
          };
        }
        warning = "Qoder returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch Qoder models.";
        console.warn("Failed to fetch Qoder models", error.name);
      }
      return { models: [], warning };
    },
  };
}

function buildCodeBuddyModelsResolver(providerId) {
  return {
    customResolver: async (connection) => {
      installCodeBuddyMetadataSource();
      let warning;
      try {
        const result = await resolveCodeBuddyModels(connection, providerId, {
          fetchImpl: (url, init) => fetchCatalog(connection, url, init),
          forceRefresh: true,
          log: console,
          onCredentialsRefreshed: async (refreshed) => {
            await updateProviderCredentials(connection.id, {
              ...refreshed,
              existingProviderSpecificData: connection.providerSpecificData || {},
            });
            if (refreshed.accessToken) connection.accessToken = refreshed.accessToken;
            if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
          },
        });
        if (result?.models?.length) return result;
        warning = "CodeBuddy returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch CodeBuddy models.";
        console.warn("Failed to fetch CodeBuddy models", error.name);
      }
      return { models: [], warning };
    },
  };
}

// A reported window is only as trustworthy as the protocol that published it.
function attributeMiniMaxWindows(live) {
  const rowsOf = (protocol) => new Map((live.protocols?.[protocol]?.models ?? []).map((m) => [m.id, m]));
  const openai = rowsOf("openai");
  const anthropic = rowsOf("anthropic");
  return live.models.map((model) => {
    const openaiCtx = readListedContextLength(openai.get(model.id));
    const anthropicCtx = readListedContextLength(anthropic.get(model.id));
    let contextLength = openaiCtx ?? anthropicCtx;
    let conflict = false;
    if (openaiCtx != null && anthropicCtx != null && openaiCtx !== anthropicCtx) {
      if (model.targetFormat === "openai") contextLength = openaiCtx;
      else if (model.targetFormat === "claude") contextLength = anthropicCtx;
      else { contextLength = null; conflict = true; }
    }
    const reported = openai.has(model.id) || anthropic.has(model.id);
    const listingIncomplete = conflict || (contextLength == null && (!live.listingComplete || !reported));
    return {
      ...model,
      ...(contextLength == null ? { contextLengthEstimated: true } : { contextLength }),
      ...(listingIncomplete ? { listingIncomplete: true } : {}),
    };
  });
}

// Provider models endpoints configuration
const PROVIDER_MODELS_CONFIG = {
  ...Object.fromEntries(REGISTRY_MODEL_ENDPOINTS.map((id) => [
    id, createOpenAIModelsConfig(PROVIDERS[id]?.validateUrl),
  ])),
  opencode: { ...createOpenAIModelsConfig("https://opencode.ai/zen/v1/models"), keyless: true },
  orcarouter: createOpenAIModelsConfig("https://api.orcarouter.ai/v1/models"),
  blackbox: createOpenAIModelsConfig("https://api.blackbox.ai/v1/models"),
  "alitp-intl": createOpenAIModelsConfig("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models"),
  "xiaomi-tokenplan": createOpenAIModelsConfig((conn) => `${resolveXiaomiTokenplanBaseUrl(conn)}/models`),
  glm: createOpenAIModelsConfig("https://api.z.ai/api/paas/v4/models"),
  "glm-cn": createOpenAIModelsConfig("https://open.bigmodel.cn/api/coding/paas/v4/models"),
  kimi: (conn) => {
    if (isKimiPlatformApiKey(conn.apiKey)) return createOpenAIModelsConfig(KIMI_PLATFORM_MODELS_URL);
    const coding = createOpenAIModelsConfig("https://api.kimi.com/coding/v1/models");
    return conn.apiKey
      ? { ...coding, authHeader: "x-api-key", authPrefix: "" }
      : { ...coding, headers: buildKimiHeaders(conn.providerSpecificData?.deviceId) };
  },
  ...Object.fromEntries(["minimax-code", "minimax-code-global", "opencode-go", "opencode-zen", "kilocode"].map((id) => {
    const { url, type } = AI_PROVIDERS[id]?.modelsFetcher || {};
    return [id, {
      ...createOpenAIModelsConfig(url),
      public: true,
      parseResponse: type === "minimax-code" ? (data) => FILTERS[type](data?.data ?? data?.models ?? data) : parseOpenAIStyleModels,
    }];
  })),
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "x-api-version": "1.0.0" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || [],
  },
  // OAuth (sk-ant-oat) token: Bearer + oauth beta header. Live list lets new
  // Claude models show up without waiting for a 9router release.
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => (data.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }))
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "x-goog-api-key", // Never in the URL: query strings end up in logs
    parseResponse: (data) => (data.models || [])
      .filter((m) => m.supportedGenerationMethods?.includes("generateContent") !== false)
      .map((m) => ({ id: m.name?.replace(/^models\//, ""), name: m.displayName,
        contextLength: m.inputTokenLimit, maxOutputTokens: m.outputTokenLimit }))
  },
  codex: {
    ...createOpenAIModelsConfig(CODEX_MODELS_URL),
    headers: { Accept: "application/json", originator: "codex_cli_rs" },
    parseResponse: parseCodexModels,
  },
  antigravity: {
    url: `${ANTIGRAVITY_IDE_BASE_URL}/v1internal:fetchAvailableModels`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
      "X-Client-Name": "antigravity",
      "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    body: {},
    parseResponse: (data) => Object.entries(data?.models || {})
      .filter(([id, info]) => !info?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_"))
      .map(([id, info]) => ({
        id,
        name: info?.displayName || id,
        contextLength: info?.maxTokens,
        maxOutputTokens: info?.maxOutputTokens,
        isVL: !!info?.supportsImages,
        isReasoning: !!info?.supportsThinking,
      }))
  },
  github: {
    customResolver: async (conn) => (await resolveCopilotModels(conn, {
      forceRefresh: true,
      log: console,
      onCredentialsRefreshed: (refreshed) => updateProviderCredentials(conn.id, {
        ...refreshed, existingProviderSpecificData: conn.providerSpecificData || {},
      }),
    })) ?? { models: [], warning: "Copilot returned no models." },
  },
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  nous: {
    ...createOpenAIModelsConfig(NOUS_MODELS_URL),
    parseResponse: normalizeNousModels,
  },
  commandcode: {
    customResolver: async (conn) => {
      const result = await resolveCommandCodeModels((url, init) => fetchCatalog(conn, url, init));
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("commandcode"),
        warning: "CommandCode returned no live models; falling back to static catalog.",
      };
    },
  },
  minimax: {
    customResolver: async (conn) => {
      const policy = await catalogProxy(conn);
      const live = await resolveMiniMaxModels(conn, (url, init) => fetchCatalog(conn, url, init), true, policy);
      if (!live) {
        return {
          models: getStaticProviderModels("minimax"),
          warning: "MiniMax returned no live models; falling back to static catalog.",
        };
      }
      return { models: attributeMiniMaxWindows(live) };
    },
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alims-intl": {
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig(PROVIDERS.perplexity?.validateUrl),
  "perplexity-agent": createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.com/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  synthetic: createOpenAIModelsConfig("https://api.synthetic.new/openai/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  // OpenAI-compatible aggregators.
  tokenharbor: createOpenAIModelsConfig("https://tokenharbor.ai/v1/models"),
  dahl: createOpenAIModelsConfig("https://inference.dahl.global/v1/models"),
  atria: createOpenAIModelsConfig("https://api.atria-asi.ai/v1/models"),
  agnes: createOpenAIModelsConfig("https://apihub.agnes-ai.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  kimchi: {
    customResolver: async (connection) => {
      const result = await resolveKimchiModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console, proxyOptions: await catalogProxy(connection) });
      if (result?.models?.length) {
        return { models: result.models };
      }
      return {
        models: getStaticProviderModels("kimchi"),
        warning: "Kimchi returned no live models; falling back to static catalog.",
      };
    }
  },
  cursor: {
    customResolver: async (connection) => {
      const result = await resolveCursorModels({
        accessToken: connection.accessToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, log: console });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cursor"),
        warning: "Cursor returned no live models; falling back to static catalog.",
      };
    },
  },
  // Zed has no static catalog by design (live /models only) — same cursor
  // direct pattern: resolve with the connection's own credentials (never
  // exposed to the browser), return rich metadata, drop disabled entries.
  // Empty/failure yields an explicit warning, never a silent zero list.
  zed: {
    customResolver: async (connection) => {
      try {
        const result = await resolveZedModels({
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        }, { config: ZED_HOSTED_CONFIG, forceRefresh: true, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const models = (result?.models || [])
          .filter((m) => m && !m.isDisabled)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            provider: m.provider,
            contextLength: m.contextLength,
            contextLengthInMaxMode: m.contextLengthInMaxMode,
            maxOutputTokens: m.maxOutputTokens,
            supportsTools: m.supportsTools,
            supportsImages: m.supportsImages,
            supportsThinking: m.supportsThinking,
            supportsDisablingThinking: m.supportsDisablingThinking,
            supportsFastMode: m.supportsFastMode,
            supportsServerSideCompaction: m.supportsServerSideCompaction,
            supportedEffortLevels: m.supportedEffortLevels || [],
            supportsStreamingTools: m.supportsStreamingTools,
            supportsParallelToolCalls: m.supportsParallelToolCalls,
          }));
        if (models.length > 0) return { models };
        return { models: [], warning: "Zed returned no live models." };
      } catch (error) {
        console.warn("Failed to fetch Zed models", error.name);
        return { models: [], warning: "Failed to fetch Zed models." };
      }
    },
  },

  // Cline/ClinePass share api.cline.bot/api/v1/models. The service layer already
  // handles Bearer-vs-`workos:` auth and swallows failures into null, so these follow
  // the cursor direct pattern (no refreshFn) and only differ in filtering:
  // cline returns the whole catalog verbatim, clinepass keeps cline-pass/* only.
  cline: {
    customResolver: async (connection) => {
      const result = await resolveClineModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cline"),
        warning: "Cline returned no live models; falling back to static catalog.",
      };
    },
  },
  clinepass: {
    customResolver: async (connection) => {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("clinepass"),
        warning: "ClinePass returned no live models; falling back to static catalog.",
      };
    },
  },

  // Custom resolvers (non-OpenAI-shaped APIs / token-refresh flows)
  kiro: {
    customResolver: async (connection) => {
      const credentials = {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {}
      };
      let warning;
      try {
        const result = await resolveKiroModels(credentials, {
          forceRefresh: true,
          log: console,
          onCredentialsRefreshed: async (refreshed) => {
            if (refreshed?.accessToken) {
              await updateProviderCredentials(connection.id, {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || connection.refreshToken,
                expiresIn: refreshed.expiresIn,
              });
              connection.accessToken = refreshed.accessToken;
              if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
            }
          }
        });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              upstreamModelId: m.upstreamModelId,
              contextLength: m.contextLength,
              ...(m.contextLengthEstimated === true ? { contextLengthEstimated: true, listingIncomplete: true } : {}),
              rateMultiplier: m.rateMultiplier,
              capabilities: m.capabilities,
              description: m.description
            }))
          };
        }
        warning = "Kiro returned no models; falling back to static catalog.";
      } catch (error) {
        warning = "Failed to fetch Kiro models.";
        console.warn("Failed to fetch Kiro models", error.name);
      }
      return { models: [], warning };
    }
  },
  qoder: buildQoderModelsResolver("qoder"),
  "qoder-cn": buildQoderModelsResolver("qoder-cn"),
  "codebuddy-cn": buildCodeBuddyModelsResolver("codebuddy-cn"),
  "codebuddy-intl": buildCodeBuddyModelsResolver("codebuddy-intl"),
  "gemini-cli": {
    ...createOpenAIModelsConfig(GEMINI_CLI_MODELS_URL),
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "google-api-nodejs-client/9.15.1",
      "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1",
    },
    body: (conn) => ({ project: conn.projectId || conn.providerSpecificData?.projectId }),
    parseResponse: parseGeminiCliModels,
  },
  "grok-cli": {
    customResolver: async (connection) => {
      const result = await resolveGrokCliModels({
        ...connection,
        connectionId: connection.id,
      }, {
        log: console,
        proxyOptions: await catalogProxy(connection),
        fetchFn: (url, init) => fetchCatalog(connection, url, init),
        onCredentialsRefreshed: async (refreshed) => {
          await updateProviderCredentials(connection.id, {
            ...refreshed,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (result.models.length) return result;
      return {
        models: getStaticProviderModels("grok-cli"),
        warning: "Grok CLI returned no live models.",
      };
    },
  },
  "ollama-local": {
    customResolver: async (connection) => {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetchUserCatalog(connection, url, {
        method: "GET",
        headers: { "Content-Type": "application/json" }
      });
      if (!response.ok) {
        return { error: `Failed to fetch models: ${response.status}`, status: response.status };
      }
      const data = await response.json();
      return { models: parseOpenAIStyleModels(data) };
    }
  }
};


const REFRESHABLE = new Set(["claude", "codex", "antigravity", "gemini-cli", "kimi", "xai"]);
const MODEL_FIELDS = [
  "upstreamModelId", "quotaFamily", "contextLength", "maxOutputTokens", "rateMultiplier", "description",
  "isVL", "isReasoning", "provider", "contextLengthInMaxMode", "supportsTools", "supportsImages",
  "supportsThinking", "supportsDisablingThinking", "supportsFastMode", "supportsServerSideCompaction",
  "supportedEffortLevels", "supportsStreamingTools", "supportsParallelToolCalls",
];

function nonChatKind(model, id) {
  const type = model.kind || model.type;
  if (["image", "embedding", "stt", "tts", "video", "systemone", "imageToText"].includes(type)) return type;
  if (/embed/i.test(id)) return "embedding";
  if (/^(whisper|gpt-.*-transcribe)/i.test(id)) return "stt";
  if (/^(tts-|gpt-.*-tts)/i.test(id)) return "tts";
  if (/^(gpt-image|dall-e|imagen-|flux-)|-image(-preview)?$/i.test(id)) return "image";
  return null;
}

function toPrice(value) {
  if (value === undefined || value === null || value === "") return null;
  const price = Number(value);
  return Number.isFinite(price) ? price : null;
}

function normalizeCatalog(provider, rows, { listsCapabilities = false } = {}) {
  const known = new Map(getModelsByProviderId(provider).map((m) => [m.id, m]));
  const models = new Map();
  for (const row of rows) {
    const m = typeof row === "string" ? { id: row } : row;
    const raw = m?.id ?? m?.slug ?? m?.model ?? m?.name;
    if (typeof raw !== "string" || !raw.trim() || m.isDisabled || m.disabled || m.hidden) continue;
    const id = raw.trim();
    if (models.has(id) || /[\x00-\x1f]/.test(id)) continue;
    const original = known.get(id);
    const kind = original?.kind || original?.type || nonChatKind(m, id);
    const outputs = m.architecture?.output_modalities;
    if (!kind && Array.isArray(outputs) && !outputs.includes("text")) continue;
    if (!kind && /^(rerank|moderation|audio|realtime|fine-tuning)$/.test(m.type)) continue;
    if (!original && /^(omni-moderation|text-moderation|sora-|gpt-.*-realtime)/i.test(id)) continue;
    const name = [m.display_name, m.displayName, m.name, original?.name].find((v) => typeof v === "string" && v.trim());
    const model = { id, name: name || id };
    if (m.isFree === true || m.is_free === true) model.isFree = true;
    const { tier, tierSource } = classifyTier({ ...m, id, is_free: model.isFree }, { providerId: provider });
    if (tier !== "unknown") Object.assign(model, { tier, tierSource });
    const price = { prompt: toPrice(m.pricing?.prompt ?? m.input_price), completion: toPrice(m.pricing?.completion ?? m.output_price) };
    if (price.prompt !== null || price.completion !== null) model.pricing = price;
    if (kind) model.kind = kind;
    for (const key of MODEL_FIELDS) {
      const value = m[key];
      if (["string", "number", "boolean"].includes(typeof value)) model[key] = value;
      if (key === "supportedEffortLevels" && Array.isArray(value)) model[key] = value.filter((v) => typeof v === "string");
    }
    if (provider === "nous") model.upstreamModelId = id;
    if (provider === "kiro" || provider === "kimchi") model.capabilities = m.capabilities;
    if (provider === "zed" && m.supportsTools) model.capabilities = { tools: true };
    if (listsCapabilities) {
      const capabilities = readListedCapabilities(m);
      // Flags, limits and level lists only: nested vendor objects are not our schema.
      const flat = Object.entries(capabilities || {}).filter(([, v]) => v !== null && (typeof v !== "object" || Array.isArray(v)));
      if (flat.length) model.capabilities = Object.fromEntries(flat);
    }
    if (m.contextLengthEstimated === true) model.contextLengthEstimated = true;
    if (m.listingIncomplete === true) model.listingIncomplete = true;
    model.isVL ??= m.supportsImages;
    model.isReasoning ??= m.supportsThinking ?? m.supportsReasoning;
    model.contextLength = readListedContextLength(m) ?? model.contextLength ?? m.maxInputTokens ?? m.limit?.context;
    model.maxOutputTokens ??= m.max_output_tokens ?? m.top_provider?.max_completion_tokens ?? m.limit?.output;
    if (typeof model.isVL !== "boolean") delete model.isVL;
    if (typeof model.isReasoning !== "boolean") delete model.isReasoning;
    if (!Number.isFinite(model.contextLength) || model.contextLength <= 0) delete model.contextLength;
    if (!Number.isFinite(model.maxOutputTokens) || model.maxOutputTokens <= 0) delete model.maxOutputTokens;
    models.set(id, model);
  }
  // Fork: store only what the provider said. Readers fill gaps with withModelCapabilities,
  // so a name-based guess is never saved as a fact.
  return [...models.values()];
}

async function requestModels(conn, config) {
  // Checked before any resolver runs: a blocked connection makes no request at all.
  const policy = await catalogProxy(conn);
  if (DIRECT_RESOLVERS.has(conn.provider) && policy?.strictProxy) {
    return { models: [], warning: "Model discovery does not support this strict proxy." };
  }
  if (config.customResolver) return config.customResolver(conn);
  const token = conn.apiKey || conn.accessToken;
  if (!config.public && !config.keyless && !token) return { error: "No valid token found", status: 401 };
  let url = typeof config.url === "function" ? config.url(conn) : config.url;
  const userBase = BASE_URL_OVERRIDES.has(conn.provider) || config.userBase ? conn.providerSpecificData?.baseUrl : null;
  if (userBase) url = modelsUrlFromBase(userBase);
  if (!url) return { error: "Missing models endpoint", status: 400 };
  const headers = { ...config.headers };
  if (!config.public && config.authHeader && token) {
    headers[config.authHeader] = (config.authPrefix || "") + token;
  }
  if (conn.provider === "codex" && conn.providerSpecificData?.chatgptAccountId) {
    headers["ChatGPT-Account-Id"] = conn.providerSpecificData.chatgptAccountId;
  }
  const body = typeof config.body === "function" ? config.body(conn) : config.body;
  const response = await (userBase ? fetchUserCatalog : fetchCatalog)(conn, url, { method: config.method, headers, body: JSON.stringify(body) });
  if (!response.ok) return { error: `Failed to fetch models: ${response.status}`, status: response.status };
  const data = await response.json();
  const models = config.parseResponse(data);
  if (!Array.isArray(models)) return { error: "Invalid models response", status: 502 };
  return {
    models: conn.provider === "api-airforce" ? FILTERS["airforce-free"](models) : models,
    listsCapabilities: true,
    // A compatible node can relay a known code in a 200 envelope (degraded listing).
    warningCode: config.userBase ? recognizedWarningCode(data?.warningCode) : undefined,
  };
}

// Regional or self-hosted accounts of these providers store their own chat URL.
const BASE_URL_OVERRIDES = new Set(["llm7", "alims-intl", "alitp-intl"]);

// Failures reach the UI only as these codes, never as upstream text.
const WARNING_CODES = new Set(["discovery_http_error", "discovery_network_error", "discovery_blocked_url", "discovery_bad_json"]);
const recognizedWarningCode = (code) => (WARNING_CODES.has(code) ? code : undefined);

export function discoveryWarningCode(error) {
  if (error instanceof SyntaxError) return "discovery_bad_json";
  return /blocked url|redirect/i.test(String(error?.message || "")) ? "discovery_blocked_url" : "discovery_network_error";
}

function compatibleConfig(conn) {
  const openai = isOpenAICompatibleProvider(conn.provider);
  if (!openai && !isAnthropicCompatibleProvider(conn.provider)) return null;
  return {
    ...createOpenAIModelsConfig(null),
    headers: {
      "Content-Type": "application/json",
      // Lets another 9router stop a listing loop between two linked instances.
      "x-9r-internal-models-fetch": "1",
      ...(openai ? {} : { "anthropic-version": "2023-06-01", ...(conn.apiKey ? { "x-api-key": conn.apiKey } : {}) }),
    },
    keyless: true,
    userBase: true,
  };
}

export async function discoverConnectionModels(conn) {
  const entry = Object.hasOwn(PROVIDER_MODELS_CONFIG, conn.provider) && PROVIDER_MODELS_CONFIG[conn.provider];
  const config = (typeof entry === "function" ? entry(conn) : entry) || compatibleConfig(conn);
  if (!config) {
    return { error: "Model listing unavailable for this connection", status: 400 };
  }
  let result = await requestModels(conn, config);
  if (result.status === 401 && !conn.apiKey && conn.refreshToken && REFRESHABLE.has(conn.provider)) {
    const refreshed = await checkAndRefreshToken(conn.provider, conn, { force: true });
    if (refreshed.accessToken && refreshed.accessToken !== conn.accessToken) result = await requestModels(refreshed, config);
  }
  if (result.error) return { ...result, warningCode: "discovery_http_error" };
  const models = normalizeCatalog(conn.provider, result.models || [], result);
  const warningCode = result.warningCode || (result.warning ? "discovery_http_error" : undefined);
  return { models, warningCode, warning: result.warning || (warningCode && "The provider returned a partial model list."), routable: result.routable, metadata: result.metadata };
}
