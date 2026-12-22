import { randomUUID } from "node:crypto";
import { detectFormat, getTargetFormat, resolveTransport } from "../services/provider.js";
import { translateRequest } from "../translator/index.js";
import { AntigravityInlineDataError } from "../translator/errors.js";
import { applyThinking, extractThinking, stripThinkingSuffix } from "../translator/concerns/thinkingUnified.js";
import { FORMATS } from "../translator/formats.js";
import { normalizeClaudePassthrough, anchorClaudeCache, addDefaultThinking } from "../translator/formats/claude.js";
import { createStreamController } from "../utils/streamHandler.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { withCredentialRefreshLock } from "../services/oauthCredentialManager.js";
import { createRequestLogger } from "../utils/requestLogger.js";
import { getModelTargetFormat, getModelSupportedFormats, getModelStrip, getModelUpstreamId, getModelType, PROVIDER_ID_TO_ALIAS } from "../config/providerModels.js";
import { PROVIDERS } from "../config/providers.js";
import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS, TOKEN_SAVER_HEADER, STREAM_FIRST_CHUNK_TIMEOUT_MS, stripInternalClientHeaders } from "../config/runtimeConfig.js";
import { ensureStreamReadiness } from "../utils/streamReadiness.js";
import { upstreamResponseHeaders } from "../utils/upstreamHeaders.js";
import { handleBypassRequest } from "../utils/bypassHandler.js";
import { trackPendingRequest, appendRequestLog, saveRequestDetail } from "@/lib/usageDb.js";
import { isProbeContext, recordProbeUpstreamError } from "../utils/probeContext.js";
import { triggerReactiveModelSync } from "@/lib/modelSync/reactive.js";
import * as streamModule from "../utils/stream.js";
import { getExecutor } from "../executors/index.js";
import { supportsGrokCliReasoningEffort } from "../config/grokCli.js";
import { buildRequestDetail, extractRequestConfig, attachUsageEventMeta } from "./chatCore/requestDetail.js";
import { handleForcedSSEToJson } from "./chatCore/sseToJsonHandler.js";
import { handleNonStreamingResponse } from "./chatCore/nonStreamingHandler.js";
import { handleStreamingResponse, buildOnStreamComplete } from "./chatCore/streamingHandler.js";
import { detectClientTool, isNativePassthrough } from "../utils/clientDetector.js";
import { shouldRouteResponsesCommentaryToReasoning } from "../translator/concerns/reasoning.js";
import { dedupeTools } from "../utils/toolDeduper.js";
import { takeRenamedToolNames } from "../utils/opencodeFingerprint.js";
import { injectCaveman } from "../rtk/caveman.js";
import { injectPonytail } from "../rtk/ponytail.js";
import { injectCustomPrompt } from "../rtk/customPrompt.js";
import { applyReaAllow } from "../translator/concerns/systemPrompt.js";
import { compressMessages, formatRtkLog } from "../rtk/index.js";
import { compressWithHeadroom, formatHeadroomLog, formatHeadroomSizeLog, isHeadroomPhantomSavings } from "../rtk/headroom.js";
import { compressWithPxpipe } from "../rtk/pxpipe.js";
import { getCapabilitiesForModel } from "../providers/capabilities.js";
import { applyProviderThinkingOverride } from "./chatCore/providerThinking.js";
import { applyPassthroughSuffixThinking } from "./chatCore/passthroughThinking.js";
import { clampOutputTokens } from "./chatCore/outputLimit.js";
import { stripUnsupportedModalities } from "../translator/concerns/modality.js";
import { isWebSearchSideQuery, extractSearchQuery } from "../providers/commandcodeWebSearch.js";
import { prefetchRemoteImages } from "../translator/concerns/prefetch.js";
import { defaultClaudeToolType, shouldDefaultClaudeToolType } from "../translator/concerns/toolCall.js";
import { resolveSessionId } from "../utils/sessionManager.js";
import { captureReasoning, prepareReasoningInput } from "../services/codexThinkingStore.js";
import {
  captureSignedTurns, cleanChatMessage, completeImportedToolHistory, isolateThinkingBlocks, prepareSignedTurns, reasoningScope,
} from "../services/thoughtSignatureStore.js";
import { captureClaudeThinking, prepareClaudeTurns } from "../services/claudeThinkingStore.js";

import { hasRepeatedTrailingToolCalls } from "../translator/concerns/toolCall.js";
import {
  TOOL_LOOP_BREAKER_MESSAGE,
  TOOL_LOOP_BREAKER_THRESHOLD,
} from "../config/appConstants.js";

/**
 * F27/RM7 — the stream.js flush settles the shared trackPendingRequest guard
 * (see open-sse/utils/stream.js beginPendingGuard/settlePendingGuard). Detect
 * it once; if an environment provides an older stream.js without the helpers,
 * fall back to direct trackPendingRequest calls (still single-decrement via the
 * per-request settle latch below). This is what keeps the +1 (executor dispatch)
 * and every −1 (translate failure, flush, disconnect, error, non-stream done)
 * paired exactly once per request.
 *
 * The lookup is wrapped because a namespace access on a partially-mocked
 * module (unit tests) THROWS for missing exports rather than yielding
 * undefined — treated as "helpers unavailable" exactly like an old stream.js.
 */
let pendingGuard = null;
try {
  if (
    typeof streamModule.beginPendingGuard === "function" &&
    typeof streamModule.settlePendingGuard === "function"
  ) {
    pendingGuard = streamModule;
  }
} catch {
  pendingGuard = null;
}

/**
 * Core chat handler - shared between SSE and Worker
 * @param {object} options.body - Request body
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {string} options.sourceFormatOverride - Override detected source format (e.g. "openai-responses")
 */
/** Remove private continuity fields a Responses→Chat translation left on messages (upstream rejects them). */
export function stripContinuityFields(body) {
  if (Array.isArray(body?.messages)) body.messages = body.messages.map(cleanChatMessage);
  return body;
}

