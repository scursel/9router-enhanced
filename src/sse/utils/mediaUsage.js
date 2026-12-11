/**
 * Usage accounting for the NON-chat modalities (images, videos, tts, stt,
 * search, web fetch) — audit T1.8 F4.
 *
 * Chat persists through open-sse/handlers/chatCore/requestDetail.js
 * (`saveUsageStats` → `saveRequestUsage`); embeddings had its own inline call.
 * Every other modality used to write nothing at all, so paid upstream
 * consumption (images, video jobs, speech, transcription, search queries)
 * was invisible to usageDb, /api/usage/* and the dashboard.
 *
 * This module is the shared recorder those handlers call. It reuses the
 * existing persistence API and event shape verbatim — cost is NOT passed
 * because `persistUsageEvent` derives it through
 * getPricingForModel(provider, model) (src/lib/db/repos/usageRepo.js), so any
 * pricing the repo already knows is applied automatically.
 *
 * Token policy:
 *  - real upstream usage wins whenever the response exposes it;
 *  - otherwise the request-side TEXT tokens are estimated at the same ~4
 *    chars/token convention as open-sse/utils/usageTracking.js
 *    estimateInputTokens();
 *  - an event with nothing countable is skipped rather than written as zeros
 *    (same rule saveUsageStats follows for chat).
 *
 * Accounting is FAIL-OPEN: every path here swallows its own errors. A broken
 * recorder must never change or break the response a client receives.
 */
import { randomUUID } from "node:crypto";
import { saveRequestUsage } from "@/lib/usageDb.js";

// Rough average across tokenizers — same constant the chat estimator uses.
const CHARS_PER_TOKEN = 4;
// Above this, the JSON body is not parsed (a 4 MB base64 image payload would
// cost more than the accounting is worth); the usage member is sliced out
// textually instead.
const JSON_PARSE_MAX_CHARS = 1024 * 1024;

/** Estimate TEXT tokens from a string. Non-text input (bytes, null) → 0. */
export function estimateTextTokens(text) {
  if (typeof text !== "string" || !text.length) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Normalize the usage shapes upstreams actually send (OpenAI
 * prompt/completion, OpenAI images/Responses input/output, Claude-style) into
 * the canonical storage pair. Returns null when nothing countable is present.
 */
export function canonicalTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens);
  const completion = Number(usage.completion_tokens ?? usage.output_tokens);
  const promptTokens = Number.isFinite(prompt) && prompt > 0 ? prompt : 0;
  const completionTokens = Number.isFinite(completion) && completion > 0 ? completion : 0;
  if (!promptTokens && !completionTokens) return null;
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens };
}

/**
 * Gemini's `usageMetadata` → the canonical storage pair. `thoughtsTokenCount`
 * is billed as output and is not part of `candidatesTokenCount`, so it is added
 * to the output side; `totalTokenCount` is only used when the split is missing.
 * Returns null when the provider reported nothing countable.
 */
export function geminiUsageToTokens(usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== "object") return null;
  const count = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const promptTokens = count(usageMetadata.promptTokenCount);
  const output = count(usageMetadata.candidatesTokenCount) + count(usageMetadata.thoughtsTokenCount);
  const completionTokens = output || Math.max(0, count(usageMetadata.totalTokenCount) - promptTokens);
  if (!promptTokens && !completionTokens) return null;
  return { prompt_tokens: promptTokens, completion_tokens: completionTokens };
}

