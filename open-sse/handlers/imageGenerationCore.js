import { createErrorResult, parseUpstreamError, formatProviderError } from "../utils/error.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { refreshWithRetry } from "../services/tokenRefresh.js";
import { getExecutor } from "../executors/index.js";
import { getImageAdapter } from "./imageProviders/index.js";
import {
  fetchTrustedImageBase64,
  getBinaryTrustedOrigins,
  getUrlOrigin,
  isTrustedImageOrigin,
  readImageUsage,
} from "./imageProviders/_base.js";

// Binary output must never fetch an arbitrary URL taken from a provider
// response: that URL is reflected, untrusted data (a provider — or anything
// that can shape its reply — could point it at loopback/metadata/internal
// hosts), so fetching it server-side would turn this handler into an SSRF
// oracle. Payloads already in hand always work: a bare `b64_json`, or a
// `url`/`b64_json` that is a base64 data URI (decoded locally, no network).
// An http(s) `url` may be fetched ONLY through `fetchTrustedImageBase64`
// (imageProviders/_base.js), which requires an exact trusted-origin match
// (operator-configured `IMAGE_BINARY_TRUSTED_ORIGINS`, plus — on the
// adapter path — the origin of the provider endpoint this deployment is
// already calling), passes IP/DNS verification, follows no redirects, and
// applies size/timeout/signature limits without forwarding any credential.
// With no trusted origin configured the previous behaviour is preserved:
// the usual OpenAI-shaped JSON body with `data[].url`, which the client
// fetches itself. This mirrors the HuggingFace fal adapter's no-fetch
// deviation; arbitrary response URLs remain unfetched.
function binaryImageBase64(first) {
  const b64 = typeof first?.b64_json === "string" ? first.b64_json.trim() : "";
  if (b64) {
    const dataUri = /^data:[^,]*;base64,([\s\S]+)$/i.exec(b64);
    return dataUri ? dataUri[1] : b64;
  }
  const url = typeof first?.url === "string" ? first.url.trim() : "";
  const dataUri = /^data:[^,]*;base64,([\s\S]+)$/i.exec(url);
  return dataUri ? dataUri[1] : null;
}

// Resolve the first result item to binary bytes for `?response_format=binary`:
// local payload first, then — only for a trusted-origin http(s) URL — the
// guarded fetch. Returns a binary Response, or null when the caller must
// fall back to the JSON body (never logs the URL, which may be signed).
async function toBinaryResponse(first, { body, provider, model, log, trustedOrigins, binaryResponseHeaders }) {
  let b64 = binaryImageBase64(first);
  if (!b64 && typeof first?.url === "string" && /^https?:\/\//i.test(first.url.trim())) {
    b64 = await fetchTrustedImageBase64(first.url.trim(), trustedOrigins);
  }
  if (!b64 && first?.url) {
    const trusted = isTrustedImageOrigin(first.url, trustedOrigins);
    log?.warn?.(
      "IMAGE",
      trusted
        ? `${provider.toUpperCase()} | ${model} | binary output requested but the trusted image fetch failed; returning JSON`
        : `${provider.toUpperCase()} | ${model} | binary output requested but provider returned only an image URL; not fetching it, returning JSON`
    );
    return null;
  }
  if (!b64) return null;
  const buf = Buffer.from(b64, "base64");
  const fmt = (body.output_format || "png").toLowerCase();
  const mime = fmt === "jpeg" || fmt === "jpg" ? "image/jpeg" : fmt === "webp" ? "image/webp" : "image/png";
  return new Response(buf, {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": `inline; filename="image.${fmt === "jpeg" ? "jpg" : fmt}"`,
      "Access-Control-Allow-Origin": "*",
      ...binaryResponseHeaders,
    },
  });
}

function serializeRequestBody(requestBody) {
  if (typeof FormData !== "undefined" && requestBody instanceof FormData) return requestBody;
  if (typeof requestBody === "string") return requestBody;
  return JSON.stringify(requestBody);
}

