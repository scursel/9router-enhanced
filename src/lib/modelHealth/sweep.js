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
import {
  getAdapter, getModelGenerationTx, isLeaseHeldTx, getSuspectsTx, setSuspectsTx,
} from "@/lib/db/index.js";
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

    const listing = await listModels(providerId);
    const { storageAlias, models } = listing;
    result.storageAlias = storageAlias;

    // Generation snapshot per model (revalidated at apply time). The
    // listing snapshots generations BEFORE slow live discovery; injected
    // listings without one fall back to reading right now.
    const generations = new Map();
    if (listing.generations && typeof listing.generations === "object") {
      for (const m of models) generations.set(m.id, listing.generations[m.id] ?? 0);
    } else {
      const adapter = await getAdapter();
      for (const m of models) generations.set(m.id, getModelGenerationTx(adapter, storageAlias, m.id));
    }

    // Latest probe evidence per model this run ("candidate" | "ok" |
    // "inconclusive"). On every abort/cancel exit we persist deletions
    // for ok/inconclusive-evidenced models: intervening success must
    // invalidate a day-1 suspect even when the run aborts before apply,
    // or it could falsely confirm days later. Candidate evidence is
    // left untouched (and never added on partial runs).
    const evidence = new Map();
    const invalidateStaleSuspects = async () => {
      const staleIds = [...evidence.entries()]
        .filter(([, kind]) => kind !== "candidate")
        .map(([id]) => id);
      if (staleIds.length === 0) return;
      try {
        const adapter = await getAdapter();
        adapter.transaction(() => {
          if (!isLeaseHeldTx(adapter, providerId, owner)) return;
          const current = { ...getSuspectsTx(adapter, storageAlias) };
          let changed = false;
          for (const id of staleIds) {
            if (current[id]) { delete current[id]; changed = true; }
          }
          if (changed) setSuspectsTx(adapter, storageAlias, current);
        });
      } catch { /* best-effort: cleanup must never mask the abort outcome */ }
    };
    const abortFinish = async (status, extra = {}) => {
      await invalidateStaleSuspects();
      return finish(status, extra);
    };

    emit({ type: "start", total: models.length });

    const candidates = []; // { model, verdict, reasonCode, status, accounts }
    const probedIds = new Set();
    let tested = 0;
    let firstProbed = true;
    let accountStreak = 0;
    let pass1End = now();

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      if (signal?.aborted) return abortFinish("cancelled");

      emit({ type: "testing", id: model.id, pass: 1 });

      if (model.kind !== "llm" && model.kind !== "embedding") {
        result.untestable.push(model.id);
        emit({ type: "tested", id: model.id, pass: 1, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] });
        continue;
      }

      if (tested > 0) await sleep(PROBE_DELAY_MS);
      if (signal?.aborted) return abortFinish("cancelled");

      const probeResult = await probe({ providerId, modelId: model.id, kind: model.kind, signal });
      // An abort that landed during the probe cancels the whole run:
      // nothing from this sweep may be applied afterwards.
      if (signal?.aborted) return abortFinish("cancelled");
      probedIds.add(model.id);
      tested += 1;
      pass1End = now();
      emit({
        type: "tested", id: model.id, pass: 1,
        verdict: probeResult.verdict, reasonCode: probeResult.reasonCode,
        status: probeResult.status ?? null, accounts: probeResult.accounts || [],
      });

      if (!(await renew())) return abortFinish("lease_lost");

      if (probeResult.verdict === "ok") {
        result.ok.push(model.id);
        evidence.set(model.id, "ok");
        accountStreak = 0;
      } else if (probeResult.verdict === "remove" || probeResult.verdict === "disable") {
        candidates.push({ model, verdict: probeResult.verdict, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
        evidence.set(model.id, "candidate");
        accountStreak = 0;
      } else {
        evidence.set(model.id, "inconclusive");
        result.inconclusive.push({
          id: model.id, reasonCode: probeResult.reasonCode,
          status: probeResult.status ?? null, accounts: probeResult.accounts || [],
        });
        if (probeResult.vetoedBy === "account") accountStreak += 1;
        else accountStreak = 0;
        const warmUpAbort = firstProbed
          && (probeResult.vetoedBy === "account" || probeResult.vetoedBy === "transient" || probeResult.vetoedBy === "blocked");
        if (warmUpAbort || accountStreak >= ACCOUNT_STREAK_ABORT) {
          emit({ type: "aborted", reasonCode: probeResult.reasonCode, id: model.id });
          return abortFinish("aborted", { abortReason: probeResult.reasonCode });
        }
      }
      firstProbed = false;
    }

    if (tested >= SUSPICIOUS_MIN_TESTED && candidates.length / Math.max(tested, 1) > SUSPICIOUS_RATIO) {
      emit({ type: "aborted", reasonCode: "suspicious" });
      return abortFinish("suspicious");
    }

    let confirmed = [];
    let suspectsPayload;

    if (mode === "daily") {
      const loaded = await loadSuspects(storageAlias);
      // Merge, don't replace: suspects for models NOT tested today (e.g.
      // import-only candidates) survive. Tested models are rewritten from
      // today's evidence; confirmation requires the same source ("sweep")
      // and the same model generation as when first suspected.
      const merged = { ...(loaded || {}) };
      const reported = [];
      for (const c of candidates) {
        const id = c.model.id;
        const generation = generations.get(id) ?? 0;
        const suspect = merged[id];
        const sameChain = suspect
          && suspect.verdict === c.verdict
          && suspect.source === "sweep"
          && suspect.generation === generation;
        const isConfirmed = sameChain && isEarlierLocalDay(suspect.firstSeenAt, now());
        if (isConfirmed) {
          confirmed.push(c);
          delete merged[id];
        } else {
          merged[id] = {
            verdict: c.verdict,
            reasonCode: c.reasonCode,
            firstSeenAt: sameChain && suspect.firstSeenAt ? suspect.firstSeenAt : new Date(now()).toISOString(),
            source: "sweep",
            generation,
          };
          reported.push({ id, verdict: c.verdict, reasonCode: c.reasonCode });
        }
      }
      // Tested but not a candidate (ok/inconclusive today): stale evidence.
      for (const id of result.ok) delete merged[id];
      for (const entry of result.inconclusive) delete merged[entry.id];
      suspectsPayload = { alias: storageAlias, map: merged };
      result.suspects = reported;
    } else {
      // Manual: wait out the confirmation gap, renewing while waiting.
      // No candidates → nothing to confirm → no pointless 60s wait.
      if (candidates.length > 0) {
        const waitUntil = pass1End + CONFIRM_MIN_GAP_MS;
        let remaining = waitUntil - now();
        while (remaining > 0) {
          if (signal?.aborted) return abortFinish("cancelled");
          await sleep(Math.min(remaining, 30000));
          if (!(await renew())) return abortFinish("lease_lost");
          remaining = waitUntil - now();
        }
      }

      let pass2Probed = 0;
      let pass2AccountStreak = 0;
      for (const c of candidates) {
        if (signal?.aborted) return abortFinish("cancelled");
        emit({ type: "testing", id: c.model.id, pass: 2 });
        if (pass2Probed > 0) await sleep(PROBE_DELAY_MS);
        if (signal?.aborted) return abortFinish("cancelled");
        const probeResult = await probe({ providerId, modelId: c.model.id, kind: c.model.kind, signal });
        // Cancellation during the final pass-2 probe must not commit
        // confirmations gathered earlier in pass 2.
        if (signal?.aborted) return abortFinish("cancelled");
        pass2Probed += 1;
        if (probeResult.vetoedBy === "account") pass2AccountStreak += 1;
        else pass2AccountStreak = 0;
        emit({
          type: "tested", id: c.model.id, pass: 2,
          verdict: probeResult.verdict, reasonCode: probeResult.reasonCode,
          status: probeResult.status ?? null, accounts: probeResult.accounts || [],
        });
        if (!(await renew())) return abortFinish("lease_lost");
        if (pass2AccountStreak >= ACCOUNT_STREAK_ABORT) {
          emit({ type: "aborted", reasonCode: probeResult.reasonCode, id: c.model.id });
          evidence.set(c.model.id, "inconclusive");
          return abortFinish("aborted", { abortReason: probeResult.reasonCode });
        }
        if (probeResult.verdict === c.verdict) {
          confirmed.push(c);
          evidence.set(c.model.id, "candidate");
        } else if (probeResult.verdict === "ok") {
          result.ok.push(c.model.id);
          evidence.set(c.model.id, "ok");
        } else if (probeResult.verdict === "remove" || probeResult.verdict === "disable") {
          // Different definitive verdict in pass 2 — not identical, not applied.
          result.inconclusive.push({ id: c.model.id, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
          evidence.set(c.model.id, "inconclusive");
        } else {
          result.inconclusive.push({ id: c.model.id, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
          evidence.set(c.model.id, "inconclusive");
        }
      }
    }

    if (mode === "manual") {
      // Manual evidence supersedes stale suspects for probed models: ok /
      // inconclusive today (or applied) clears the entry; untested models
      // keep theirs. Best-effort — a load failure leaves suspects untouched.
      try {
        const loaded = await loadSuspects(storageAlias);
        const pruned = { ...(loaded || {}) };
        for (const id of probedIds) delete pruned[id];
        suspectsPayload = { alias: storageAlias, map: pruned };
      } catch { /* suspects untouched */ }
    }

    // Final cancellation gate: an abort landing after the last probe but
    // before apply still cancels — nothing from this sweep is committed.
    if (signal?.aborted) return abortFinish("cancelled");

    emit({ type: "applying" });
    const actions = confirmed.map((c) => ({
      id: c.model.id,
      type: c.model.type,
      source: c.model.source,
      shadowedSources: c.model.shadowedSources || [],
      action: c.verdict === "remove" ? "remove" : "disable",
      reasonCode: c.reasonCode,
      status: c.status,
      accounts: c.accounts || [],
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
      removed: (applyResult.removed || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
      disabled: (applyResult.disabled || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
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
