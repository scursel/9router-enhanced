// Model-health sweep orchestrator.
//
// Manual mode (health button): probe every model on every eligible account,
// then re-probe candidates after a ≥60s gap and apply only identical
// verdicts. Daily mode: a candidate verdict is persisted as a suspect and
// only applied when the same verdict was first seen on an earlier local
// calendar day. Safety breakers (warm-up abort, account-streak abort,
// suspicious-ratio abort) stop the run before anything is applied. The
// caller owns the provider lease (acquired before anything else); when no
// leaseOwner is passed the sweep acquires and releases its own.
import { randomUUID } from "node:crypto";
import { getAdapter, getModelGenerationTx } from "@/lib/db/index.js";
import { hasUsableAccount } from "@/sse/services/auth.js";
import {
  acquireProviderLease,
  renewProviderLease,
  releaseProviderLease,
  getSuspects,
} from "@/lib/db/index.js";
import { probeModelAllAccounts } from "./probe.js";
import { listModelsToTest, resolveStorageAlias } from "./models.js";
import { applySweepActions } from "./apply.js";
import {
  PROBE_DELAY_MS,
  CONFIRM_MIN_GAP_MS,
  ACCOUNT_STREAK_ABORT,
  SUSPICIOUS_RATIO,
  SUSPICIOUS_MIN_TESTED,
  LEASE_TTL_MS,
} from "./constants.js";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isEarlierLocalDay(iso, nowMs) {
  const a = new Date(iso);
  const b = new Date(nowMs);
  const dayA = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  const dayB = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return dayA < dayB;
}

