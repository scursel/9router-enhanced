import "open-sse/index.js";
import { randomUUID } from "node:crypto";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { extractClientKey } from "@/shared/utils/clientKey.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities, resolveMemberDispatchOptions } from "open-sse/services/combo.js";
import { createSoftErrorContinuePolicy } from "open-sse/services/softErrorGuard.js";
import { augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy, getCapacityAdapterConfig } from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import {
  acquire,
  resolveAccountSemaphoreKey,
  resolveAccountSemaphoreMaxConcurrency,
  isSemaphoreCapacityError,
} from "open-sse/services/accountSemaphore.js";
import {
  getCircuitBreaker,
  buildAccountBreakerName,
  recordFailure,
  recordSuccess,
  canExecute,
  settleProbe,
  shouldRecordBreakerFailure,
  STATE,
} from "open-sse/utils/circuitBreaker.js";
import { getKeyAccessContext, enforceKeyAccess, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== "object") return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = getHeaderCI(headers, CLAUDE_COMPACT_HEADER);
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(getHeaderCI(headers, "x-claude-code-compaction"))) return null;
  const requestClass = getHeaderCI(headers, "x-claude-code-request-class");
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

// Concurrency-gate budgets (the gate itself is open-sse/services/accountSemaphore.js).
//
// PROBE: how long to wait for a slot while OTHER accounts might be free. Short
// on purpose — giving up fast is how load spreads across accounts.
// WAIT: how long to wait when this is the only account left. A request the
// gateway throttles is not a provider failure, and long upstream calls (tens of
// seconds are normal) must not turn into a false "all accounts unavailable".
// Read per request so it can be tuned without a restart.
const CAPACITY_PROBE_MS = 2000;
const CAPACITY_WAIT_DEFAULT_MS = 60_000;

// Non-standard nginx-style "client closed request" (same value chatCore uses
// for an attempt that ended because the client left).
const CLIENT_ABORTED_STATUS = 499;

// Real combos only: a member answering 2xx with an upstream error notice as
// its text ("…accounts that have not been recharged…") makes the combo try
// the next member instead of returning the notice. Off: COMBO_SOFT_ERROR_GUARD=off.
const softErrorContinue = createSoftErrorContinuePolicy({ log });

