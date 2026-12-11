import {
  extractApiKey, isValidApiKey,
  getProviderCredentials, markAccountUnavailable, clearAccountError,
} from "../services/auth.js";
import { getSettings, getCustomModels } from "@/lib/localDb";
import { getModelInfo } from "../services/model.js";
import { extractClientKey } from "@/shared/utils/clientKey.js";
import { getKeyAccessContext, enforceKeyAccessResolved } from "../services/keyAccess.js";
import { handleSttCore } from "open-sse/handlers/sttCore.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { checkAndRefreshToken } from "../services/tokenRefresh.js";
import { recordModalityUsage, estimateTextTokens, canonicalTokens } from "../utils/mediaUsage.js";
import * as log from "../utils/logger.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";

// Providers requiring credentials for STT
const CREDENTIALED_PROVIDERS = new Set(
  Object.entries(AI_PROVIDERS)
    .filter(([, p]) => p.serviceKinds?.includes("stt") && !p.noAuth && p.sttConfig?.authType !== "none")
    .map(([id]) => id)
);

// STT hands back TEXT, not chat tokens: take what the provider reports when it
// reports anything, else count the transcript it produced as completion tokens.
function tokensFromTranscription(payload) {
  return canonicalTokens(payload?.usage)
    || (typeof payload?.text === "string" && payload.text.length
      ? { prompt_tokens: 0, completion_tokens: estimateTextTokens(payload.text) }
      : null);
}

// Custom-model transport marker: models registered through
// /api/models/custom may pin a specialized STT transport (e.g.
// "gemini-live"). The engine dispatches on the marker itself, so the app
// layer only resolves it — same getModelInfo-style provider+model pairing,
// restricted to type "stt" records.
async function resolveCustomModelTransport(provider, model) {
  try {
    const customModels = await getCustomModels();
    const hit = customModels.find((c) => c && c.type === "stt"
      && c.providerAlias === provider && c.id === model
      && typeof c.transport === "string" && c.transport.trim());
    return hit ? hit.transport.trim() : null;
  } catch {
    return null; // DB unreadable → built-in registry marker still applies
  }
}

export async function handleStt(request) {
  let formData;
  try {
    formData = await request.formData();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid multipart form data");
  }

  const modelStr = formData.get("model");
  log.request("POST", `/v1/audio/transcriptions | ${modelStr}`);

  const endpoint = request.url ? new URL(request.url).pathname : "/v1/audio/transcriptions";
  const apiKey = extractApiKey(request);
  // Accounting identity: same rule as the dashboard guard and the per-key
  // limit check, so the spend of a key presented as x-goog-api-key / ?key= is
  // filed under that key instead of "no key". Auth above is unchanged.
  const usageApiKey = extractClientKey(request) || apiKey;
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    const valid = await isValidApiKey(apiKey);
    if (!valid) return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
  }

  if (!modelStr) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  if (!formData.get("file")) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing required field: file");

  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");

  const { provider, model } = modelInfo;
  if (provider === "codex" && model !== "transcribe") return errorResponse(400, "Use model cx/transcribe for Codex STT");

  // Per-key access control: checked before any credential lookup.
  const keyAccessDenied = await enforceKeyAccessResolved(await getKeyAccessContext(request), modelStr, provider, model);
  if (keyAccessDenied) return keyAccessDenied;

  log.info("ROUTING", `Provider: ${provider}, Model: ${model}`);

  const modelTransport = await resolveCustomModelTransport(provider, model);

  // noAuth providers
  if (!CREDENTIALED_PROVIDERS.has(provider)) {
    const result = await handleSttCore({ provider, model, formData, sttConfig: AI_PROVIDERS[provider]?.sttConfig, transport: modelTransport });
    if (result.success) {
      recordModalityUsage({ provider, model, endpoint, apiKey: usageApiKey, response: result.response, fromPayload: tokensFromTranscription });
      return result.response;
    }
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "STT failed");
  }

  // Credentialed — fallback loop
  const excludeConnectionIds = new Set();
  const isXai = provider === "xai";
  let lastError = null;
  let lastStatus = null;

  while (true) {
    let credentials = isXai
      ? await getProviderCredentials(provider, excludeConnectionIds, model, { authType: "apikey" })
      : await getProviderCredentials(provider, excludeConnectionIds, model);

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const msg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        return unavailableResponse(status, `[${provider}/${model}] ${msg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    log.info("AUTH", `\x1b[32mUsing ${provider} account: ${credentials.connectionName}\x1b[0m`);

    // Chat/embeddings parity (T1.8 F5): refresh an expiring token before use and
    // clear the account's error state on success. A refresh that itself throws
    // must not break the request — fall back to the stored credentials.
    let refreshedCredentials = credentials;
    try {
      refreshedCredentials = (await checkAndRefreshToken(provider, credentials)) || credentials;
    } catch (err) {
      log.warn("TOKEN", `${provider} | token refresh failed: ${err?.message || err}`);
    }

    // Upstream v0.5.109: Codex STT goes through the connection proxy, honours
    // client cancellation, and retries once after a forced refresh on 401.
    const signal = request?.signal;
    let result;
    try {
      const isCodex = provider === "codex";
      const proxyOptions = isCodex
        ? await resolveConnectionProxyConfig(refreshedCredentials._connection?.providerSpecificData || refreshedCredentials.providerSpecificData)
        : undefined;
      const args = { provider, model, formData, credentials: refreshedCredentials, sttConfig: AI_PROVIDERS[provider]?.sttConfig, transport: modelTransport, signal, proxyOptions };
      // xAI transcription is a plain HTTPS upload too, so a connection proxy has
      // to reach it the same way it reaches Codex.
      if (isXai) args.proxyOptions = await resolveConnectionProxyConfig(refreshedCredentials._connection?.providerSpecificData || refreshedCredentials.providerSpecificData);
      result = await handleSttCore(args);
      if (isCodex && result.status === 401 && refreshedCredentials.refreshToken && !signal?.aborted) {
        const previous = refreshedCredentials.accessToken;
        refreshedCredentials = await checkAndRefreshToken(provider, refreshedCredentials, { force: true });
        if (refreshedCredentials.accessToken !== previous) result = await handleSttCore({ ...args, credentials: refreshedCredentials });
      }
    } catch {
      return errorResponse(HTTP_STATUS.BAD_GATEWAY, "STT credential or transport failure");
    }

    if (result.success) {
      try {
        await clearAccountError(credentials.connectionId, credentials, model);
      } catch (err) {
        log.warn("AUTH", `clearAccountError failed for ${credentials.connectionId}: ${err?.message || err}`);
      }
      recordModalityUsage({
        provider, model, endpoint, apiKey: usageApiKey, connectionId: credentials.connectionId,
        response: result.response, fromPayload: tokensFromTranscription,
      });
      return result.response;
    }

    if (signal?.aborted) return errorResponse(504, "Transcription cancelled");
    // Bad audio / unsupported parameters are client errors, not broken accounts.
    if (provider === "codex" && [400, 413, 504].includes(result.status)) {
      return result.response || errorResponse(result.status, result.error);
    }

    if (isXai && [400, 413, 415, 422, 504].includes(result.status)) {
      return result.response || errorResponse(result.status, result.error);
    }

    const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model);
    if (shouldFallback) {
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }
    return result.response || errorResponse(result.status, result.error);
  }
}
