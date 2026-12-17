// Read-only per-account model probe.
//
// Probes ONE account directly through handleChatCore / handleEmbeddingsCore
// inside the in-process probe context (Task 1): no account-selection loop,
// no combo fallback, no account penalties/clearing, no breaker recordings,
// no usage/request-log writes. The one deliberate production-visible effect
// is token-refresh persistence (checkAndRefreshToken): rotating refresh
// tokens would otherwise be invalidated by a refresh we failed to save.
// A 401/403 during the probe is NOT refreshed-and-retried (one dispatch
// rule) — the proactive refresh before the call already ran.

import { getModelInfo } from "@/sse/services/model.js";
import { listProbeAccounts } from "@/sse/services/auth.js";
import { checkAndRefreshToken, updateProviderCredentials } from "@/sse/services/tokenRefresh.js";
import { resolveProviderId } from "@/shared/constants/providers.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import {
  resolveAccountSemaphoreKey,
  resolveAccountSemaphoreMaxConcurrency,
  acquire,
  isSemaphoreCapacityError,
} from "open-sse/services/accountSemaphore.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { handleEmbeddingsCore } from "open-sse/handlers/embeddingsCore.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { runInProbeContext } from "open-sse/utils/probeContext.js";
import { classifyProbeFailure } from "./classify.js";
import { combineAccountResults } from "./verdict.js";
import { PROBE_TIMEOUT_MS, PROBE_SEMAPHORE_WAIT_MS } from "./constants.js";

const silentLogger = {
  debug() {}, info() {}, warn() {}, error() {},
  line() {}, errorLine() {}, tagForSession: () => "", nextTag: () => "",
};

// Bound a preparation step (token refresh, projectId discovery) by the
// probe's combined timeout WITHOUT cancelling the underlying work: when
// the signal fires we stop waiting, but the promise keeps running —
// token-refresh persistence (rotating RT) lives inside it and must
// finish. Handlers stay attached so a late rejection is never unhandled.
function raceWithProbeSignal(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error("probe timeout"), { name: "AbortError" }));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (v) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.("abort", onAbort);
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.("abort", onAbort);
        reject(e);
      },
    );
  });
}

async function isChatSuccess(result) {
  if (!result?.success || !result.response) return false;
  try {
    const data = await result.response.json();
    // ≥1 choice passes, including ping.js's reasoning-only soft-pass
    // (finish_reason "length" with empty content but non-empty reasoning).
    return Array.isArray(data?.choices) && data.choices.length > 0;
  } catch {
    return false;
  }
}

async function isEmbeddingSuccess(result) {
  if (!result?.success || !result.response) return false;
  try {
    const data = await result.response.json();
    return Array.isArray(data?.data) && Array.isArray(data.data[0]?.embedding);
  } catch {
    return false;
  }
}

/**
 * Probe one model on one account.
 * @returns {Promise<{ connectionId: string|null, ok: boolean, category?: string, reasonCode?: string, status: number|null }>}
 */