function resolveCapacityWaitMs() {
  const raw = Number(process.env.ACCOUNT_CAPACITY_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : CAPACITY_WAIT_DEFAULT_MS;
}

/**
 * Map each capacity-adapter-added model to the capability whose pool pulled
 * it in, so combo usage lines can be labelled `adapter: "<capability>"`
 * instead of masquerading as configured members. First required capability
 * whose enabled pool lists the model wins; an untraced model falls back to
 * the first required capability, or null when there is none (augment only
 * ever adds pool models, so the fallback is defensive, never expected).
 */
function adapterCapabilityByModel(adapterAdded, requiredCapabilities, settings) {
  const byModel = {};
  if (!Array.isArray(adapterAdded) || adapterAdded.length === 0) return byModel;
  for (const cap of requiredCapabilities || []) {
    const { enabled, models } = getCapacityAdapterConfig(cap, settings);
    if (!enabled) continue;
    for (const m of adapterAdded) {
      if (!(m in byModel) && models.includes(m)) byModel[m] = cap;
    }
  }
  const fallback = [...(requiredCapabilities || [])][0] ?? null;
  for (const m of adapterAdded) {
    if (!(m in byModel)) byModel[m] = fallback;
  }
  return byModel;
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header (see selectAnthropicBeta).
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers && getHeaderCI(clientRawRequest.headers, CLAUDE_COMPACT_HEADER) !== undefined) {
    const target = CLAUDE_COMPACT_HEADER.toLowerCase();
    const headers = Object.fromEntries(
      Object.entries(clientRawRequest.headers).filter(([k]) => k.toLowerCase() !== target)
    );
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  // Accounting identity: the key the per-key limit/access check authorizes,
  // read with the same rule as the dashboard guard (src/shared/utils/clientKey.js).
  // Authentication above keeps its own narrower rule — this only decides which
  // key the usage rows are filed under, so a key sent as x-goog-api-key cannot
  // authorize a call whose spend is recorded against "no key".
  const usageApiKey = extractClientKey(request) || apiKey;
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const requiredCapabilities = detectRequiredCapabilities(body);

  // Check if model is a combo (has multiple models with fallback)
  const comboModels = await getComboModels(modelStr);
  if (comboModels?.length) {
    // Check for combo-specific strategy first, fallback to global
    const comboStrategies = settings.comboStrategies || {};
    const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
    const comboStrategy = comboSpecificStrategy || settings.comboStrategy || "fallback";
    const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, settings), comboModels);
    const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

    if (comboStrategy === "fusion") {
      log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
      return handleFusionChat({
        body,
        models: comboModels,
        handleSingleModel: fusionMemberHandler(clientRawRequest, request, usageApiKey, [modelStr]),
        log,
        comboName: modelStr,
        judgeModel: comboStrategies[modelStr]?.judgeModel,
        tuning: comboStrategies[modelStr]?.fusionTuning,
      });
    }

    const comboStickyLimit = settings.comboStickyRoundRobinLimit;
    const comboCfg = comboStrategies[modelStr] || {};
    log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
    // D13/CB2: scratch the combo loop fills per attempt and this file stamps
    // with the account it dispatches to. Passing it is what opts this loop into
    // combo-attributed usage (failure line per attempted member + meta.combo on
    // the winner) — only REAL combos do, never the capability adapter below.
    const attemptUsage = {
      comboName: modelStr,
      // Chain of combo names already expanded in this request (see the cyclic
      // guard in handleSingleModelChat).
      comboPath: [modelStr],
      // One id per CLIENT request (nested combos inherit it): every attempt
      // line of this request carries it as meta.requestId, so the aggregate
      // can count answered requests, not just attempts.
      requestId: randomUUID(),
      // Capacity-adapter label per added model (see adapterCapabilityByModel).
      adapterByModel: adapterCapabilityByModel(adapterAdded, requiredCapabilities, settings),
      apiKey: usageApiKey || undefined,
      endpoint: clientRawRequest?.endpoint || undefined,
    };
    return handleComboChat({
      body,
      models: augmentedModels,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, usageApiKey, attemptUsage),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      attemptUsage,
      comboStrategy,
      comboStickyLimit,
      shouldContinueOnSuccess: softErrorContinue,
      sessionId,
      smartPolicy: comboCfg.smartPolicy || "smart",
      sessionSticky: comboCfg.sessionSticky !== false,
      confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
      resolveSmartChoice: comboStrategy === "smart"
        ? (b, m) => resolveSmartChoice({
            body: b,
            models: m,
            routerModel: comboCfg.routerModel,
            log,
          })
        : null,
    });
  }

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const soloAugmented = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, usageApiKey),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, clientRawRequest, request, usageApiKey, null, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

// Panel/judge dispatcher for a fusion combo. Carries the chain of combos
// already expanded so the cyclic-combo guard in handleSingleModelChat still
// sees it (a fresh scratch per call: parallel panel calls stamp their own
// account on it). No comboName, so fusion calls write no combo usage line.
function fusionMemberHandler(clientRawRequest, request, apiKey, comboPath) {
  return (b, m, isPanel) => {
    let cleanRawReq = clientRawRequest;
    if (isPanel && clientRawRequest) {
      const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
      cleanRawReq = { ...clientRawRequest, body: cleanBody };
    }
    return handleSingleModelChat(b, m, cleanRawReq, request, apiKey, { comboPath });
  };
}

/**
 * Handle single model chat request
 */
/**
 * @param {Object} [attemptUsage] - Combo-attempt scratch handed over by the
 *   combo branch above (D13/CB2). Stamped here with the account this attempt is
 *   dispatched to, and `reachedUpstream` flipped only once the breaker/capacity
 *   gates are behind us — that is what separates "this member failed" from
 *   "this member was never called", and only the former earns a usage line.
 * @param {string|null} [requestedModel] - (upstream v0.5.95) the model string the
 *   client actually asked for (context-marker stripped), used for credential
 *   selection; falls back to the resolved model.
 */
