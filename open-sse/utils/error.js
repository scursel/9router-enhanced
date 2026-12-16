import { ERROR_TYPES, DEFAULT_ERROR_MESSAGES } from "../config/errorConfig.js";
import { recordProbeUpstreamError } from "./probeContext.js";

/**
 * Build OpenAI-compatible error response body
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {object} Error response object
 */
export function buildErrorBody(statusCode, message) {
  const errorInfo = ERROR_TYPES[statusCode] || 
    (statusCode >= 500 
      ? { type: "server_error", code: "internal_server_error" }
      : { type: "invalid_request_error", code: "" });

  return {
    error: {
      message: message || DEFAULT_ERROR_MESSAGES[statusCode] || "An error occurred",
      type: errorInfo.type,
      code: errorInfo.code
    }
  };
}

/**
 * Create error Response object (for non-streaming)
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @returns {Response} HTTP Response object
 */
export function errorResponse(statusCode, message, extraHeaders = null) {
  return new Response(JSON.stringify(buildErrorBody(statusCode, message)), {
    status: statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      ...extraHeaders
    }
  });
}

/**
 * Write error to SSE stream (for streaming)
 * @param {WritableStreamDefaultWriter} writer - Stream writer
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 */
export async function writeStreamError(writer, statusCode, message) {
  const errorBody = buildErrorBody(statusCode, message);
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(`data: ${JSON.stringify(errorBody)}\n\n`));
}

/**
 * Parse upstream provider error response
 * @param {Response} response - Fetch response from provider
 * @param {object} [executor] - Optional executor with parseError() override for provider-specific parsing
 * @returns {Promise<{statusCode: number, message: string, resetsAtMs?: number}>}
 */
export async function parseUpstreamError(response, executor = null) {
  let bodyText = "";
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "";
  }

  // Probe capture BEFORE executor parsing: extract EVERY structured field
  // (code, type, status string, details[].reason) from the raw JSON first
  // so executor parseError overrides (which may drop fields) cannot lose
  // veto evidence — the deny-by-default classifier vetoes on any field.
  // The ENTIRE raw body text is captured too (in memory only): nested
  // vetoes (metadata.raw, deeper details, numeric codes under any key)
  // survive even when no picker below knows their path. Numeric code
  // values are kept in their string form so a body `code: 429` vetoes
  // exactly like a string "429".
  let jsonCode = null;
  let jsonType = null;
  let jsonStatusField = null;
  let jsonReasons = [];
  let jsonMessage = null;
  let parsedJson = null;
  try { parsedJson = JSON.parse(bodyText); } catch { parsedJson = null; }
  if (parsedJson && typeof parsedJson === "object") {
    const errObj = (parsedJson.error && typeof parsedJson.error === "object") ? parsedJson.error : null;
    const pickStr = (...vals) => {
      for (const v of vals) {
        if (typeof v === "string" && v !== "") return v;
        if (Number.isFinite(v)) return String(v);
      }
      return null;
    };
    jsonCode = pickStr(errObj?.code, parsedJson.code);
    jsonType = pickStr(errObj?.type, parsedJson.type);
    jsonStatusField = pickStr(errObj?.status, parsedJson.status);
    const details = errObj?.details ?? parsedJson.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (d && typeof d.reason === "string" && d.reason !== "") jsonReasons.push(d.reason);
      }
    }
    if (typeof errObj?.reason === "string" && errObj.reason !== "") jsonReasons.push(errObj.reason);
    if (typeof parsedJson.reason === "string" && parsedJson.reason !== "") jsonReasons.push(parsedJson.reason);
    const rawMessage = parsedJson.error?.message ?? parsedJson.message
      ?? (typeof parsedJson.error === "string" ? parsedJson.error : null);
    jsonMessage = typeof rawMessage === "string" ? rawMessage : null;
  }
  recordProbeUpstreamError({
    status: response.status,
    code: jsonCode,
    type: jsonType,
    statusField: jsonStatusField,
    reasons: jsonReasons,
    message: jsonMessage ?? bodyText,
    rawBody: bodyText,
  });

  // Let executor-specific parser extract provider-specific fields (e.g. codex resetsAtMs)
  if (executor && typeof executor.parseError === "function") {
    try {
      const parsed = executor.parseError(response, bodyText);
      if (parsed && typeof parsed === "object") {
        // Merge semantics in probeContext: fields absent here keep the
        // values captured from the raw body above (vetoes survive).
        // The executor-synthesized status goes to parsedStatus — it must
        // never overwrite the raw HTTP status (rawStatus), and the
        // classifier vetoes on both. Recorded whenever the parser returns
        // anything usable, even a bare {status, message} (CommandCode maps
        // the body's numeric code into status that way).
        if (
          Number.isFinite(parsed.status)
          || typeof parsed.code === "string"
          || typeof parsed.type === "string"
          || typeof parsed.statusField === "string"
        ) {
          recordProbeUpstreamError({
            parsedStatus: Number.isFinite(parsed.status) ? parsed.status : response.status,
            code: typeof parsed.code === "string" ? parsed.code : null,
            type: typeof parsed.type === "string" ? parsed.type : null,
            statusField: typeof parsed.statusField === "string" ? parsed.statusField : null,
            reasons: Array.isArray(parsed.reasons) ? parsed.reasons : [],
            // Keep the parser's message TOO: a parser-only quota/limit
            // wording must survive alongside the JSON message (probe
            // capture accumulates distinct messages; identical repeats
            // stay single). A whole-body fallback message adds nothing
            // (the raw body itself is already captured) — skip it.
            message: typeof parsed.message === "string" && parsed.message !== bodyText ? parsed.message : "",
          });
        }
        const msg = parsed.message || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;
        return { statusCode: parsed.status || response.status, message: msg, resetsAtMs: parsed.resetsAtMs };
      }
    } catch { /* fall through to default parsing */ }
  }

  let message = "";
  try {
    const json = JSON.parse(bodyText);
    message = json.error?.message || json.message || json.error || bodyText;
  } catch {
    message = bodyText;
  }

  const messageStr = typeof message === "string" ? message : JSON.stringify(message);
  const finalMessage = messageStr || DEFAULT_ERROR_MESSAGES[response.status] || `Upstream error: ${response.status}`;

  return { statusCode: response.status, message: finalMessage };
}