/**
 * Core image generation handler — orchestrator only.
 * Provider-specific URL/headers/body/parse/normalize live in `./imageProviders/{id}.js`.
 *
 * @param {object} options
 * @param {object} options.body - Request body { model, prompt, n, size, ... }
 * @param {object} options.modelInfo - { provider, model }
 * @param {object} options.credentials - Provider credentials
 * @param {object} [options.log] - Logger
 * @param {boolean} [options.streamToClient] - Pipe SSE to client (codex)
 * @param {boolean} [options.binaryOutput] - Return raw image bytes
 * @param {function} [options.onCredentialsRefreshed]
 * @param {function} [options.onRequestSuccess]
 * @param {function} [options.onUsage] - Receives exact provider-reported usage when available
 * @returns {Promise<{ success: boolean, response: Response, status?: number, error?: string }>}
 */
export async function handleImageGenerationCore({
  body,
  modelInfo,
  credentials,
  log,
  streamToClient = false,
  binaryOutput = false,
  onCredentialsRefreshed,
  onRequestSuccess,
  onUsage,
}) {
  const { provider, model } = modelInfo;

  if (!body.prompt) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, "Missing required field: prompt");
  }

  const adapter = getImageAdapter(provider, { model, credentials });
  if (!adapter) {
    return createErrorResult(
      HTTP_STATUS.BAD_REQUEST,
      `Provider '${provider}' does not support image generation`
    );
  }

  if (adapter.retiredMessage) return createErrorResult(HTTP_STATUS.GONE, adapter.retiredMessage);

  async function reportSuccess(tokens) {
    if (tokens) await onUsage?.(tokens);
    await onRequestSuccess?.(tokens);
  }

  async function normalizeResult(raw) {
    const normalized = adapter.normalize(raw, body.prompt);
    const result = normalized.created && Array.isArray(normalized.data) ? normalized : raw;
    // Some adapters return a prompt-only placeholder when no image was generated.
    const hasImage = Array.isArray(result?.data) && result.data.some((item) => item?.b64_json || item?.url);
    if (hasImage && !raw.error && !raw.response?.error) {
      const usage = readImageUsage(raw.usageMetadata ?? raw.response?.usageMetadata ?? raw.usage);
      await reportSuccess(usage?.tokens);
    }
    return result;
  }

  // Executor-delegating adapters: skip manual URL/headers/body, use the proven executor flow
  if (adapter.useExecutor && adapter.executeViaExecutor) {
    try {
      log?.debug?.("IMAGE", `${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..." (executor)`);
      const responseBody = await adapter.executeViaExecutor(model, body, credentials, log);
      const finalBody = await normalizeResult(responseBody);

      if (binaryOutput) {
        const binaryResponse = await toBinaryResponse(finalBody.data?.[0], {
          body, provider, model, log,
          trustedOrigins: getBinaryTrustedOrigins(),
        });
        if (binaryResponse) return { success: true, response: binaryResponse };
      }

      return {
        success: true,
        response: new Response(JSON.stringify(finalBody), {
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        }),
      };
    } catch (error) {
      const status = error.status || HTTP_STATUS.BAD_GATEWAY;
      const errMsg = formatProviderError(error, provider, model, status);
      log?.debug?.("IMAGE", `Executor error: ${errMsg}`);
      return createErrorResult(status, errMsg, error.resetsAtMs);
    }
  }

  let url;
  let headers;
  let requestBody;
  // Trusted origins for a provider-returned image URL: operator-configured
  // env origins, plus the origin of the provider endpoint this deployment
  // is calling (registry/config-derived, like search's configuredOrigin).
  // Empty when neither exists — binary output then keeps the JSON fallback.
  const binaryTrustedOrigins = getBinaryTrustedOrigins();

  try {
    url = adapter.buildUrl(model, credentials, body);
    requestBody = await adapter.buildBody(model, body);
    headers = adapter.buildHeaders(credentials, requestBody, model, body);
    const endpointOrigin = getUrlOrigin(url);
    if (endpointOrigin && !binaryTrustedOrigins.includes(endpointOrigin)) {
      binaryTrustedOrigins.push(endpointOrigin);
    }
  } catch (error) {
    return createErrorResult(HTTP_STATUS.BAD_REQUEST, error.message || `Invalid ${provider} image request`);
  }

  log?.debug?.("IMAGE", `${provider.toUpperCase()} | ${model} | prompt="${body.prompt.slice(0, 50)}..."`);

  let providerResponse;
  try {
    providerResponse = await fetch(url, {
      method: "POST",
      headers,
      body: serializeRequestBody(requestBody),
    });
  } catch (error) {
    const errMsg = formatProviderError(error, provider, model, HTTP_STATUS.BAD_GATEWAY);
    log?.debug?.("IMAGE", `Fetch error: ${errMsg}`);
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, errMsg);
  }

  // Handle 401/403 — try token refresh (skipped for noAuth providers)
  const executor = getExecutor(provider);
  if (
    !executor?.noAuth &&
    !adapter.noAuth &&
    (providerResponse.status === HTTP_STATUS.UNAUTHORIZED ||
      providerResponse.status === HTTP_STATUS.FORBIDDEN)
  ) {
    const newCredentials = await refreshWithRetry(
      () => executor.refreshCredentials(credentials, log),
      3,
      log
    );

    if (newCredentials?.accessToken || newCredentials?.apiKey) {
      log?.info?.("TOKEN", `${provider.toUpperCase()} | refreshed for image generation`);
      Object.assign(credentials, newCredentials);
      if (onCredentialsRefreshed) await onCredentialsRefreshed(newCredentials);

      try {
        const retryBody = await adapter.buildBody(model, body);
        const retryHeaders = adapter.buildHeaders(credentials, retryBody, model, body);
        const retryUrl = adapter.buildUrl(model, credentials, body);
        providerResponse = await fetch(retryUrl, {
          method: "POST",
          headers: retryHeaders,
          body: serializeRequestBody(retryBody),
        });
      } catch {
        log?.warn?.("TOKEN", `${provider.toUpperCase()} | retry after refresh failed`);
      }
    } else {
      log?.warn?.("TOKEN", `${provider.toUpperCase()} | refresh failed`);
    }
  }

  // Adapter may rewrite a rejected request once, before the failure locks the account
  if (!providerResponse.ok && adapter.buildFallbackBody) {
    const errorText = await providerResponse.clone().text().catch(() => "");
    const fallbackBody = adapter.buildFallbackBody(requestBody, providerResponse.status, errorText);
    if (fallbackBody) {
      log?.warn?.("IMAGE", `${provider.toUpperCase()} | ${model} | retrying with fallback request`);
      try {
        const fallbackHeaders = adapter.buildHeaders(credentials, fallbackBody, model, body);
        providerResponse = await fetch(url, {
          method: "POST",
          headers: fallbackHeaders,
          body: serializeRequestBody(fallbackBody),
        });
        requestBody = fallbackBody;
        headers = fallbackHeaders;
      } catch {
        log?.warn?.("IMAGE", `${provider.toUpperCase()} | fallback request failed`);
      }
    }
  }

  if (!providerResponse.ok) {
    const { statusCode, message } = await parseUpstreamError(providerResponse);
    const errMsg = formatProviderError(new Error(message), provider, model, statusCode);
    log?.debug?.("IMAGE", `Provider error: ${errMsg}`);
    return createErrorResult(statusCode, errMsg);
  }

  // Parse provider response — adapter may override (codex SSE / async polling / binary)
  let parsed;
  try {
    if (adapter.parseResponse) {
      parsed = await adapter.parseResponse(providerResponse, {
        headers,
        log,
        streamToClient,
        onRequestSuccess: reportSuccess,
        url,
        requestBody,
        model,
        body,
      });
      // The stream reports success only after receiving a final image.
      if (parsed?.sseResponse) {
        return { success: true, response: parsed.sseResponse };
      }
    } else {
      parsed = await providerResponse.json();
    }
  } catch (parseError) {
    return createErrorResult(HTTP_STATUS.BAD_GATEWAY, parseError.message || `Invalid response from ${provider}`);
  }

  const finalBody = await normalizeResult(parsed);

  // Binary output: decode first b64_json / data-URI url (in hand) into raw
  // bytes; an http(s) url is fetched only from a trusted origin through the
  // SSRF/size/timeout-guarded helper — see binaryImageBase64/toBinaryResponse.
  if (binaryOutput) {
    const binaryResponse = await toBinaryResponse(finalBody.data?.[0], {
      body, provider, model, log,
      trustedOrigins: binaryTrustedOrigins,
      binaryResponseHeaders: adapter.binaryResponseHeaders?.(finalBody),
    });
    if (binaryResponse) return { success: true, response: binaryResponse };
  }

  return {
    success: true,
    response: new Response(JSON.stringify(finalBody), {
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      },
    }),
  };
}