export async function probeModelOnAccount({ providerId, modelId, kind, account, signal = null, modelInfo }) {
  const connectionId = account?.connection?.id ?? account?.credentials?.connectionId ?? null;
  if (kind !== "llm" && kind !== "embedding") {
    return { connectionId, ok: false, category: "inconclusive", reasonCode: "untestable_kind", status: null };
  }

  const provider = modelInfo?.provider || providerId;
  const model = modelInfo?.model || modelId;
  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)].filter(Boolean));

  const onCredentialsRefreshed = async (newCreds) => {
    await updateProviderCredentials(connectionId, {
      ...newCreds,
      existingProviderSpecificData: account.credentials.providerSpecificData,
      testStatus: "active",
    });
  };

  let release = null;
  try {
    const { value, upstreamError } = await runInProbeContext(async () => {
      let credentials;
      try {
        // Bounded by the probe timeout, but never cancelled: if we stop
        // waiting, the refresh (and its rotating-token persistence)
        // still completes in the background.
        credentials = await raceWithProbeSignal(
          checkAndRefreshToken(provider, account.credentials),
          combinedSignal,
        );
      } catch {
        return { refreshFailed: true };
      }
      if (!credentials || credentials.refreshPersistFailed) return { refreshFailed: true };
      const expiresAtMs = credentials.expiresAt ? new Date(credentials.expiresAt).getTime() : null;
      if (credentials.accessToken && expiresAtMs && expiresAtMs < Date.now()
        && credentials.accessToken === account.credentials?.accessToken) {
        return { refreshFailed: true };
      }

      if ((provider === "antigravity" || provider === "gemini-cli") && !credentials.projectId) {
        try {
          // In-memory only for this probe: projectId discovery must not
          // persist or touch the shared cache (spec arbitration). Bounded
          // by the combined probe timeout — including the case where this
          // call merely joins a pending production lookup (the race stops
          // our wait without disturbing that lookup).
          const pid = await raceWithProbeSignal(
            getProjectIdForConnection(connectionId, credentials.accessToken, provider, { signal: combinedSignal }),
            combinedSignal,
          );
          if (pid) credentials.projectId = pid;
        } catch { /* fall through with whatever credentials we have */ }
      }

      const semaphoreKey = resolveAccountSemaphoreKey({ provider, connectionId });
      const semaphoreMax = resolveAccountSemaphoreMaxConcurrency(credentials);
      if (semaphoreKey && semaphoreMax != null) {
        try {
          release = await acquire(semaphoreKey, {
            maxConcurrency: semaphoreMax,
            timeoutMs: PROBE_SEMAPHORE_WAIT_MS,
            signal: combinedSignal,
          });
        } catch (e) {
          if (isSemaphoreCapacityError(e)) return { capacity: true };
          if (combinedSignal.aborted) return { aborted: true };
          return { capacity: true };
        }
      }

      if (combinedSignal.aborted) return { aborted: true };

      if (kind === "embedding") {
        const result = await handleEmbeddingsCore({
          body: { model, input: "test" },
          modelInfo,
          credentials,
          log: silentLogger,
          clientSignal: combinedSignal,
          onCredentialsRefreshed,
        });
        return { result };
      }

      const result = await handleChatCore({
        body: {
          model: `${provider}/${model}`,
          stream: false,
          max_tokens: 1024,
          messages: [{ role: "user", content: "hi" }],
        },
        modelInfo,
        credentials,
        log: silentLogger,
        connectionId,
        sourceFormatOverride: FORMATS.OPENAI,
        skipUpstreamRetry: true,
        clientSignal: combinedSignal,
        onCredentialsRefreshed,
      });
      return { result };
    });

    if (value.capacity) {
      return { connectionId, ok: false, category: "account", reasonCode: "capacity", status: null };
    }
    if (value.refreshFailed) {
      return { connectionId, ok: false, category: "account", reasonCode: "refresh_failed", status: null };
    }
    if (value.aborted) {
      return { connectionId, ok: false, category: "transient", reasonCode: "timeout", status: null };
    }

    const result = value.result;
    const success = kind === "embedding" ? await isEmbeddingSuccess(result) : await isChatSuccess(result);
    if (success) {
      return { connectionId, ok: true, status: result.status ?? 200 };
    }

    if (combinedSignal.aborted || signal?.aborted) {
      return { connectionId, ok: false, category: "transient", reasonCode: "timeout", status: upstreamError?.status ?? result?.status ?? null };
    }

    // The classifier receives the raw HTTP status (signature matching),
    // every other captured status (vetoes), and the ENTIRE raw body
    // (whole-body veto). Only reasonCode + numeric status leave here —
    // the raw body stays in memory inside the probe context.
    const rawStatus = upstreamError?.rawStatus ?? upstreamError?.status ?? result?.status ?? null;
    const classified = classifyProbeFailure({
      providerId: provider,
      modelId: model,
      status: rawStatus,
      parsedStatus: upstreamError?.parsedStatus ?? null,
      statuses: upstreamError?.statuses ?? [],
      code: upstreamError?.code ?? null,
      type: upstreamError?.type ?? null,
      statusField: upstreamError?.statusField ?? null,
      reasons: upstreamError?.reasons ?? [],
      message: upstreamError?.message ?? result?.error ?? "",
      rawBody: upstreamError?.rawBody ?? null,
      local: upstreamError ? upstreamError.local === true : true,
    });
    return { connectionId, ok: false, category: classified.category, reasonCode: classified.reasonCode, status: rawStatus };
  } catch {
    // Unexpected throw (core threw instead of returning a result): a
    // transient probe failure. Never leak the thrown message.
    return {
      connectionId,
      ok: false,
      category: "transient",
      reasonCode: combinedSignal.aborted ? "timeout" : "network",
      status: null,
    };
  } finally {
    if (release) {
      const rel = release;
      release = null;
      try { await rel(); } catch { /* release is best-effort */ }
    }
  }
}

/**
 * Probe one model on every eligible account, sequentially, and combine.
 * Resolves modelInfo once; accounts are probed in order with that modelInfo.
 * `beforeAccount` (optional) runs before each account — the sweep renews
 * its provider lease there; returning false stops with `leaseLost`.
 * The combined verdict is never destructive (see verdict.js): "ok",
 * "review" (a suggestion for the user) or "none" (vetoed/inconclusive).
 */
export async function probeModelAllAccounts({ providerId, modelId, kind, signal = null, beforeAccount = null }) {
  if (kind !== "llm" && kind !== "embedding") {
    return { verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] };
  }

  const modelInfo = await getModelInfo(`${providerId}/${modelId}`, { resolveUpstreamId: true });
  if (!modelInfo?.provider || resolveProviderId(modelInfo.provider) !== resolveProviderId(providerId)) {
    return { verdict: "none", reasonCode: "unknown", status: null, accounts: [] };
  }

  const { accounts, vetoes } = await listProbeAccounts(modelInfo.provider, modelInfo.model, { requestedModel: modelId });

  const results = [];
  for (const acct of accounts) {
    if (signal?.aborted) break;
    // Lease renewal hook, run before EVERY account: a pool of slow
    // accounts must not outlive the caller's lease mid-model. A false or
    // throwing hook stops the model with no verdict.
    if (beforeAccount) {
      let ok = false;
      try { ok = (await beforeAccount()) !== false; } catch { ok = false; }
      if (!ok) {
        return { verdict: "none", reasonCode: "lease_lost", status: null, leaseLost: true, accounts: [] };
      }
    }
    results.push(await probeModelOnAccount({
      providerId: modelInfo.provider,
      modelId: modelInfo.model,
      kind,
      account: acct,
      signal,
      modelInfo,
    }));
  }
  if (signal?.aborted) {
    return { verdict: "none", reasonCode: "timeout", status: null, vetoedBy: "transient", accounts: [] };
  }

  return combineAccountResults({ results, vetoes });
}