// Non-standard nginx-style "client closed request" (same value chat.js uses).
const CLIENT_ABORTED_STATUS = 499;

// Sentinel for "the client left before we finished waiting".
const CLIENT_ABORTED = Symbol("client-aborted");

/**
 * An attempt that ended because the CLIENT left, not because the account
 * failed. chat.js uses `clientAborted` to release the slot without recording
 * an account lock or a breaker failure, and a combo stops dispatching members.
 */
function clientAbortResult(message = "Request aborted") {
  return { ...createErrorResult(CLIENT_ABORTED_STATUS, message), clientAborted: true };
}

/** Release a response body we are not going to read (best effort). */
function discardResponseBody(response) {
  try {
    response?.body?.cancel?.().catch?.(() => {});
  } catch {
    // already consumed or locked — nothing to release
  }
}

/**
 * Resolve `promise`, or the CLIENT_ABORTED sentinel as soon as `signal` aborts.
 * The abandoned promise keeps its handlers attached, so a later rejection is
 * never an unhandled rejection.
 */
function raceClientAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.resolve(CLIENT_ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(CLIENT_ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export async function handleChatCore({ body, modelInfo, credentials, accountChanged = false, log, onCredentialsRefreshed, onRequestSuccess, onDisconnect, onStreamError, onStreamComplete: onStreamCompleteCb, clientRawRequest, connectionId, userAgent, apiKey, ccFilterNaming, rtkEnabled, headroomEnabled, headroomUrl, headroomCompressUserMessages, headroomTimeoutMs, cavemanEnabled, cavemanLevel, ponytailEnabled, ponytailLevel, customPromptEnabled, customPrompt, customPromptPairs, reaAllowEnabled, pxpipeEnabled, pxpipeMinChars, pxpipeTimeoutMs, pxpipeTransform, onPxpipeEvent, sourceFormatOverride, providerThinking, providerOverrides, usageEventId, comboName, comboMember = null, comboAdapter = null, comboRequestId = null, clientSignal = null, skipUpstreamRetry = false, streamReadinessTimeoutMs = STREAM_FIRST_CHUNK_TIMEOUT_MS }) {
  const { provider, model } = modelInfo;
  const requestStartTime = Date.now();
  // Stable per-session color so all lines of one CLI conversation share a tag
  const sessionSeed = (() => {
    try {
      return resolveSessionId({ headers: clientRawRequest?.headers, body, connectionId, scope: provider });
    } catch {
      return connectionId || "";
    }
  })();
  const reqTag = log?.tagForSession ? log.tagForSession(sessionSeed) : (log?.nextTag ? log.nextTag() : "");

  // A client that is already gone must not consume an account attempt: answer
  // before translation, credential refresh, or dispatch. chat.js releases the
  // semaphore slot and records no account penalty on this result.
  if (clientSignal?.aborted) return clientAbortResult();

  const sourceFormat = sourceFormatOverride || detectFormat(body);

  // Check for bypass patterns (warmup, skip, cc naming)
  const bypassResponse = handleBypassRequest(body, model, userAgent, ccFilterNaming);
  if (bypassResponse) return bypassResponse;

  const alias = PROVIDER_ID_TO_ALIAS[provider] || provider;
  const modelTargetFormat = getModelTargetFormat(alias, model);
  // Multi-endpoint providers: pick transport matching sourceFormat → zero translation.
  // Per-model guard: only use the transport when the model declares support for that
  // sourceFormat — opencode-go models differ in endpoint support (kimi/glm only do
  // /chat/completions), so without this guard a claude-format request would wrongly
  // route kimi to /messages.
  const modelSupportedFormats = getModelSupportedFormats(alias, model);
  const runtimeTransport = resolveTransport(provider, sourceFormat);
  // Per-model guard: when a model declares supportedFormats, only use the
  // sourceFormat-matched transport if that format is declared (opencode-go models
  // differ — kimi/glm only do /chat/completions). Undeclared models keep the
  // upstream default (use the transport), preserving behavior for glm/deepseek/...
  // When the client's wire format is NOT among the model's supportedFormats, fall
  // back to the transport for the model's declared targetFormat so the URL always
  // matches the translated body. Without this, a Responses-only model (e.g. Muse
  // Spark: supportedFormats ["openai-responses"]) requested by an OpenAI client is
  // translated to the Responses body (`input`) yet POSTed to the default Chat
  // Completions URL, and upstream rejects it: "unknown parameter `input`".
  const modelTargetTransport = modelTargetFormat ? resolveTransport(provider, modelTargetFormat) : null;
  const useTransport = (!modelSupportedFormats || modelSupportedFormats.includes(sourceFormat))
    ? runtimeTransport
    : modelTargetTransport;
  // A source-format-matched endpoint keeps the request lossless. Prefer it
  // over a model-level targetFormat, which is only the fallback for clients
  // whose wire format has no supported transport (for example MiniMax-M3:
  // OpenAI clients should stay on /chat/completions; other clients can fall
  // back to its declared Claude target).
  const targetFormat = useTransport?.format || modelTargetFormat || getTargetFormat(provider, credentials);
  if (useTransport && credentials) credentials.runtimeTransport = useTransport;
  const stripList = getModelStrip(alias, model);

  // Provider-level thinking override (see chatCore/providerThinking.js)
  body = applyProviderThinkingOverride(body, providerThinking);

  const upstreamModel = modelInfo.upstreamModelId || getModelUpstreamId(alias, model, body);

  // Per-request opt-out: client can bypass all token savers via header
  const tokenSaverEnabled = clientRawRequest?.headers?.[TOKEN_SAVER_HEADER]?.toLowerCase() !== "off";

  // Cursor's translator rewrites tool_result into user text, so RTK must run on
  // the source body before translation; ditto the contents[] formats (gemini,
  // gemini-cli, antigravity), whose translated shape compressMessages cannot
  // traverse (it handles messages/input/conversationState tool shapes only), so
  // a post-translate pass there would silently compress nothing. Kiro joins
  // them for a subtler reason: its canonicalizer (kiroConversation.js) flattens
  // structured toolResults into plain user text whenever a pair has no matching
  // tools[] spec (reconcileToolPair drops the call and appends the result as
  // text), which deletes exactly the nodes compressKiroFormat would compress —
  // reachable with ordinary clients that send tool_calls without tools specs.
  // Every other pair translates the tool shapes 1:1 — keep the post-translate
  // pass there so those providers are untouched (and a retry never
  // re-compresses an already-compressed body).
  const PRE_TRANSLATE_RTK_FORMATS = new Set([
    FORMATS.CURSOR, FORMATS.GEMINI, FORMATS.GEMINI_CLI, FORMATS.ANTIGRAVITY, FORMATS.KIRO,
  ]);
  const preTranslateRtk = (provider === "cursor" || PRE_TRANSLATE_RTK_FORMATS.has(targetFormat))
    ? compressMessages(body, tokenSaverEnabled && rtkEnabled)
    : null;
  const preTranslateRtkLine = formatRtkLog(preTranslateRtk);
  if (preTranslateRtkLine) console.log(preTranslateRtkLine);

  const clientRequestedStreaming = body.stream === true || sourceFormat === FORMATS.ANTIGRAVITY || sourceFormat === FORMATS.GEMINI || sourceFormat === FORMATS.GEMINI_CLI;
  const providerRequiresStreaming = PROVIDERS[provider]?.forceStream === true;
  let stream = providerRequiresStreaming ? true : (body.stream !== false);

  // Image generation models require non-streaming (Google v1internal:generateContent)
  const modelType = getModelType(alias, model);
  const isImageGenModel = modelType === "imageGen" || /image|imagen|image-generation/i.test(model);
  if (isImageGenModel && (provider === "antigravity" || provider === "gemini-cli")) {
    stream = false;
  }

  // DeepSeek-TUI: interactive TUI panel sends stream:true and needs SSE.
  // Non-interactive mode (-p flag) sends without stream and can't parse SSE.
  // Only force non-streaming when client didn't explicitly request it.
  const detectedTool = detectClientTool(clientRawRequest?.headers || {}, body);
  if (detectedTool === "deepseek-tui" && body.stream !== true) stream = false;

  // Check client Accept header preference for non-streaming requests
  // This fixes AI SDK compatibility where clients send Accept: application/json
  const acceptHeader = clientRawRequest?.headers?.accept || "";
  const clientPrefersJson = acceptHeader.includes("application/json");
  const clientPrefersSSE = acceptHeader.includes("text/event-stream");
  if (clientPrefersJson && !clientPrefersSSE && body.stream !== true && !providerRequiresStreaming) {
    stream = false;
  }

  const reqLogger = await createRequestLogger(sourceFormat, targetFormat, model);
  if (clientRawRequest) reqLogger.logClientRawRequest(clientRawRequest.endpoint, clientRawRequest.body, clientRawRequest.headers);
  reqLogger.logRawRequest(body);
  log?.debug?.("FORMAT", `${sourceFormat} → ${targetFormat} | stream=${stream}`);

  // F27/RM7 — per-request pending accounting latch. beginPending() fires the +1
  // exactly once (at executor dispatch, the ONLY +1 in this flow); settlePending()
  // fires the −1 exactly once and is idempotent. Sites that used to decrement raw
  // (translate failure, onDisconnect, onError, non-stream trackDone, provider error)
  // now go through it, and stream.js flush settles the SAME guard (keyed on the
  // per-request reqLogger) so the flush-vs-disconnect double-decrement can't fire.
  // The translate-failure case is a strict no-op: the request never began, so the
  // old −1 there was stealing a live request's tally (T1.1 §M7).
  let pendingBegun = false;
  let pendingSettled = false;
  let pendingHandle = null;
  const beginPending = () => {
    if (pendingBegun) return;
    pendingBegun = true;
    pendingHandle = pendingGuard
      ? pendingGuard.beginPendingGuard(reqLogger, model, provider, connectionId)
      : trackPendingRequest(model, provider, connectionId, true);
  };
  const touchPending = () => pendingHandle?.touch?.();
  const settlePending = (error = false) => {
    if (pendingSettled) return;
    // Never-begun → never decrement. The lone +1 lives in beginPending(); a −1
    // without it zeroes a concurrent request on the same (connectionId, model)
    // and cancels usageRepo's 60 s safeguard timer.
    if (!pendingBegun) return;
    pendingSettled = true;
    if (pendingGuard) pendingGuard.settlePendingGuard(reqLogger, error);
    else if (pendingHandle?.finish) pendingHandle.finish(error);
    else trackPendingRequest(model, provider, connectionId, false, error);
  };
  const trackDone = (error = false) => settlePending(Boolean(error));

  // Native passthrough: CLI tool and provider are the same ecosystem
  // Skip all translation/normalization — only model and Bearer are swapped
  const clientTool = detectClientTool(clientRawRequest?.headers || {}, body);
  const passthrough = isNativePassthrough(clientTool, provider);
  const routeResponsesCommentaryToReasoning = shouldRouteResponsesCommentaryToReasoning({
    sourceFormat,
    clientTool,
    headers: clientRawRequest?.headers,
  });

  // Expose raw client headers to translators/executors for session-id resolution,
  // stripping internal 9Router control headers so they can never leak upstream.
  if (credentials) credentials.rawHeaders = stripInternalClientHeaders(clientRawRequest?.headers || {});

  // Auto-strip media blocks the model can't read (vision/audio/pdf) before translation.
  if (!passthrough) {
    const caps = getCapabilitiesForModel(provider, model);
    if (stripUnsupportedModalities(body, sourceFormat, caps)) {
      log?.debug?.("MODALITY", `stripped unsupported media for ${provider}/${model}`);
    }
    // Convert remote image URLs to base64 for targets that can't fetch URLs.
    try {
      const n = await prefetchRemoteImages(body, sourceFormat, targetFormat, { signal: undefined });
      if (n > 0) log?.debug?.("MODALITY", `prefetched ${n} remote image(s) for ${targetFormat}`);
    } catch (e) { log?.warn?.("MODALITY", `image prefetch failed: ${e.message}`); }
  }

  const reasoning = reasoningScope({ provider, model: stripThinkingSuffix(upstreamModel), connectionId, credentials,
    headers: clientRawRequest?.headers, body, apiKey, sourceFormat, targetFormat, accountChanged });
  // Probe streams can outlive the async context the cache itself checks.
  if (isProbeContext()) Object.assign(reasoning, { capture: false, replay: false, trackIssuer: false });
  const claudeBinding = reasoning.policy.adapter === "claude" && reasoning.capture ? reasoning : null;
  body = isolateThinkingBlocks(body, reasoning);
  let translatedBody;
  let toolNameMap;
  let customToolNames;
  if (passthrough) {
    log?.debug?.("PASSTHROUGH", `${clientTool} → ${provider} | native lossless`);
    translatedBody = { ...body, model: stripThinkingSuffix(upstreamModel) };
    applyPassthroughSuffixThinking(translatedBody, { sourceFormat, upstreamModel, provider });
    // Normalize newer Cowork/CC beta shapes (adaptive thinking, mid-conversation system) the API rejects
    if (clientTool === "claude") normalizeClaudePassthrough(translatedBody, translatedBody.model, provider, claudeBinding);
  } else {
    try {
      translatedBody = translateRequest(sourceFormat, targetFormat, upstreamModel, body, stream, credentials, provider, reqLogger, stripList, connectionId, clientTool, claudeBinding);
    } catch (error) {
      if (error instanceof AntigravityInlineDataError) return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message);
      throw error;
    }
    if (!translatedBody) {
      // F27/RM7 (T1.1 §M7): this path used to fire a raw −1/error while the request's
      // +1 had not happened yet — stealing a live request's tally on the same
      // (connectionId, model). Nothing is pending for this request: settle is a
      // guarded no-op, and the 400 below carries the failure signal instead.
      settlePending(true);
      return createErrorResult(HTTP_STATUS.BAD_REQUEST, `Failed to translate request for ${sourceFormat} → ${targetFormat}`);
    }
    toolNameMap = translatedBody._toolNameMap;
    delete translatedBody._toolNameMap;
    customToolNames = translatedBody._customToolNames;
    delete translatedBody._customToolNames;
    translatedBody.model = stripThinkingSuffix(upstreamModel);
  }
  if (Array.isArray(body.input) || sourceFormat === FORMATS.OPENAI_RESPONSES) stripContinuityFields(translatedBody);
  clampOutputTokens(translatedBody, provider, stripThinkingSuffix(upstreamModel));

  // Antigravity/Gemini can keep emitting the same tool call even after the
  // client has returned identical no-progress results. The request translator
  // marks the turn as NONE, but the provider executor may rebuild toolConfig.
  // Enforce the circuit breaker at the final dispatch boundary by removing
  // declarations for exactly one turn. The full history remains intact, so
  // the model can summarize the accumulated tool results as text.
  if (
    provider === FORMATS.ANTIGRAVITY
    && hasRepeatedTrailingToolCalls(body, TOOL_LOOP_BREAKER_THRESHOLD)
  ) {
    const outbound = translatedBody.request || translatedBody;
    delete outbound.tools;
    delete outbound.toolConfig;
    const nudge = { text: TOOL_LOOP_BREAKER_MESSAGE };
    const lastContent = Array.isArray(outbound.contents) ? outbound.contents.at(-1) : null;
    if (lastContent?.role === "user" && Array.isArray(lastContent.parts)) {
      lastContent.parts.push(nudge);
    } else {
      outbound.contents ??= [];
      outbound.contents.push({ role: "user", parts: [nudge] });
    }
    log?.warn?.(
      "TOOL_LOOP",
      `removed tool declarations after ${TOOL_LOOP_BREAKER_THRESHOLD} identical consecutive calls`
    );
  }

  // Tool normalization: MCP-equivalent built-in dedup (Claude clients) + same-name
  // dedup for DeepSeek models (upstream rejects duplicate tool names on all endpoints).
  if (Array.isArray(translatedBody.tools)) {
    const { tools: deduped, stripped } = dedupeTools(translatedBody.tools, { clientTool, model, messages: translatedBody.messages });
    if (stripped.length > 0) {
      translatedBody.tools = deduped;
      log?.debug?.("TOOLDEDUP", `stripped ${stripped.length}: ${stripped.slice(0, 3).join(", ")}${stripped.length > 3 ? "..." : ""}`);
    }
  }

  // Token savers: applied at the final body just before dispatch
  // Covers both passthrough (source shape) and translated (target shape) flows
  const finalFormat = passthrough ? sourceFormat : targetFormat;

  // Request line: one correlated summary (fmt + thinking + counts + account)
  if (log?.line) {
    const clientModel = clientRawRequest?.body?.model || `${provider}/${model}`;
    const msgN = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || body.messages?.length || body.input?.length || 0;
    const toolN = translatedBody.tools?.length || body.tools?.length || 0;
    const fmtStr = passthrough ? `FMT: ${sourceFormat} (passthrough)` : `FMT: ${sourceFormat}→${targetFormat}`;
    const showThinking = provider !== "grok-cli" || supportsGrokCliReasoningEffort(model);
    const think = showThinking ? log.fmtThink?.(extractThinking(translatedBody)) : null;
    const acc = credentials?.connectionName || credentials?.connectionId?.slice(0, 8) || "-";
    const parts = [
      `POST ${clientModel} → ${provider}/${model}`,
      fmtStr,
      stream ? "STREAM" : "JSON",
      `${msgN} MSG`,
    ];
    if (toolN) parts.push(`${toolN} TOOL`);
    if (think) parts.push(`THINK:${think}`);
    parts.push(`ACC:${acc}`);
    log.line(reqTag, "▶", parts.join(" · "));
  }

  // TTS models don't support tool messages/function calling
  if (getModelType(alias, model) === "tts" && translatedBody.messages) {
    translatedBody.messages = translatedBody.messages.filter(msg => msg.role !== "tool");
    delete translatedBody.tools;
  }

  // Claude tool schema requires `type` to be explicitly set; strict gateways (e.g., MiniMax)
  // reject legacy payloads that omit it with HTTP 400. Default to "custom" when missing.
  // Provider-scoped via quirks (shouldDefaultClaudeToolType): only gateways that declare
  // requireClaudeToolType get the explicit type. Applying it unconditionally breaks
  // Claude-format endpoints that only accept the legacy typeless tool shape — DeepSeek's
  // Anthropic-compatible endpoint 400s with "unknown variant `custom`" (#3905).
  if (shouldDefaultClaudeToolType(provider, finalFormat, translatedBody.tools, PROVIDERS)) {
    translatedBody.tools = defaultClaudeToolType(translatedBody.tools);
  }

  // RTK: compress tool_result content. Skipped when already done pre-translate.
  const rtkStats = preTranslateRtk || compressMessages(translatedBody, tokenSaverEnabled && rtkEnabled);
  // Observability parity with the pre-translate pass: emit the same
  // content-free "[RTK] saved …" summary (counts + filter names only, never
  // payload text) when compression happened post-translate. Without this the
  // only trace was the RTK:<hits> counter on the ⚙ line, and stdout-based
  // consumers (e2e log assertions, operators tailing the server) saw nothing.
  if (!preTranslateRtk) {
    const postTranslateRtkLine = formatRtkLog(rtkStats);
    if (postTranslateRtkLine) console.log(postTranslateRtkLine);
  }

  // Headroom: optional external proxy compression; fail open if proxy is absent.
  const headroomDiagnostics = {};
  const headroomStats = await compressWithHeadroom(translatedBody, { enabled: tokenSaverEnabled && headroomEnabled, url: headroomUrl, model: upstreamModel, format: finalFormat, compressUserMessages: headroomCompressUserMessages, timeoutMs: headroomTimeoutMs, diagnostics: headroomDiagnostics });
  const headroomLine = formatHeadroomLog(headroomStats);
  const headroomSizeLine = formatHeadroomSizeLog(headroomDiagnostics);
  if (headroomLine) {
    log?.info?.("HEADROOM", `${headroomLine}${headroomSizeLine ? ` | ${headroomSizeLine}` : ""}`);
    if (isHeadroomPhantomSavings(headroomStats, headroomDiagnostics)) {
      log?.warn?.("HEADROOM", `reported token delta, but messages and outbound JSON shrank <5% | ${formatHeadroomSizeLog(headroomDiagnostics)}`);
    }
  } else if (tokenSaverEnabled && headroomEnabled) log?.warn?.("HEADROOM", `skipped: ${headroomDiagnostics.reason || "compression unavailable"}${headroomDiagnostics.endpoint ? ` (${headroomDiagnostics.endpoint})` : ""}`);

  // Token-saver flags accumulator for the single "⚙" log line below.
  const xf = [];

  if (rtkStats?.hits?.length) xf.push(`RTK:${rtkStats.hits.length}`);

  // REA allow: strip built-in security-policy paragraphs, then inject REA guidance for every client.
  if (tokenSaverEnabled && reaAllowEnabled && applyReaAllow(translatedBody, finalFormat)) {
    xf.push("REAALLOW");
  }

  // Caveman: inject terse-style system prompt
  if (tokenSaverEnabled && cavemanEnabled && cavemanLevel) {
    injectCaveman(translatedBody, finalFormat, cavemanLevel);
    xf.push(`CAVEMAN:${cavemanLevel}`);
  }

  // Ponytail: inject lazy-senior-dev system prompt
  if (tokenSaverEnabled && ponytailEnabled && ponytailLevel) {
    injectPonytail(translatedBody, finalFormat, ponytailLevel);
    xf.push(`PONYTAIL:${ponytailLevel}`);
  }

  // Keep examples out of the original request, session detection and compression.
  if (customPromptEnabled) {
    const pairs = body.previous_response_id || body.conversation ? null : customPromptPairs;
    const originalInput = translatedBody.input;
    if (injectCustomPrompt(translatedBody, finalFormat, customPrompt, pairs)) {
      xf.push(`CUSTOMPROMPT:${customPrompt?.trim().length || 0}c${pairs?.length ? `+${pairs.length}pairs` : ""}`);
      // Codex derives its cache key from the first assistant turn unless given the original session.
      if (provider === "codex" && pairs?.length && originalInput !== translatedBody.input &&
          !translatedBody.prompt_cache_key && sessionSeed && sessionSeed !== connectionId) {
        translatedBody.prompt_cache_key = sessionSeed;
      }
    }
  }

  // PXPIPE: image bulky context (Claude-format bodies only), last saver before dispatch
  let pxpipeSummary = null;
  if (pxpipeEnabled) {
    const pxpipeResult = await compressWithPxpipe(translatedBody, {
      enabled: true, format: finalFormat, model: upstreamModel,
      minChars: pxpipeMinChars, timeoutMs: pxpipeTimeoutMs, transform: pxpipeTransform,
    });
    pxpipeSummary = pxpipeResult.summary;
    if (pxpipeResult.body) translatedBody = pxpipeResult.body;
    if (pxpipeSummary?.applied) xf.push(`PXPIPE:${pxpipeSummary.imageCount}img`);
    try { onPxpipeEvent?.({ provider, model, ...pxpipeSummary }); } catch { /* stats must not break requests */ }
  }

  if (xf.length && log?.line) log.line(reqTag, "⚙", xf.join(" · "));

  // Pin cache breakpoints to the final body — every saver above can reshape
  // system/tools/messages, and a stale anchor costs a full prefix rewrite.
  if (passthrough && clientTool === "claude") anchorClaudeCache(translatedBody);

  // Claude Code sends web_search_20250305 as a standalone /v1/messages side-query;
  // route it through Command Code's /alpha/web-search quota instead of /alpha/generate.
  if (provider === "commandcode" && sourceFormat === FORMATS.CLAUDE) {
    const wsTool = isWebSearchSideQuery(body);
    if (wsTool) {
      translatedBody = {
        ...translatedBody,
        _commandCodeWebSearch: {
          query: extractSearchQuery(body?.messages),
          model: body?.model || model,
          allowedDomains: wsTool.allowed_domains,
          blockedDomains: wsTool.blocked_domains,
          stream: clientRequestedStreaming,
        },
      };
    }
  }
  // Restore after prompt and tool transforms so changed history cannot match an old turn.
  if (!reasoning.codex && reasoning.policy.adapter === "responses" && Array.isArray(translatedBody.input)) {
    translatedBody = { ...translatedBody, input: prepareReasoningInput(translatedBody.input, reasoning, translatedBody) };
  } else if (claudeBinding) {
    prepareClaudeTurns(translatedBody, claudeBinding);
  } else if (!isImageGenModel) {
    prepareSignedTurns(translatedBody, reasoning);
    completeImportedToolHistory(translatedBody, reasoning);
  }
  if (targetFormat === FORMATS.CLAUDE) addDefaultThinking(translatedBody, provider, reasoning.policy);

  const executor = getExecutor(provider);
  beginPending();
  appendRequestLog({ model, provider, connectionId, status: "PENDING" }).catch(() => { });

  const msgCount = translatedBody.messages?.length || translatedBody.input?.length || translatedBody.contents?.length || translatedBody.request?.contents?.length || 0;
  log?.debug?.("REQUEST", `${provider.toUpperCase()} | ${model} | ${msgCount} msgs`);

  const streamController = createStreamController({
    onDisconnect: (reason) => {
      settlePending();
      if (onDisconnect) onDisconnect(reason);
    },
    onError: (error) => {
      settlePending(!clientSignal?.aborted);
      // A stream that dies after the first byte is an UPSTREAM failure, not a
      // client close: chat.js counts it toward the breaker and labels it as
      // such. Only an error caused by the client's own abort keeps the
      // disconnect path (release the slot, no penalty).
      if (clientSignal?.aborted || !onStreamError) {
        if (onDisconnect) onDisconnect(error);
      } else {
        onStreamError(error);
      }
    },
    onFinish: (isError = false) => settlePending(Boolean(isError) && !clientSignal?.aborted),
    onActivity: touchPending,
    log, provider, model, reqTag
  });

  // The executor's signal is the stream controller's (stall watchdog, response
  // body cancel) merged with the client's request signal, so a client that
  // disconnects aborts the in-flight upstream fetch even before the first byte.
  const executorSignal = clientSignal
    ? AbortSignal.any([streamController.signal, clientSignal])
    : streamController.signal;

  const proxyOptions = {
    connectionProxyEnabled: credentials?.providerSpecificData?.connectionProxyEnabled === true,
    connectionProxyUrl: credentials?.providerSpecificData?.connectionProxyUrl || "",
    connectionNoProxy: credentials?.providerSpecificData?.connectionNoProxy || "",
    vercelRelayUrl: credentials?.providerSpecificData?.vercelRelayUrl || "",
    // Strict pools must never silently fall back to a direct connection —
    // honored on the Cursor AgentService h2 path and in proxyFetch (#4333).
    proxyPoolId: credentials?.providerSpecificData?.connectionProxyPoolId || null,
    strictProxy: credentials?.providerSpecificData?.strictProxy === true,
  };

  if (proxyOptions.vercelRelayUrl) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | vercel-relay=${proxyOptions.vercelRelayUrl}`);
  } else if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionProxyUrl) {
    let maskedProxyUrl = proxyOptions.connectionProxyUrl;
    try {
      const parsed = new URL(proxyOptions.connectionProxyUrl);
      const host = parsed.hostname || "";
      const port = parsed.port ? `:${parsed.port}` : "";
      const protocol = parsed.protocol || "http:";
      maskedProxyUrl = `${protocol}//${host}${port}`;
    } catch {
      // Keep raw if URL parsing fails
    }

    const poolId = credentials?.providerSpecificData?.connectionProxyPoolId || "none";
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.info?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | pool=${poolId} | url=${maskedProxyUrl}`);
  }

  if (proxyOptions.connectionProxyEnabled && proxyOptions.connectionNoProxy) {
    const connectionName = credentials?.connectionName || credentials?.connectionId || "unknown";
    log?.debug?.("PROXY", `${provider.toUpperCase()} | ${model} | conn=${connectionName} | no_proxy=${proxyOptions.connectionNoProxy}`);
  }
  // Execute request
  let providerResponse, providerUrl, providerHeaders, finalBody;
  // Most executors return their registry format. Cursor AgentService is an
  // exception: it is decoded by the executor into OpenAI-compatible output.
  let providerResponseFormat = targetFormat;
  try {
    const result = await executor.execute({
      model,
      body: translatedBody,
      stream,
      clientRequestedStreaming,
      credentials,
      providerSessionId: sessionSeed,
      ...(reasoning?.codex && { reasoningScope: reasoning }),
      ...(claudeBinding && { claudeBinding }),
      clientTool,
      signal: executorSignal,
      log,
      proxyOptions,
      providerOverrides,
      skipUpstreamRetry,
    });
    providerResponse = result.response;
    providerUrl = result.url;
    providerHeaders = result.headers;
    finalBody = result.transformedBody;
    providerResponseFormat = result.responseFormat || targetFormat;
    const renamedToolNames = takeRenamedToolNames(translatedBody);
    if (renamedToolNames?.size) {
      toolNameMap = new Map([...(toolNameMap || []), ...renamedToolNames]);
    }
    reqLogger.logTargetRequest(providerUrl, providerHeaders, finalBody);
  } catch (error) {
    // Keyed on the client signal, not error.name: an abort with a custom
    // reason rejects with an "Error" (see executors/base.js).
    const abortedByClient = clientSignal?.aborted === true;
    const isConnectTimeout = /fetch connect timeout/i.test(error?.message || "");
    const mappedStatus = abortedByClient
      ? CLIENT_ABORTED_STATUS
      : (error?.name === "AbortError" ? (isConnectTimeout ? HTTP_STATUS.REQUEST_TIMEOUT : CLIENT_ABORTED_STATUS) : HTTP_STATUS.BAD_GATEWAY);
    settlePending(true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${mappedStatus}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: translatedBody || null,
      response: { error: error.message || String(error), status: mappedStatus, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    if (abortedByClient) return clientAbortResult();
    if (error?.name === "AbortError") {
      streamController.handleError(error);
      if (isConnectTimeout) return createErrorResult(HTTP_STATUS.REQUEST_TIMEOUT, "Upstream connect timeout");
      return createErrorResult(CLIENT_ABORTED_STATUS, "Request aborted");
    }
    recordProbeUpstreamError({ status: mappedStatus, code: null, message: error?.message || String(error), local: true });
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    if (log?.errorLine) {
      if (isProbeContext()) {
        log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms`);
      } else {
        log.errorLine(reqTag, "✗", `ERROR 502 · ${provider}/${model} · ${Date.now() - requestStartTime}ms\n    ${errMsg}${error.stack ? `\n    ${error.stack}` : ""}`);
      }
    }
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 - try token refresh (skip for noAuth providers, and for
  // credentials the executor cannot refresh — e.g. a plain API key, where the
  // retry ladder only delays the fallback). Executors without the capability
  // check keep the historical always-try behaviour.
  if (!isProbeContext() && !executor.noAuth && executor.canRefreshCredentials?.(credentials) !== false && (providerResponse.status === HTTP_STATUS.UNAUTHORIZED || providerResponse.status === HTTP_STATUS.FORBIDDEN)) {
    try {
      // F26/RH3: route the reactive refresh through the same single-flight
      // lock the proactive path uses (key = provider:connectionId), so N
      // concurrent 401s for one credential share ONE refresh instead of each
      // running its own refreshWithRetry (up to N×3 POSTs replaying a rotating
      // RT — T1.1 §H3). The lock is re-entrant, so executors that self-lock
      // internally (e.g. grok-cli → refreshProviderCredentials) are safe.
      //
      // Mutate credentials after each successful refresh: rotating refresh_token
      // providers (xAI/grok-cli) issue a new RT on every refresh; without this,
      // refreshWithRetry's 2nd/3rd attempt reuses the already-consumed RT →
      // invalid_grant → auth_failed retryable=false.
      const newCredentials = await withCredentialRefreshLock(provider, credentials, () =>
        refreshWithRetry(async () => {
          const result = await executor.refreshCredentials(credentials, log);
          if (result?.refreshToken && result.refreshToken !== credentials.refreshToken) {
            if (result.accessToken) credentials.accessToken = result.accessToken;
            credentials.refreshToken = result.refreshToken;
          }
          return result;
        }, 3, log)
      );
      if (newCredentials?.accessToken || newCredentials?.copilotToken) {
        if (log?.line) log.line(reqTag, "🔑", `TOKEN REFRESHED · ${provider}/${model}`);
        Object.assign(credentials, newCredentials);
        if (onCredentialsRefreshed) {
          // F27/RM5: the second arg carries WHICH model this request was for, so
          // the persistence callback can scope the activation-driven modelLock_*
          // reset (connectionsRepo updateProviderConnection(id, patch,
          // { modelLockScope })) instead of unlocking every other model of the
          // account on an unrelated 401 refresh. Single-arg callbacks (current
          // chat.js) ignore it — behavior-preserving.
          try { await onCredentialsRefreshed(newCredentials, { model }); } catch (e) { log?.warn?.("TOKEN", `onCredentialsRefreshed failed: ${e.message}`); }
        }
        try {
          const retryResult = await executor.execute({
            model,
            body: translatedBody,
            stream,
            clientRequestedStreaming,
            credentials,
            providerSessionId: sessionSeed,
            ...(reasoning?.codex && { reasoningScope: reasoning }),
            ...(claudeBinding && { claudeBinding }),
            clientTool,
            signal: executorSignal,
            log,
            proxyOptions,
            providerOverrides,
            skipUpstreamRetry,
          });
          // Adopt the retry's response whatever its status: the refresh
          // succeeded, so the original 401/403 is stale. Keeping it when the
          // retry was not ok classified the account by the OLD status — a 503
          // after a successful refresh locked the account as an auth failure —
          // and lost the retry's status/body/headers.
          discardResponseBody(providerResponse);
          providerResponse = retryResult.response;
          providerUrl = retryResult.url;
          providerResponseFormat = retryResult.responseFormat || targetFormat;
        } catch { log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`); }
      } else {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
      }
    } catch (e) {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh threw: ${e.message}`);
    }
  }

  // Record + report one failed upstream attempt and build the error result the
  // account / combo loop above falls back on.
  const failUpstream = (statusCode, message, resetsAtMs, headers) => {
    settlePending(true);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${statusCode}` }).catch(() => { });
    saveRequestDetail(buildRequestDetail({
      provider, model, connectionId,
      latency: { ttft: 0, total: Date.now() - requestStartTime },
      tokens: { prompt_tokens: 0, completion_tokens: 0 },
      request: extractRequestConfig(body, stream),
      providerRequest: finalBody || translatedBody || null,
      response: { error: message, status: statusCode, thinking: null },
      pxpipe: pxpipeSummary,
      status: "error"
    })).catch(() => { });

    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    if (log?.errorLine) {
      if (isProbeContext()) {
        log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms`);
      } else {
        const urlStr = providerUrl ? `\n    URL: ${providerUrl}` : "";
        log.errorLine(reqTag, "✗", `ERROR ${statusCode} · ${provider}/${model} · ${Date.now() - requestStartTime}ms${urlStr}\n    ${errMsg}`);
      }
    }
    reqLogger.logError(new Error(message), finalBody || translatedBody);
    return createErrorResult(statusCode, errMsg, resetsAtMs, headers);
  };

  // Provider returned error
  if (!providerResponse.ok) {
    const { statusCode, message, resetsAtMs } = await parseUpstreamError(providerResponse, executor)
      .finally(() => settlePending(true));
    // T3.2/RB: upstream 404 == model_not_found (config/errorConfig.js maps the
    // status; this block only ever sees the provider's own response, never a
    // local-route 404). The account may have gained/lost this model since the
    // last catalog sync, so kick off a fire-and-forget automatic resync for
    // THIS connection (cooldown/dedupe/kill-switch live in the trigger). Not
    // awaited: the original error below propagates exactly as before — the
    // failing request is never retried or delayed by this hook.
    if (!isProbeContext() && statusCode === HTTP_STATUS.NOT_FOUND) {
      triggerReactiveModelSync({ connectionId, provider, model }, { log });
    }
    // Upstream (v0.5.91): pass the provider's rate-limit headers through to the client.
    return failUpstream(statusCode, message, resetsAtMs, upstreamResponseHeaders(providerResponse.headers));
  }

  // Claude OAuth and Codex observe their own responses after handling provider-specific retries.
  if ((reasoning.capture || reasoning.trackIssuer) && !reasoning.policy.captureInExecutor && providerResponseFormat === targetFormat) {
    if (reasoning.policy.adapter === "responses") providerResponse = captureReasoning(providerResponse, reasoning);
    else if (claudeBinding) providerResponse = captureClaudeThinking(providerResponse, claudeBinding);
    else providerResponse = captureSignedTurns(providerResponse, reasoning);
  }
  const attemptUsageEventId = usageEventId || randomUUID();
  // Combo attribution (D13/CB2): this is the only scope that holds the event id
  // AND the resolved member, and the three writers below receive just the id.
  // Attaching here keeps their signatures untouched. No-op for non-combo calls.
  if (comboName) {
    // Member identity: the CONFIGURED combo member string threaded in by
    // chat.js (comboMember) — the same string failure lines store — falling
    // back to the resolved `${provider}/${model}` for callers that know only
    // the resolved route (media cores, direct calls). `adapter`/`requestId`
    // ride along only when this attempt carries them.
    const successMeta = { combo: comboName, member: comboMember || `${provider}/${model}` };
    if (comboAdapter) successMeta.adapter = comboAdapter;
    if (comboRequestId) successMeta.requestId = comboRequestId;
    attachUsageEventMeta(attemptUsageEventId, successMeta);
  }
  const sharedCtx = { provider, model, body, stream, translatedBody, finalBody, requestStartTime, connectionId, apiKey, clientRawRequest, onRequestSuccess, pxpipe: pxpipeSummary, reqTag, log, usageEventId: attemptUsageEventId, clientTool, routeResponsesCommentaryToReasoning };
  const appendLog = (extra) => appendRequestLog({ model, provider, connectionId, ...extra }).catch(() => { });
  touchPending();

  // Provider forced streaming but client wants JSON. The Responses wire always
  // streams upstream (openaiToOpenAIResponsesRequest pins stream:true), so a
  // non-stream OpenAI/native client behind a Responses upstream must also take
  // this path — handleForcedSSEToJson returns null when the body is not SSE.
  if (!clientRequestedStreaming && (providerRequiresStreaming || providerResponseFormat === FORMATS.OPENAI_RESPONSES)) {
    const result = await handleForcedSSEToJson({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, customToolNames, toolNameMap, trackDone, appendLog });
    if (result) { streamController.handleComplete(); return result; }
  }

  // True non-streaming response (or a forced-stream provider that returned JSON directly)
  if (!stream || !clientRequestedStreaming) {
    const result = await handleNonStreamingResponse({ ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, reqLogger, toolNameMap, customToolNames, trackDone, appendLog });
    streamController.handleComplete();
    return result;
  }

  // Hold the stream back until it produces real output: a 200 that turns out
  // empty, carries only an error, or goes silent is still a failed attempt the
  // account / combo loop can fall back on — but only while no byte has reached
  // the client. Budget: short for a combo member with a next member to try,
  // the first-chunk timeout otherwise. Non-SSE bodies pass through untouched.
  const readiness = await raceClientAbort(
    ensureStreamReadiness(providerResponse, { timeoutMs: streamReadinessTimeoutMs }),
    clientSignal,
  );
  if (readiness === CLIENT_ABORTED) {
    // The client left while we were still waiting for the first byte: the
    // upstream fetch was aborted through executorSignal, no account penalty is
    // recorded, and the account loop releases its slot.
    settlePending(true);
    discardResponseBody(providerResponse);
    appendRequestLog({ model, provider, connectionId, status: `FAILED ${CLIENT_ABORTED_STATUS}` }).catch(() => { });
    return clientAbortResult();
  }
  if (!readiness.ok) return failUpstream(readiness.status, readiness.message);
  providerResponse = readiness.response;

  // Streaming response
  // Enhanced: also notify onStreamCompleteCb (account resilience / semaphore release).
  // Official: forward credentials so streaming handlers can persist session-scoped state
  // (e.g. Gemini thoughtSignature).
  const { onStreamComplete: usageOnStreamComplete, streamDetailId } = buildOnStreamComplete({ ...sharedCtx });
  const onStreamComplete = (contentObj, usage, ttftAt) => {
    usageOnStreamComplete(contentObj, usage, ttftAt);
    onStreamCompleteCb?.(contentObj, usage, ttftAt);
  };
  try {
    return await handleStreamingResponse({
      ...sharedCtx, providerResponse, sourceFormat, targetFormat: providerResponseFormat, userAgent,
      reqLogger, toolNameMap, customToolNames, streamController, streamDetailId, credentials,
      onStreamComplete, onTerminal: trackDone,
    });
  } catch (error) {
    settlePending(true);
    throw error;
  }
}

export function isTokenExpiringSoon(expiresAt, bufferMs = 5 * 60 * 1000) {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - Date.now() < bufferMs;
}