/** Slice the JSON object that starts at `start` (index of its `{`), string-aware. */
function sliceJsonObject(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Slice one JSON object member out of a body WITHOUT parsing the whole body
 * (image/audio responses carry MBs of base64 next to it). Used as the
 * large-payload fallback of readUpstreamTokens.
 */
function jsonMember(text, name) {
  if (!text) return null;
  const keyAt = text.search(new RegExp(`"${name}"\\s*:\\s*\\{`));
  if (keyAt < 0) return null;
  const braceAt = text.indexOf("{", keyAt);
  const slice = sliceJsonObject(text, braceAt);
  if (!slice) return null;
  try {
    return JSON.parse(slice);
  } catch {
    return null;
  }
}

/**
 * The token-carrying members a provider may report, sliced without parsing the
 * launch payload: `usage` (OpenAI shape) and `usageMetadata` (Gemini shape).
 * Returning both lets the caller's own mapper read whichever it knows, so a
 * provider that reports counts inside a multi-MB audio answer is still counted.
 */
function usageMembersFromJsonText(text) {
  return {
    usage: jsonMember(text, "usage"),
    usageMetadata: jsonMember(text, "usageMetadata"),
  };
}

/**
 * Clone a still-unread JSON response and pull tokens out of its payload.
 *
 * The clone MUST be taken synchronously (before the caller hands the response
 * on, e.g. when a wrapper rebuilds the Response around `response.body`), so
 * this is called first and only its result is awaited. Non-JSON responses
 * (binary audio/images, SSE streams) are skipped: reading those would tee a
 * live stream for no gain.
 *
 * @param {Response} response
 * @param {(payload: any) => object|null} [fromPayload] extracts canonical tokens
 *        from the parsed body; defaults to the OpenAI `usage` member.
 * @returns {Promise<object|null>} canonical tokens, or null
 */
export function readUpstreamTokens(response, fromPayload = (payload) => canonicalTokens(payload?.usage)) {
  let clone;
  try {
    const contentType = response?.headers?.get?.("content-type") || "";
    if (!response?.clone || !contentType.includes("json")) return Promise.resolve(null);
    clone = response.clone();
  } catch {
    return Promise.resolve(null);
  }
  return clone
    .text()
    .then((text) => {
      const raw = text || "";
      let payload = null;
      if (raw.length <= JSON_PARSE_MAX_CHARS) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = null;
        }
      }
      if (payload && typeof payload === "object") return fromPayload(payload);
      // Body too big (or unparseable) for a full parse: slice out only the
      // token-carrying members and let the caller's mapper read them. A Gemini
      // audio answer above the parse cap still reports `usageMetadata`, and
      // this path used to look for the OpenAI `usage` member alone, so those
      // calls were recorded with no tokens at all.
      const sliced = usageMembersFromJsonText(raw);
      const fromSlices = fromPayload(sliced) || null;
      // Last resort keeps the historical OpenAI-only reading.
      return fromSlices || canonicalTokens(sliced.usage);
    })
    .catch(() => null);
}

/**
 * Persist one modality usage event, fire-and-forget.
 *
 * @param {object} ctx
 * @param {string} ctx.provider     routed provider id (cost lookup key)
 * @param {string} ctx.model        routed model id, or the provider id for
 *                                  capabilities where the provider IS the model
 * @param {string} ctx.endpoint     request pathname, e.g. "/v1/images/generations"
 * @param {string} [ctx.connectionId]
 * @param {string} [ctx.apiKey]     client key, as chat records it
 * @param {{prompt_tokens:number,completion_tokens:number}} [ctx.tokens] request-side estimate
 * @param {Response} [ctx.response] upstream response to peek for real usage
 * @param {(payload: any) => object|null} [ctx.fromPayload] how to read tokens
 *        out of the peeked JSON body (defaults to its `usage` member)
 * @param {boolean} [ctx.allowZeroUsage] write the row even when nothing
 *        countable came back (a per-request billed endpoint whose upstream
 *        reports no tokens). Cost still comes from the pricing tables, so a
 *        missing price stays 0 — never an invented one.
 */
export function recordModalityUsage({ provider, model, endpoint, connectionId, apiKey, tokens, response, fromPayload, allowZeroUsage = false }) {
  const usageEventId = randomUUID();
  // Started synchronously so the response clone lands before the caller returns.
  const upstream = readUpstreamTokens(response, fromPayload);

  Promise.resolve(upstream)
    .then((realTokens) => {
      const final = realTokens || tokens;
      if (!final || (final.prompt_tokens <= 0 && final.completion_tokens <= 0)) {
        if (!allowZeroUsage) return undefined;
        return saveRequestUsage({
          usageEventId,
          provider: provider || "unknown",
          model: model || "unknown",
          tokens: { prompt_tokens: 0, completion_tokens: 0 },
          timestamp: new Date().toISOString(),
          connectionId: connectionId || undefined,
          apiKey: apiKey || undefined,
          endpoint: endpoint || null,
          status: "success",
        });
      }
      return saveRequestUsage({
        usageEventId,
        provider: provider || "unknown",
        model: model || "unknown",
        tokens: { prompt_tokens: final.prompt_tokens || 0, completion_tokens: final.completion_tokens || 0 },
        timestamp: new Date().toISOString(),
        connectionId: connectionId || undefined,
        apiKey: apiKey || undefined,
        endpoint: endpoint || null,
        status: "success",
      });
    })
    // A failed write is a reporting gap, never a client-visible error.
    .catch(() => {});
}