/**
 * Create error result for chatCore handler
 * @param {number} statusCode - HTTP status code
 * @param {string} message - Error message
 * @param {number} [resetsAtMs] - Optional precise cooldown expiry (ms epoch) for provider-specific quota errors
 * @returns {{ success: false, status: number, error: string, response: Response, resetsAtMs?: number }}
 */
export function createErrorResult(statusCode, message, resetsAtMs, extraHeaders = null) {
  return {
    success: false,
    status: statusCode,
    error: message,
    resetsAtMs,
    response: errorResponse(statusCode, message, extraHeaders)
  };
}

/**
 * Create unavailable response when all accounts are rate limited
 * @param {number} statusCode - Original error status code
 * @param {string} message - Error message (without retry info)
 * @param {string} retryAfter - ISO timestamp when earliest account becomes available
 * @param {string} retryAfterHuman - Human-readable retry info e.g. "reset after 30s"
 * @returns {Response}
 */
export function unavailableResponse(statusCode, message, retryAfter, retryAfterHuman, extraHeaders = null) {
  const headers = {
    ...extraHeaders,
    "Content-Type": "application/json",
  };
  if (retryAfter) {
    const retryMs = new Date(retryAfter).getTime();
    if (Number.isFinite(retryMs)) {
      const retryAfterSec = Math.max(Math.ceil((retryMs - Date.now()) / 1000), 1);
      // Intentionally mis-cased to prevent duplicate headers
      headers["retry-after"] = String(retryAfterSec);
    }
  }
  const msg = retryAfterHuman ? `${message} (${retryAfterHuman})` : message;
  return new Response(
    JSON.stringify({ error: { message: msg } }),
    {
      status: statusCode,
      headers
    }
  );
}

/**
 * Format provider error with context
 * @param {Error} error - Original error
 * @param {string} provider - Provider name
 * @param {string} model - Model name
 * @param {number|string} statusCode - HTTP status code or error code
 * @returns {string} Formatted error message
 */
export function formatProviderError(error, provider, model, statusCode) {
  const code = statusCode || error.code || "FETCH_FAILED";
  const message = error.message || "Unknown error";
  // Expose low-level cause (e.g. UND_ERR_SOCKET, ECONNRESET, ETIMEDOUT) for diagnosing fetch failures
  const causeCode = error.cause?.code;
  const causeMsg = error.cause?.message;
  const causeStr = causeCode || causeMsg ? ` (cause: ${[causeCode, causeMsg].filter(Boolean).join(": ")})` : "";
  return `[${code}]: ${message}${causeStr}`;
}
