// Runs an import batch: optionally probes each model with the read-only
// model-health probe (probeModelAllAccounts) before writing it as a custom
// model, so a picked-but-broken model never lands silently — and its
// verdict (remove/disable) feeds the auto-import suspect flow. Progress
// streams out through onEvent so a route can forward it as NDJSON. Failure
// entries are probe-shaped ({ id, verdict, reasonCode, status, accounts })
// and never carry raw upstream text.
import {
  addCustomModel, setModelMeta, getAdapter, addCustomModelTx, setModelMetaTx, isLeaseHeldTx,
  hasAnyCustomModelTx, getDisabledTx, getRemovedModelsTx,
} from "@/lib/db/index.js";
import { probeModelAllAccounts } from "@/lib/modelHealth/probe.js";

export const IMPORT_TEST_CONCURRENCY = 4;

function dedupeById(models) {
  const seen = new Set();
  const out = [];
  for (const model of models || []) {
    const id = model?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(model);
  }
  return out;
}

export async function runImport({
  providerId,
  storageAlias,
  models,
  testFirst = false,
  concurrency = IMPORT_TEST_CONCURRENCY,
  onEvent = () => {},
  signal = null,
  forceKind = null,
  leaseOwner = null,
  // Auto-import: never overwrite or revive a model the user added,
  // disabled or removed while this batch was probing (tx path only).
  onlyIfAbsent = false,
  deps = {},
}) {
  const probe = deps.probe || deps.probeModelAllAccounts || probeModelAllAccounts;
  const addModel = deps.addModel || addCustomModel;
  const saveMeta = deps.saveMeta || ((...args) => setModelMeta(...args));
  const onEachModel = deps.onEachModel || null;
  const beforeWrite = deps.beforeWrite || null;
  // Tx write path only for production callers that pass a leaseOwner and
  // use the real db (an injected addModel double keeps the legacy path).
  const useTxWrite = leaseOwner != null && !deps.addModel;
  let txAdapter = null;

  const deduped = dedupeById(models);
  const imported = [];
  const failed = [];
  let stopped = false;
  const aborted = () => signal?.aborted === true || stopped;

  const emit = (event) => {
    try {
      onEvent(event);
    } catch {
      // onEvent is a progress hook — never let a listener error abort the import.
    }
  };

  // Lease-renewal hook (auto-import): returning false stops the batch.
  const afterModel = async () => {
    if (!onEachModel) return;
    try {
      if ((await onEachModel()) === false) stopped = true;
    } catch {
      stopped = true;
    }
  };

  emit({ type: "start", total: deduped.length, testFirst });

  const importModel = async (model, kindOverride) => {
    // Only the provider's own listed context is a "provider" fact; a name-based
    // estimate the models route filled in is left for the capability tables.
    const listedContext = model.contextLengthEstimated || model.listingIncomplete ? null : model.contextLength;
    // Lease ownership is re-checked (and renewed) immediately before the
    // write: a workflow that lost its lease mid-batch must not keep writing.
    if (beforeWrite) {
      let ok = false;
      try { ok = (await beforeWrite()) !== false; } catch { ok = false; }
      if (!ok) {
        failed.push({ id: model.id, verdict: "none", reasonCode: "lease_lost", status: null, accounts: [] });
        emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "lease_lost", status: null });
        return;
      }
    }
    // Transactional write path (production callers pass leaseOwner): the
    // lease ownership check and the writes happen in ONE transaction, so
    // a lease stolen after the renew above cannot slip a write through.
    if (useTxWrite) {
      if (!txAdapter) txAdapter = await getAdapter();
      let txLeaseLost = false;
      let txFailed = false;
      let txAlreadyPresent = false;
      const writeType = forceKind || kindOverride || model.kind || "llm";
      try {
        txAdapter.transaction(() => {
          if (!isLeaseHeldTx(txAdapter, providerId, leaseOwner)) {
            txLeaseLost = true;
            return;
          }
          if (onlyIfAbsent && (
            hasAnyCustomModelTx(txAdapter, storageAlias, model.id)
            || getDisabledTx(txAdapter, storageAlias).includes(model.id)
            || (getRemovedModelsTx(txAdapter, storageAlias) || []).some(
              (e) => e?.id === model.id && (e.type || "llm") === writeType,
            )
          )) {
            txAlreadyPresent = true;
            return;
          }
          addCustomModelTx(txAdapter, {
            providerAlias: storageAlias,
            id: model.id,
            type: writeType,
            name: model.name,
          });
          if (listedContext || typeof model.reasoning === "boolean") {
            try {
              setModelMetaTx(txAdapter, storageAlias, model.id, {
                contextWindow: listedContext, reasoning: model.reasoning, source: "provider",
              });
            } catch { /* metadata is a nicety; the import itself succeeded */ }
          }
        });
      } catch {
        txFailed = true;
      }
      if (txLeaseLost) {
        failed.push({ id: model.id, verdict: "none", reasonCode: "lease_lost", status: null, accounts: [] });
        emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "lease_lost", status: null });
        return;
      }
      if (txAlreadyPresent) {
        failed.push({ id: model.id, verdict: "none", reasonCode: "already_present", status: null, accounts: [] });
        emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "already_present", status: null });
        return;
      }
      if (txFailed) {
        failed.push({ id: model.id, verdict: "none", reasonCode: "unknown", status: null, accounts: [] });
        emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "unknown", status: null });
        return;
      }
      imported.push(model.id);
      emit({ type: "imported", id: model.id });
      return;
    }
    try {
      await addModel({
        providerAlias: storageAlias,
        id: model.id,
        type: forceKind || kindOverride || model.kind || "llm",
        name: model.name,
      });
      imported.push(model.id);
      // Context window / reasoning as the provider's own list reported them.
      if (listedContext || typeof model.reasoning === "boolean") {
        try {
          await saveMeta(storageAlias, model.id, {
            contextWindow: listedContext, reasoning: model.reasoning, source: "provider",
          });
        } catch { /* metadata is a nicety; the import itself succeeded */ }
      }
      emit({ type: "imported", id: model.id });
    } catch {
      failed.push({ id: model.id, verdict: "none", reasonCode: "unknown", status: null, accounts: [] });
      emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "unknown", status: null });
    }
  };

  const testAndImportModel = async (model) => {
    // Probe with the model's own kind; forceKind (compatible storage
    // override) applies only to the stored type in importModel.
    const kind = model.kind || "llm";
    if (kind !== "llm" && kind !== "embedding") {
      failed.push({ id: model.id, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] });
      emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "untestable_kind", status: null });
      return;
    }

    emit({ type: "testing", id: model.id });
    let probeResult;
    try {
      // The lease is renewed before every account the probe tries (the
      // same hook that guards writes), so a slow account pool cannot
      // outlive it mid-model.
      probeResult = await probe({
        providerId, modelId: model.id, kind, signal,
        ...(beforeWrite ? { beforeAccount: beforeWrite } : {}),
      });
    } catch {
      failed.push({ id: model.id, verdict: "none", reasonCode: "unknown", status: null, accounts: [] });
      emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "unknown", status: null });
      return;
    }

    if (probeResult?.leaseLost) {
      stopped = true;
      failed.push({ id: model.id, verdict: "none", reasonCode: "lease_lost", status: null, accounts: [] });
      emit({ type: "failed", id: model.id, verdict: "none", reasonCode: "lease_lost", status: null });
      return;
    }
    const verdict = probeResult?.verdict || "none";
    const reasonCode = probeResult?.reasonCode ?? null;
    const status = probeResult?.status ?? null;
    emit({ type: "tested", id: model.id, ok: verdict === "ok", verdict, reasonCode, status });

    if (verdict !== "ok") {
      failed.push({ id: model.id, verdict, reasonCode, status, accounts: probeResult?.accounts || [] });
      emit({ type: "failed", id: model.id, verdict, reasonCode, status });
      return;
    }

    await importModel(model, kind);
  };

  if (testFirst) {
    if (deduped.length > 0 && !aborted()) {
      // Warm-up: probe the first model alone first (token refresh etc.
      // happens once, not once per concurrent worker), then the rest.
      await testAndImportModel(deduped[0]);
      await afterModel();

      const rest = deduped.slice(1);
      let cursor = 0;
      const workerCount = Math.min(concurrency, rest.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (cursor < rest.length && !aborted()) {
          const model = rest[cursor];
          cursor += 1;
          await testAndImportModel(model);
          await afterModel();
        }
      });
      await Promise.all(workers);
    }
  } else {
    for (const model of deduped) {
      if (aborted()) break;
      await importModel(model);
      await afterModel();
    }
  }

  emit({ type: "done", imported: imported.length, failed: failed.length });

  return { imported, failed };
}