/**
 * Buffer cap for one usage frame. A frame carrying `usageMetadata` is a few
 * hundred bytes; anything larger is model output and is not worth keeping.
 */
const STREAM_USAGE_MAX_LINE_CHARS = 256 * 1024;

/** Last full SSE frame in `buffer` that carries usage. */
function usageFromSseText(text, fromPayload) {
  let found = null;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      continue;
    }
    const tokens = fromPayload(payload) || null;
    if (tokens) found = tokens;
  }
  return found;
}

/**
 * Record one usage row for a response that must stream through untouched.
 *
 * The body is piped through a pass-through transform: chunks reach the client
 * unchanged and in order, while the frames are scanned for usage. Every frame
 * is scanned and the LAST usage-bearing one wins, because a provider may report
 * a partial count mid-stream and the final total on its closing frame (Gemini
 * sends cumulative `usageMetadata`), which stopping at the first hit would
 * under-count. The row is written exactly once — on the last frame (`flush`),
 * or on client cancel — so a streamed audio/TTS answer is accounted like a
 * buffered one instead of leaving no trace at all. Only textual bodies are
 * decoded: a binary audio/image payload is forwarded verbatim and never parsed.
 *
 * @param {Response} response upstream response (its body is consumed)
 * @param {object} ctx same shape as recordModalityUsage, plus allowZeroUsage
 * @returns {Response} a response carrying the same bytes
 */
export function recordStreamedModalityUsage({ response, provider, model, endpoint, connectionId, apiKey, fromPayload, allowZeroUsage = false }) {
  if (!response?.body) return recordModalityUsage({ response, provider, model, endpoint, connectionId, apiKey, fromPayload, allowZeroUsage }) || response;

  const usageEventId = randomUUID();
  const decoder = new TextDecoder();
  // A binary payload (audio/L16, image/png, octet-stream) carries no readable
  // usage and must not be decoded at all: forward it and record the request.
  const contentType = String(response.headers?.get?.("content-type") || "");
  const scannable = /event-stream|json|text\/|xml/i.test(contentType);
  let pending = "";
  let seen = null;
  let written = false;

  const write = (status) => {
    if (written) return;
    written = true;
    const tokens = seen || (allowZeroUsage ? { prompt_tokens: 0, completion_tokens: 0 } : null);
    if (!tokens) return;
    Promise.resolve(saveRequestUsage({
      usageEventId,
      provider: provider || "unknown",
      model: model || "unknown",
      tokens,
      timestamp: new Date().toISOString(),
      connectionId: connectionId || undefined,
      apiKey: apiKey || undefined,
      endpoint: endpoint || null,
      status,
    })).catch(() => {});
  };

  const scanner = new TransformStream({
    transform(chunk, controller) {
      // Forward first: accounting must never delay or alter the client's bytes.
      controller.enqueue(chunk);
      if (!scannable) return;
      pending += decoder.decode(chunk, { stream: true });
      const lastBreak = pending.lastIndexOf("\n");
      if (lastBreak >= 0) {
        const complete = pending.slice(0, lastBreak + 1);
        pending = pending.slice(lastBreak + 1);
        const tokens = usageFromSseText(complete, fromPayload);
        if (tokens) seen = tokens;
      }
      // Only a partial line is retained; a line that never ends is dropped
      // rather than buffered (it cannot be a usage frame at that size).
      if (pending.length > STREAM_USAGE_MAX_LINE_CHARS) pending = "";
    },
    flush() {
      if (!seen && pending) {
        const tokens = usageFromSseText(pending, fromPayload);
        if (tokens) seen = tokens;
      }
      write("success");
    },
    cancel() {
      // Client went away: the spend already happened upstream.
      write("cancelled");
    },
  });

  return new Response(response.body.pipeThrough(scanner), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/**
 * Record one request for a response whose shape may be JSON or SSE.
 * JSON keeps the existing clone-and-peek path (no body copy), streams are
 * scanned in flight. Either way exactly one row is written per response.
 */
export function withModalityUsage(response, ctx) {
  if (!response) return response;
  const contentType = String(response?.headers?.get?.("content-type") || "");
  const streamed = !!response.body && !contentType.includes("json");
  if (!streamed) {
    recordModalityUsage({ ...ctx, response });
    return response;
  }
  return recordStreamedModalityUsage({ ...ctx, response });
}