async function handleSingleModelChat(body, modelStr, clientRawRequest = null, request = null, apiKey = null, attemptUsage = null, requestedModel = null) {
  // A client that already left must not consume an account attempt or a combo
  // member: answer before credential lookup or dispatch.
  if (request?.signal?.aborted) {
    log.warn("CHAT", `[${modelStr}] client disconnected before dispatch`);
    return errorResponse(CLIENT_ABORTED_STATUS, "Request aborted");
  }

  const modelInfo = await getModelInfo(modelStr, { resolveUpstreamId: true });

  // If provider is null, this might be a combo name - check and handle
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    // CYCLIC-COMBO GUARD (found while testing D13/CB2, not introduced by it):
    // a member list may name a combo again, and nothing on save forbids a combo
    // that contains itself (or A→B→A). Without this check handleSingleModelChat
    // re-enters handleComboChat for the same name forever and the process dies
    // with a heap OOM — a request-triggerable crash from dashboard data.
    // A repeat in the chain is treated as "not a combo", which falls through to
    // the existing 400 below instead of looping.
    const comboPath = attemptUsage?.comboPath || [];
    // Read before the block below shadows `attemptUsage` with the nested combo's own.
    const parentHasNextMember = !!attemptUsage?.hasNextMember;
    const parentRequestId = attemptUsage?.requestId || null;
    if (comboModels?.length && comboPath.includes(modelStr)) {
      log.warn("CHAT", `Cyclic combo reference ignored: "${modelStr}" already expanded in this request`, { comboPath });
    } else if (comboModels?.length) {
      const chatSettings = await getSettings();
      // Check for combo-specific strategy first, fallback to global
      const comboStrategies = chatSettings.comboStrategies || {};
      const comboSpecificStrategy = comboStrategies[modelStr]?.fallbackStrategy;
      const comboStrategy = comboSpecificStrategy || chatSettings.comboStrategy || "fallback";
      const requiredCapabilities = detectRequiredCapabilities(body);
      // Nested combo (a combo member that is itself a combo): the access decision
      // was made on the outer target; only drop adapter models the key may not call.
      const keyAccess = await getKeyAccessContext(request);
      const augmentedModels = await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter(comboModels, requiredCapabilities, chatSettings), comboModels);
      const adapterAdded = augmentedModels.filter((m) => !comboModels.includes(m));

      if (comboStrategy === "fusion") {
        log.info("CHAT", `Combo "${modelStr}" with ${comboModels.length} models (strategy: fusion)`);
        return handleFusionChat({
          body,
          models: comboModels,
          handleSingleModel: fusionMemberHandler(clientRawRequest, request, apiKey, [...comboPath, modelStr]),
          log,
          comboName: modelStr,
          judgeModel: comboStrategies[modelStr]?.judgeModel,
          tuning: comboStrategies[modelStr]?.fusionTuning,
        });
      }

      const comboStickyLimit = chatSettings.comboStickyRoundRobinLimit;
      const comboCfg = comboStrategies[modelStr] || {};
      const nestedSession = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
      const nestedSessionId = nestedSession?.sessionId || null;
      log.info("CHAT", `Combo "${modelStr}" with ${augmentedModels.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
      const attemptUsage = {
        comboName: modelStr,
        comboPath: [...comboPath, modelStr],
        // A nested combo's last member is not the end of the line when the
        // outer combo still has members after this one: keep failing fast.
        parentHasNextMember,
        // Same client request as the outer combo: inherit its requestId so
        // inner + outer attempt lines count as ONE answered request. When
        // there is no parent id (fusion panel/judge call, or any caller
        // without one), mint one here — rows stamped with none would count
        // as legacy attempts forever.
        requestId: parentRequestId || randomUUID(),
        adapterByModel: adapterCapabilityByModel(adapterAdded, requiredCapabilities, chatSettings),
        apiKey: apiKey || undefined,
        endpoint: clientRawRequest?.endpoint || undefined,
      };
      return handleComboChat({
        body,
        models: augmentedModels,
        handleSingleModel: withCapacityAdapterStripping(
          (b, m) => handleSingleModelChat(b, m, clientRawRequest, request, apiKey, attemptUsage),
          adapterAdded
        ),
        log,
        comboName: modelStr,
        attemptUsage,
        comboStrategy,
        comboStickyLimit,
        shouldContinueOnSuccess: softErrorContinue,
        sessionId: nestedSessionId,
        smartPolicy: comboCfg.smartPolicy || "smart",
        sessionSticky: comboCfg.sessionSticky !== false,
        confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
        resolveSmartChoice: comboStrategy === "smart"
          ? (b, m) => resolveSmartChoice({
              body: b,
              models: m,
              routerModel: comboCfg.routerModel,
              log,
            })
          : null,
      });
    }
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  const { provider, model } = modelInfo;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  // Accounts skipped ONLY because the gateway's own concurrency gate was full.
  // They are healthy — see the capacity handling below.
  const capacityDeferred = new Set();
  const capacityExhausted = new Set();
  let capacityWaitPhase = false;
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    let credentials;
    try {
      credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { requestedModel: requestedModel || model });
    } catch (error) {
      // A credential lookup that throws cannot be attributed to one account,
      // so it cannot be excluded and retried: answer with the existing
      // exhausted shape instead of looping on the same failure forever.
      const message = error?.message || String(error);
      log.error("CHAT", `[${provider}/${model}] credential lookup failed: ${message}`);
      return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message);
    }

    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      // Capacity is NOT unavailability. Skipping a full account to try another
      // one spreads load; but when there is no other account left, giving up
      // reports "all accounts unavailable" for an account that is perfectly
      // healthy and never even got called. Re-admit those and wait for a slot.
      if (!capacityWaitPhase && capacityDeferred.size > 0) {
        capacityWaitPhase = true;
        for (const id of capacityDeferred) excludeConnectionIds.delete(id);
        log.info("CHAT", `[${provider}/${model}] no other account free — waiting up to ${resolveCapacityWaitMs()}ms for a slot`);
        continue;
      }
      if (capacityExhausted.size > 0) {
        const msg = `[${provider}/${model}] Account at capacity: concurrency gate full for ${resolveCapacityWaitMs()}ms (the provider was never called)`;
        log.warn("CHAT", msg);
        return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, msg);
      }
      if (credentials?.allRateLimited) {
        if (credentials.budgetExhausted) {
          const errorMsg = credentials.lastError || lastError || "Local balance limit reached";
          const status = Number(credentials.lastErrorCode) || 402;
          log.warn("CHAT", `[${provider}/${model}] ${errorMsg}`);
          return errorResponse(status, `[${provider}/${model}] ${errorMsg}`);
        }
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      // Do not surface a stale lastStatus 401/403 after the account list is exhausted
      // (fork); the last upstream's rate-limit headers still ride along (v0.5.91).
      return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    let refreshedCredentials;
    try {
      refreshedCredentials = await checkAndRefreshToken(provider, credentials);

      // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
      if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
        const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
        if (pid) {
          refreshedCredentials.projectId = pid;
          // Persist to DB in background so subsequent requests have it immediately
          updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
        }
      }
    } catch (error) {
      // Preparing ONE account (token refresh / project-id lookup) failed. That
      // is this account's failure, not the request's: exclude only it and keep
      // the loop going. Bounded because every pass must add a NEW id — a
      // credential we cannot identify (or already excluded) ends the loop with
      // the existing "all accounts unavailable" answer.
      const connectionId = credentials?.connectionId;
      const message = error?.message || String(error);
      const status = error?.statusCode ?? error?.status ?? null;
      log.error("CHAT", `[${provider}/${model}] account ${credentials?.connectionName || connectionId || "?"} preparation failed${status ? ` (${status})` : ""}: ${message}`);
      lastError = message;
      lastStatus = status;
      if (!connectionId || connectionId === "noauth" || excludeConnectionIds.has(connectionId)) {
        return errorResponse(HTTP_STATUS.SERVICE_UNAVAILABLE, message || "All accounts unavailable");
      }
      excludeConnectionIds.add(connectionId);
      capacityDeferred.delete(connectionId);
      continue;
    }

    // Gate per-account (skip noauth / missing connectionId)
    const connectionId = credentials.connectionId;
    const isNoAuth = !connectionId || connectionId === "noauth";

    let breakerName = null;
    if (!isNoAuth) {
      breakerName = buildAccountBreakerName({
        provider,
        connectionId,
        model,
      });
      if (!getCircuitBreaker(breakerName)) {
        getCircuitBreaker(breakerName, {
          failureThreshold: 5,
          resetTimeout: 30_000,
          // 5 provider failures within 2 minutes means the model is actually
          // down on this account. Counting them cumulatively meant five blips
          // spread over a day tripped an account that was working fine.
          failureWindowMs: 120_000,
          isFailure: (err) => shouldRecordBreakerFailure(err?.statusCode),
        });
      }
    }

    // Acquire semaphore first so a short capacity timeout doesn't burn a
    // HALF_OPEN probe (canExecute consumes halfOpenRemaining).
    const semaphoreKey = resolveAccountSemaphoreKey({
      provider,
      connectionId,
    });
    const semaphoreMax = resolveAccountSemaphoreMaxConcurrency(refreshedCredentials);
    let semaphoreRelease = () => {};
    if (semaphoreKey && semaphoreMax != null) {
      try {
        semaphoreRelease = await acquire(semaphoreKey, {
          maxConcurrency: semaphoreMax,
          // Probe briefly while other accounts may be free; wait properly once
          // this is the last one standing.
          timeoutMs: capacityWaitPhase ? resolveCapacityWaitMs() : CAPACITY_PROBE_MS,
        });
        capacityDeferred.delete(connectionId);
      } catch (e) {
        if (isSemaphoreCapacityError(e)) {
          if (!capacityWaitPhase) {
            log.warn("AUTH", `Account ${credentials.connectionName} at capacity, trying fallback`);
            capacityDeferred.add(connectionId);
            excludeConnectionIds.add(connectionId);
            continue;
          }
          log.warn("AUTH", `Account ${credentials.connectionName} still at capacity after ${resolveCapacityWaitMs()}ms`);
          capacityExhausted.add(connectionId);
          excludeConnectionIds.add(connectionId);
          continue;
        }
        throw e;
      }
    }

    // Only consume HALF_OPEN probe on a real upstream attempt.
    if (breakerName && !canExecute(breakerName)) {
      semaphoreRelease();
      excludeConnectionIds.add(connectionId);
      continue;
    }

    let holdSemaphore = false;
    const releaseOnce = () => {
      const release = semaphoreRelease;
      semaphoreRelease = () => {};
      release();
    };
    // RM7 (T1.1): one settle per request. A single latch gates every
    // outcome-recording path (stream completion, client disconnect, error
    // result, and the new exception catch) so the attempt can record its
    // breaker outcome exactly once — never a double decrement/settle when
    // racing lifecycle callbacks fire after the loop already moved on.
    let settled = false;
    const settleOutcome = () => {
      if (settled) return false;
      settled = true;
      return true;
    };

    try {
      // Use shared chatCore
      const chatSettings = await getSettings();
      const { active, presets } = chatSettings.customPromptConfig || {};
      const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
      // Past the breaker/capacity gates: this attempt really is a call.
      if (attemptUsage) {
        attemptUsage.reachedUpstream = true;
        attemptUsage.connectionId = connectionId;
      }
      const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
      const result = await handleChatCore({
        // Deep copy per attempt: chatCore's normalizers edit nested objects in
        // place (msg.content, cache_control, generationConfig), and this same
        // body is retried on the next account and the next combo member.
        body: { ...structuredClone(body), model: `${provider}/${model}` },
        modelInfo,
        credentials: refreshedCredentials,
        log,
        clientRawRequest,
        connectionId,
        userAgent,
        apiKey,
        ccFilterNaming: !!chatSettings.ccFilterNaming,
        rtkEnabled: !!chatSettings.rtkEnabled,
        headroomEnabled: !!chatSettings.headroomEnabled,
        headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
        headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
        headroomTimeoutMs: chatSettings.headroomTimeoutMs,
        cavemanEnabled: !!chatSettings.cavemanEnabled,
        cavemanLevel: chatSettings.cavemanLevel || "full",
        ponytailEnabled: !!chatSettings.ponytailEnabled,
        ponytailLevel: chatSettings.ponytailLevel || "full",
        customPromptEnabled: !!chatSettings.customPromptEnabled,
        customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
        customPromptPairs: promptPreset?.pairs,
        reaAllowEnabled: chatSettings.reaAllowEnabled === true,
        pxpipeEnabled: !!chatSettings.pxpipeEnabled,
        pxpipeMinChars: chatSettings.pxpipeMinChars,
        pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
        // Lazily warms the in-process module on first use; null when not installed (fail-open)
        pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
        onPxpipeEvent: appendPxpipeEvent,
        providerThinking,
        // Per-provider user overrides (custom headers / connect timeout) from settings
        providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
        // Detect source format by endpoint + body
        sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
        // The client's request signal: aborts the upstream fetch when the
        // client disconnects before the first byte (see chatCore).
        clientSignal: request?.signal || null,
        // D13/CB2: combo identity for the winning member's usage row.
        // comboMember is the CONFIGURED member string the combo loop stamped
        // on the scratch — the same identity failure lines store — so a win
        // and its failures land on ONE member row. comboAdapter/comboRequestId
        // label adapter attempts and tie every attempt to its client request.
        comboName: attemptUsage?.comboName || null,
        comboMember: attemptUsage?.member || null,
        comboAdapter: attemptUsage?.adapter || null,
        comboRequestId: attemptUsage?.requestId || null,
        // Fast failover while a next combo member is waiting: no same-upstream
        // retries, short budget for the stream's first output.
        ...resolveMemberDispatchOptions(attemptUsage),
        onCredentialsRefreshed: async (newCreds) => {
          await updateProviderCredentials(connectionId, {
            ...newCreds,
            existingProviderSpecificData: credentials.providerSpecificData,
            testStatus: "active"
          });
        },
        onRequestSuccess: async () => {
          await clearAccountError(connectionId, credentials, model);
          clearAntigravityStrikes(connectionId, model);
        },
        onStreamComplete: () => {
          if (settleOutcome() && breakerName) recordSuccess(breakerName);
          releaseOnce();
        },
        onDisconnect: () => {
          if (settleOutcome() && breakerName) {
            // RH1: an aborted stream never reaches onStreamComplete, so the
            // HALF_OPEN probe consumed by canExecute() above would stay
            // in-flight (no slot, no outcome) until the breaker's probe
            // safety timer. Settle it now as a conservative failure. No-op
            // unless a probe is outstanding — CLOSED disconnects never count.
            settleProbe(breakerName, "client disconnect");
          }
          releaseOnce();
        },
        onStreamError: (error) => {
          // A stream that dies after the first byte is an upstream failure, not
          // a client close: count it toward the breaker so an account whose
          // streams keep breaking is eventually skipped, and label it as such.
          // Deliberately NO account lock here — a mid-stream failure does not
          // prove the credential is unusable for the next request.
          if (settleOutcome()) {
            if (breakerName) recordFailure(breakerName, { statusCode: HTTP_STATUS.BAD_GATEWAY });
            log.warn("CHAT", `[${provider}/${model}] upstream stream error on ${credentials.connectionName}: ${error?.message || String(error)}`);
          }
          releaseOnce();
        },
      });

      // The client left before the first byte: chatCore aborted the upstream
      // fetch and recorded no account penalty. Release the slot (finally) and
      // resolve an outstanding HALF_OPEN probe conservatively, but never count
      // a breaker failure or lock the account for a client abort.
      if (result.clientAborted) {
        if (breakerName && settleOutcome()) settleProbe(breakerName, "client disconnect");
        return result.response;
      }

      if (result.success) {
        const contentType = result.response?.headers?.get?.("content-type") || "";
        // Hold only for actual SSE. body.stream can be true while chatCore
        // returns JSON (e.g. image-gen forced stream=false).
        const isStreaming = contentType.toLowerCase().includes("text/event-stream");
        if (isStreaming) {
          holdSemaphore = true;
          return result.response;
        }
        if (breakerName && settleOutcome()) recordSuccess(breakerName);
        return result.response;
      }

      // Breaker accounting: HALF_OPEN must not stay at 0 with no outcome.
      // 5xx/timeout re-opens; 401/403/429 mean provider is up, so close.
      if (breakerName && settleOutcome()) {
        const cb = getCircuitBreaker(breakerName);
        const isHalfOpenProbe = cb?.getStatus?.().state === STATE.HALF_OPEN;
        if (isHalfOpenProbe) {
          if (shouldRecordBreakerFailure(result.status)) {
            recordFailure(breakerName, { statusCode: result.status });
          } else if (result.status === 401 || result.status === 403 || result.status === 429) {
            recordSuccess(breakerName);
          } else if (!shouldRecordBreakerFailure(result.status)) {
            // Any other non-5xx while HALF_OPEN should also close the probe
            // so it doesn't stay stuck at 0. Treat as success.
            recordSuccess(breakerName);
          }
        } else if (shouldRecordBreakerFailure(result.status)) {
          recordFailure(breakerName, { statusCode: result.status });
        }
      }

      // A request-scoped Claude failure (model-level 429, entitlement refusal,
      // transport error) belongs to this request. Rotating accounts or cooling
      // the credential down would evict a healthy connection.
      const claudeError = provider === "claude"
        ? classifyClaudeError(result.status, result.error, result.response?.headers)
        : null;
      if (claudeError?.requestScoped) return result.response;

      // Antigravity 409/429: refresh live quota to get exact resetAt before locking
      let quotaResetMs = null;
      let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
      if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
        quotaResetMs = await handleAntigravityQuotaError(
          connectionId, result.status, model,
          refreshedCredentials.accessToken, credentials.providerSpecificData
        );
        if (quotaResetMs) resetsAtMs = quotaResetMs;
      }

      // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
      // Do not persist a modelLock_* for this path.
      const shouldFallback = provider === "antigravity" && quotaResetMs
        ? true
        : (await markAccountUnavailable(connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

      if (shouldFallback) {
        log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
        excludeConnectionIds.add(connectionId);
        lastError = result.error;
        lastStatus = result.status;
        lastHeaders = upstreamResponseHeaders(result.response?.headers);
        continue;
      }

      return result.response;
    } catch (error) {
      // A client that left while we were waiting is not an account failure,
      // even when the abort surfaced as a throw from the response handler.
      // Release the slot (finally), resolve an outstanding probe, and answer
      // 499 without excluding or locking the account.
      if (request?.signal?.aborted) {
        log.warn("CHAT", `[${provider}/${model}] client disconnected during attempt`);
        if (breakerName && settleOutcome()) settleProbe(breakerName, "client disconnect");
        return errorResponse(CLIENT_ABORTED_STATUS, "Request aborted");
      }
      // RH4 (T1.1): handleChatCore has throw-capable call sites outside its
      // own try (translateRequest, createRequestLogger, and
      // pipeWithDisconnect's TypeError on a 204/205 body), and the quota /
      // account-lock bookkeeping below can throw on DB errors too. Without
      // this catch one bad account killed the whole fallback chain as a raw
      // HTML 500 from the route handler and left the HALF_OPEN probe
      // stranded with no outcome.
      const status = error?.statusCode ?? error?.status ?? null;
      const message = error?.message || String(error);
      log.error("CHAT", `[${provider}/${model}] Account ${credentials.connectionName} threw${status ? ` (${status})` : ""}: ${message}`);
      // Exactly one settle per request (shared latch with the callbacks).
      // A provider-classified status opens the breaker like the error-result
      // path; anything else is not the provider's fault (CLOSED-state rule)
      // but still must resolve an outstanding HALF_OPEN probe — settleProbe
      // is a no-op otherwise.
      if (breakerName && settleOutcome()) {
        if (shouldRecordBreakerFailure(status)) {
          recordFailure(breakerName, { statusCode: status });
        } else {
          settleProbe(breakerName, `account loop exception: ${message}`);
        }
      }
      // The pending counter is deliberately NOT touched here: whether the
      // +1 (chatCore.js:343) already happened depends on where chatCore
      // threw, and a blind compensating -1 would steal a live request's
      // credit (RM7). A straggler is bounded by usageRepo's PENDING_TIMEOUT.
      excludeConnectionIds.add(connectionId);
      capacityDeferred.delete(connectionId);
      lastError = message;
      lastStatus = status;
      continue;
    } finally {
      if (!holdSemaphore) releaseOnce();
    }
  }
}
