import { makeKv, kvGetTx, kvSetTx } from "../helpers/kvStore.js";
import { getAdapter } from "../driver.js";

// Per provider+model facts measured at the provider, which beat the name-based
// estimates in open-sse/providers/capabilities.js:
//   contextWindow  tokens the provider reports for THIS model on THIS provider
//   reasoning      true/false when known
//   contextSource / reasoningSource  "provider" (its /models list) | "tested" (a real probe)
// Written by the import picker (from the provider list) and by the dashboard's
// per-model "Detect" button. key = `${providerAlias}|${modelId}`.
const metaKv = makeKv("modelMeta");

const key = (providerAlias, modelId) => `${providerAlias}|${modelId}`;

export async function getModelMeta() {
  return metaKv.getAll();
}

export async function getModelMetaFor(providerAlias, modelId) {
  return metaKv.get(key(providerAlias, modelId), null);
}

function sameContext(current, previous) {
  return current?.contextRevision === previous?.contextRevision
    && current?.contextWindow === previous?.contextWindow
    && current?.contextSource === previous?.contextSource;
}

// A positive observation may fill the gap left by a concurrent Detect that
// cleared the exact same snapshot. An import or an explicit reset wins.
function canWriteContext(current, previous, source) {
  if (current.contextSource === "tested" && source !== "tested") return false;
  if (previous === undefined || sameContext(current, previous)) return true;
  return previous?.contextSource === "provider"
    && current.contextWindow == null
    && current.contextClearedByDetect === true
    && current.contextRevision === (previous.contextRevision ?? 0) + 1;
}

// Older rows have a single timestamp. Freeze it on the untouched fact before
// advancing checkedAt so a reasoning probe cannot refresh an old window.
function withFactDates(current) {
  const next = { ...current };
  if (current.contextWindow != null) next.contextCheckedAt ??= current.checkedAt ?? "";
  if (typeof current.reasoning === "boolean") next.reasoningCheckedAt ??= current.checkedAt ?? "";
  return next;
}

function mergeMeta(current, { contextWindow, reasoning, source }, { contextBefore } = {}) {
  const writeContext = Number.isSafeInteger(contextWindow) && contextWindow > 0
    && canWriteContext(current, contextBefore, source);
  const writeReasoning = typeof reasoning === "boolean"
    && (current.reasoningSource !== "tested" || source === "tested");
  if (!writeContext && !writeReasoning) return { next: current, changed: false };

  const next = withFactDates(current);
  next.checkedAt = new Date().toISOString();
  if (writeContext) {
    next.contextWindow = contextWindow;
    next.contextSource = source;
    next.contextCheckedAt = next.checkedAt;
    // A concurrent confirmation of the same window also supersedes a Detect.
    next.contextRevision = (current.contextRevision ?? 0) + 1;
    delete next.contextClearedByDetect;
  }
  if (writeReasoning) {
    next.reasoning = reasoning;
    next.reasoningSource = source;
    next.reasoningCheckedAt = next.checkedAt;
  }
  return { next, changed: true };
}

/** Transaction-scoped merge (same semantics as setModelMeta). */
export function setModelMetaTx(db, providerAlias, modelId, facts = {}, options = {}) {
  if (!providerAlias || !modelId) return null;
  const current = kvGetTx(db, "modelMeta", key(providerAlias, modelId), null) || {};
  const { next, changed } = mergeMeta(current, facts, options);
  if (changed) kvSetTx(db, "modelMeta", key(providerAlias, modelId), next);
  return next;
}

/**
 * Merge known facts; null/undefined fields leave the stored value alone.
 * @param {{contextWindow?: number|null, reasoning?: boolean|null, source: "provider"|"tested"}} facts
 * @param {{contextBefore?: object|null}} options Guard context writes with the snapshot taken before listing.
 */
export async function setModelMeta(providerAlias, modelId, facts = {}, options = {}) {
  if (!providerAlias || !modelId) return null;
  const db = await getAdapter();
  return db.transaction(() => setModelMetaTx(db, providerAlias, modelId, facts, options));
}

/**
 * Drop a stored context window that was recorded from `source`, keeping every
 * other fact. Detect calls it when the provider's current listing no longer
 * reports a context: a value recorded earlier as "provider" (including a
 * name-based guess stored before guesses were flagged) must not keep winning.
 * @param {{source: "provider"|"tested", contextBefore?: object|null}} opts
 */
export async function clearModelMetaContext(providerAlias, modelId, { source, contextBefore } = {}) {
  if (!providerAlias || !modelId || !source) return null;
  const db = await getAdapter();
  return db.transaction(() => {
    const current = kvGetTx(db, "modelMeta", key(providerAlias, modelId), null);
    if (!current || current.contextSource !== source
        || (contextBefore !== undefined && !sameContext(current, contextBefore))) {
      return current;
    }
    const { contextWindow: _cw, contextSource: _cs, contextCheckedAt: _date, ...rest } = withFactDates(current);
    const result = {
      ...rest,
      contextClearedByDetect: contextBefore !== undefined && source === "provider",
      contextRevision: (current.contextRevision ?? 0) + 1,
      checkedAt: new Date().toISOString(),
    };
    kvSetTx(db, "modelMeta", key(providerAlias, modelId), result);
    return result;
  });
}