export async function runModelHealthSweep({ providerId, mode = "manual", leaseOwner = null, signal = null, onEvent = null, deps = {} } = {}) {
  const sleep = deps.sleep || defaultSleep;
  const now = deps.now || (() => Date.now());
  const probe = deps.probeModelAllAccounts || probeModelAllAccounts;
  const apply = deps.applySweepActions || applySweepActions;
  const listModels = deps.listModelsToTest || listModelsToTest;
  const hasUsable = deps.hasUsableAccount || hasUsableAccount;
  const acquireLease = deps.acquireProviderLease || acquireProviderLease;
  const renewLease = deps.renewProviderLease || renewProviderLease;
  const releaseLease = deps.releaseProviderLease || releaseProviderLease;
  const loadSuspects = deps.getSuspects || getSuspects;

  const storageAliasFallback = resolveStorageAlias(providerId);
  const result = {
    providerId,
    storageAlias: storageAliasFallback,
    status: "applied",
    ok: [],
    removed: [],
    disabled: [],
    suspects: [],
    inconclusive: [],
    untestable: [],
    combosChanged: [],
    combosSkipped: [],
    aliasesRemoved: [],
  };

  const emit = (event) => {
    if (!onEvent) return;
    try { onEvent(event); } catch { /* listener errors never stop the sweep */ }
  };
  const finish = (status, extra = {}) => {
    Object.assign(result, extra, { status });
    emit({ type: "done", result });
    return result;
  };

  // Lease: caller-owned when leaseOwner is passed; otherwise acquire here.
  let owner = leaseOwner;
  let ownLease = false;
  if (!owner) {
    owner = `${mode === "daily" ? "health-daily" : "health-manual"}:${randomUUID()}`;
    const acquired = await acquireLease(providerId, owner, LEASE_TTL_MS);
    if (!acquired) return finish("busy");
    ownLease = true;
  }
  const renew = async () => renewLease(providerId, owner, LEASE_TTL_MS);

  try {
    if (!(await hasUsable(providerId))) return finish("no_accounts");

    const { storageAlias, models } = await listModels(providerId);
    result.storageAlias = storageAlias;

    // Generation snapshot per model (revalidated at apply time).
    const adapter = await getAdapter();
    const generations = new Map();
    for (const m of models) generations.set(m.id, getModelGenerationTx(adapter, storageAlias, m.id));

    emit({ type: "start", total: models.length });

    const candidates = []; // { model, verdict, reasonCode, status }
    let tested = 0;
    let firstProbed = true;
    let accountStreak = 0;
    let pass1End = now();

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      if (signal?.aborted) return finish("cancelled");

      emit({ type: "testing", id: model.id, pass: 1 });

      if (model.kind !== "llm" && model.kind !== "embedding") {
        result.untestable.push(model.id);
        emit({ type: "tested", id: model.id, pass: 1, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] });
        continue;
      }

      if (tested > 0) await sleep(PROBE_DELAY_MS);
      if (signal?.aborted) return finish("cancelled");

      const probeResult = await probe({ providerId, modelId: model.id, kind: model.kind, signal });
      tested += 1;
      pass1End = now();
      emit({
        type: "tested", id: model.id, pass: 1,
        verdict: probeResult.verdict, reasonCode: probeResult.reasonCode,
        status: probeResult.status ?? null, accounts: probeResult.accounts || [],
      });

      if (!(await renew())) return finish("lease_lost");

      if (probeResult.verdict === "ok") {
        result.ok.push(model.id);
        accountStreak = 0;
      } else if (probeResult.verdict === "remove" || probeResult.verdict === "disable") {
        candidates.push({ model, verdict: probeResult.verdict, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null });
        accountStreak = 0;
      } else {
        result.inconclusive.push({
          id: model.id, reasonCode: probeResult.reasonCode,
          status: probeResult.status ?? null, accounts: probeResult.accounts || [],
        });
        if (probeResult.vetoedBy === "account") accountStreak += 1;
        else accountStreak = 0;
        const warmUpAbort = firstProbed
          && (probeResult.vetoedBy === "account" || probeResult.vetoedBy === "transient" || probeResult.vetoedBy === "blocked");
        if (warmUpAbort || accountStreak >= ACCOUNT_STREAK_ABORT) {
          return finish("aborted", { abortReason: probeResult.reasonCode });
        }
      }
      firstProbed = false;
    }

    if (tested >= SUSPICIOUS_MIN_TESTED && candidates.length / Math.max(tested, 1) > SUSPICIOUS_RATIO) {
      return finish("suspicious");
    }

    let confirmed = [];
    let suspectsPayload;
    let newSuspects = {};

    if (mode === "daily") {
      const loaded = await loadSuspects(storageAlias);
      const candidateIds = new Set(candidates.map((c) => c.model.id));
      for (const c of candidates) {
        const suspect = loaded[c.model.id];
        const isConfirmed = suspect
          && suspect.verdict === c.verdict
          && isEarlierLocalDay(suspect.firstSeenAt, now());
        if (isConfirmed) {
          confirmed.push(c);
        } else {
          newSuspects[c.model.id] = {
            verdict: c.verdict,
            reasonCode: c.reasonCode,
            firstSeenAt: suspect?.verdict === c.verdict && suspect.firstSeenAt ? suspect.firstSeenAt : new Date(now()).toISOString(),
            source: "sweep",
          };
        }
      }
      // Suspects not re-confirmed today (model ok/none/untestable/gone) drop out.
      suspectsPayload = { alias: storageAlias, map: newSuspects };
      result.suspects = Object.entries(newSuspects).map(([id, s]) => ({ id, verdict: s.verdict, reasonCode: s.reasonCode }));
    } else {
      // Manual: wait out the confirmation gap, renewing while waiting.
      const waitUntil = pass1End + CONFIRM_MIN_GAP_MS;
      let remaining = waitUntil - now();
      while (remaining > 0) {
        if (signal?.aborted) return finish("cancelled");
        await sleep(Math.min(remaining, 30000));
        if (!(await renew())) return finish("lease_lost");
        remaining = waitUntil - now();
      }

      let pass2Probed = 0;
      for (const c of candidates) {
        if (signal?.aborted) return finish("cancelled");
        emit({ type: "testing", id: c.model.id, pass: 2 });
        if (pass2Probed > 0) await sleep(PROBE_DELAY_MS);
        if (signal?.aborted) return finish("cancelled");
        const probeResult = await probe({ providerId, modelId: c.model.id, kind: c.model.kind, signal });
        pass2Probed += 1;
        emit({
          type: "tested", id: c.model.id, pass: 2,
          verdict: probeResult.verdict, reasonCode: probeResult.reasonCode,
          status: probeResult.status ?? null, accounts: probeResult.accounts || [],
        });
        if (!(await renew())) return finish("lease_lost");
        if (probeResult.verdict === c.verdict) {
          confirmed.push(c);
        } else if (probeResult.verdict === "ok") {
          result.ok.push(c.model.id);
        } else if (probeResult.verdict === "remove" || probeResult.verdict === "disable") {
          // Different definitive verdict in pass 2 — not identical, not applied.
          result.inconclusive.push({ id: c.model.id, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
        } else {
          result.inconclusive.push({ id: c.model.id, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
        }
      }
    }

    emit({ type: "applying" });
    const actions = confirmed.map((c) => ({
      id: c.model.id,
      type: c.model.type,
      source: c.model.source,
      action: c.verdict === "remove" ? "remove" : "disable",
      reasonCode: c.reasonCode,
      status: c.status,
      generation: generations.get(c.model.id) ?? 0,
    }));

    const applyResult = await apply({
      providerId,
      storageAlias,
      leaseOwner: owner,
      actions,
      ...(suspectsPayload ? { suspects: suspectsPayload } : {}),
    });

    if (applyResult.status === "lease_lost") return finish("lease_lost");

    return finish("applied", {
      removed: (applyResult.removed || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null })),
      disabled: (applyResult.disabled || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null })),
      combosChanged: applyResult.combosChanged || [],
      combosSkipped: applyResult.combosSkipped || [],
      aliasesRemoved: applyResult.aliasesRemoved || [],
    });
  } finally {
    if (ownLease) {
      try { await releaseLease(providerId, owner); } catch { /* release is best-effort */ }
    }
  }
}
