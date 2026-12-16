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
//
// Automatic remove/disable needs an allowlisted signature verdict from
// every account (classifier + verdict layers) confirmed twice. Everything
// "probably" off becomes a review entry (see review.js) — daily runs add
// to that list but never act on it.
//
// Suspects and review entries are keyed by (id, type): an action or a
// verdict for one type never suppresses, confirms or blocks the other,
// and conflicting verdicts for the same id across types decline to act.
import { randomUUID } from "node:crypto";
import {
  getAdapter, getModelGenerationTx, isLeaseHeldTx, getSuspectsTx, setSuspectsTx,
  getReviewEntries,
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

const keyOf = (id, type) => `${id}\u0000${type || "llm"}`;

function parseKey(key) {
  const sep = key.indexOf("\u0000");
  return sep >= 0
    ? { id: key.slice(0, sep), type: key.slice(sep + 1) }
    : { id: key, type: "llm" };
}

// Delete the (id,type) suspect; also delete a legacy bare-id key when no
// composite key for that id remains (legacy entries are type-agnostic).
function deleteSuspect(map, id, type) {
  delete map[keyOf(id, type)];
  const prefix = `${id}\u0000`;
  if (!Object.keys(map).some((k) => k.startsWith(prefix))) delete map[id];
}

function findSuspect(map, id, type) {
  const composite = map[keyOf(id, type)];
  return composite !== undefined ? { entry: composite, legacy: false } : { entry: map[id], legacy: map[id] !== undefined };
}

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
  const loadReviewEntries = deps.getReviewEntries || getReviewEntries;

  let storageAlias = resolveStorageAlias(providerId);
  const result = {
    providerId,
    storageAlias,
    status: "applied",
    ok: [],
    removed: [],
    disabled: [],
    suspects: [],
    review: [],
    reviewPending: 0,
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

  // Latest probe evidence per (id,type) this run ("candidate" | "ok" |
  // "inconclusive" | "review"). On every abort/cancel/throw exit we
  // persist deletions for non-candidate evidence: intervening success
  // must invalidate a day-1 suspect even when the run never reaches
  // apply, or it could falsely confirm days later. Candidate evidence
  // is left untouched (and never added on partial runs).
  const evidence = new Map();
  const probedKeys = new Set();
  const invalidateStaleSuspects = async () => {
    const staleKeys = [...evidence.entries()]
      .filter(([, kind]) => kind !== "candidate")
      .map(([key]) => key);
    if (staleKeys.length === 0) return;
    try {
      const adapter = await getAdapter();
      adapter.transaction(() => {
        if (!isLeaseHeldTx(adapter, providerId, owner)) return;
        const current = { ...getSuspectsTx(adapter, storageAlias) };
        let changed = false;
        for (const key of staleKeys) {
          const { id, type } = parseKey(key);
          const before = Object.keys(current).length;
          deleteSuspect(current, id, type);
          if (Object.keys(current).length !== before) changed = true;
        }
        if (changed) setSuspectsTx(adapter, storageAlias, current);
      });
    } catch { /* best-effort: cleanup must never mask the abort outcome */ }
  };
  const abortFinish = async (status, extra = {}) => {
    await invalidateStaleSuspects();
    return finish(status, extra);
  };

  try {
    if (!(await hasUsable(providerId))) return abortFinish("no_accounts");

    const listing = await listModels(providerId);
    const { models } = listing;
    storageAlias = listing.storageAlias;
    result.storageAlias = storageAlias;

    // Generation snapshot per (id,type) (revalidated at apply time). The
    // listing snapshots generations BEFORE slow live discovery; injected
    // listings without one fall back to reading right now (by id — the
    // generation counter itself is per-id in the DB).
    const generations = new Map();
    if (listing.generations && typeof listing.generations === "object") {
      for (const m of models) generations.set(keyOf(m.id, m.type), listing.generations[m.id] ?? 0);
    } else {
      const adapter = await getAdapter();
      for (const m of models) generations.set(keyOf(m.id, m.type), getModelGenerationTx(adapter, storageAlias, m.id));
    }

    emit({ type: "start", total: models.length });

    const candidates = []; // { model, verdict, reasonCode, status, accounts }
    const reviewVerdicts = []; // { model, reasonCode, status }
    let tested = 0;
    let firstProbed = true;
    let accountStreak = 0;
    let pass1End = now();

    for (let i = 0; i < models.length; i++) {
      const model = models[i];
      const key = keyOf(model.id, model.type);
      if (signal?.aborted) return abortFinish("cancelled");

      emit({ type: "testing", id: model.id, pass: 1 });

      if (model.kind !== "llm" && model.kind !== "embedding") {
        result.untestable.push(model.id);
        emit({ type: "tested", id: model.id, pass: 1, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] });
        continue;
      }

      if (tested > 0) await sleep(PROBE_DELAY_MS);
      if (signal?.aborted) return abortFinish("cancelled");

      let probeResult;
      try {
        probeResult = await probe({ providerId, modelId: model.id, kind: model.kind, signal });
      } catch (e) {
        // A thrown probe still records evidence: this model gave no
        // candidate verdict today, so any day-1 suspect for it is stale.
        evidence.set(key, "inconclusive");
        throw e;
      }
      // An abort that landed during the probe cancels the whole run:
      // nothing from this sweep may be applied afterwards.
      if (signal?.aborted) return abortFinish("cancelled");
      probedKeys.add(key);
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
        evidence.set(key, "ok");
        accountStreak = 0;
      } else if (probeResult.verdict === "remove" || probeResult.verdict === "disable") {
        candidates.push({ model, verdict: probeResult.verdict, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
        evidence.set(key, "candidate");
        accountStreak = 0;
      } else if (probeResult.verdict === "review") {
        // Probably discontinued / probably not in plan, but not proven by
        // an allowlisted signature: record for the user, never act.
        reviewVerdicts.push({ model, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null });
        result.review.push({ id: model.id, type: model.type || "llm", reasonCode: probeResult.reasonCode, status: probeResult.status ?? null });
        evidence.set(key, "inconclusive");
        accountStreak = 0;
      } else {
        evidence.set(key, "inconclusive");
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

    // Conflicting verdicts for the same id across types (e.g. llm says
    // remove, embedding says disable) decline to act on either.
    const verdictsById = new Map();
    for (const c of candidates) {
      const set = verdictsById.get(c.model.id) || new Set();
      set.add(c.verdict);
      verdictsById.set(c.model.id, set);
    }
    const conflictedIds = new Set(
      [...verdictsById.entries()].filter(([, set]) => set.size > 1).map(([id]) => id),
    );
    let usableCandidates = candidates;
    if (conflictedIds.size > 0) {
      usableCandidates = [];
      for (const c of candidates) {
        if (conflictedIds.has(c.model.id)) {
          result.inconclusive.push({
            id: c.model.id, reasonCode: "conflicting_verdicts",
            status: c.status ?? null, accounts: c.accounts || [],
          });
          evidence.set(keyOf(c.model.id, c.model.type), "inconclusive");
        } else {
          usableCandidates.push(c);
        }
      }
    }

    if (tested >= SUSPICIOUS_MIN_TESTED && usableCandidates.length / Math.max(tested, 1) > SUSPICIOUS_RATIO) {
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
      for (const c of usableCandidates) {
        const id = c.model.id;
        const type = c.model.type || "llm";
        const key = keyOf(id, type);
        const generation = generations.get(key) ?? 0;
        const { entry: suspect, legacy } = findSuspect(merged, id, type);
        const sameChain = suspect
          && suspect.verdict === c.verdict
          && suspect.source === "sweep"
          && suspect.generation === generation;
        const isConfirmed = sameChain && isEarlierLocalDay(suspect.firstSeenAt, now());
        if (isConfirmed) {
          confirmed.push(c);
          deleteSuspect(merged, id, type);
        } else {
          if (legacy) delete merged[id];
          merged[key] = {
            verdict: c.verdict,
            reasonCode: c.reasonCode,
            firstSeenAt: sameChain && suspect.firstSeenAt ? suspect.firstSeenAt : new Date(now()).toISOString(),
            source: "sweep",
            generation,
          };
          reported.push({ id, type, verdict: c.verdict, reasonCode: c.reasonCode });
        }
      }
      // Tested but not a candidate (ok/inconclusive/review/conflicted
      // today): stale evidence.
      for (const [key, kind] of evidence) {
        if (kind === "candidate" && usableCandidates.some((c) => keyOf(c.model.id, c.model.type) === key)) continue;
        const { id, type } = parseKey(key);
        deleteSuspect(merged, id, type);
      }
      suspectsPayload = { alias: storageAlias, map: merged };
      result.suspects = reported;
    } else {
      // Manual: wait out the confirmation gap, renewing while waiting.
      // No candidates → nothing to confirm → no pointless 60s wait.
      if (usableCandidates.length > 0) {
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
      for (const c of usableCandidates) {
        const key = keyOf(c.model.id, c.model.type);
        if (signal?.aborted) return abortFinish("cancelled");
        emit({ type: "testing", id: c.model.id, pass: 2 });
        if (pass2Probed > 0) await sleep(PROBE_DELAY_MS);
        if (signal?.aborted) return abortFinish("cancelled");
        let probeResult;
        try {
          probeResult = await probe({ providerId, modelId: c.model.id, kind: c.model.kind, signal });
        } catch (e) {
          evidence.set(key, "inconclusive");
          throw e;
        }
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
          evidence.set(key, "inconclusive");
          return abortFinish("aborted", { abortReason: probeResult.reasonCode });
        }
        if (probeResult.verdict === c.verdict) {
          confirmed.push(c);
          evidence.set(key, "candidate");
        } else if (probeResult.verdict === "ok") {
          result.ok.push(c.model.id);
          evidence.set(key, "ok");
        } else {
          // Different definitive verdict, review, or veto in pass 2 —
          // not identical, not applied.
          result.inconclusive.push({ id: c.model.id, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
          evidence.set(key, "inconclusive");
          if (probeResult.verdict === "review") {
            reviewVerdicts.push({ model: c.model, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null });
            if (!result.review.some((r) => r.id === c.model.id && r.type === (c.model.type || "llm"))) {
              result.review.push({ id: c.model.id, type: c.model.type || "llm", reasonCode: probeResult.reasonCode, status: probeResult.status ?? null });
            }
          }
        }
      }
    }

    if (mode === "manual") {
      // Manual evidence supersedes stale suspects for probed models: ok /
      // inconclusive / review today (or applied) clears the entry;
      // untested models keep theirs. Best-effort — a load failure leaves
      // suspects untouched.
      try {
        const loaded = await loadSuspects(storageAlias);
        const pruned = { ...(loaded || {}) };
        for (const key of probedKeys) {
          const { id, type } = parseKey(key);
          deleteSuspect(pruned, id, type);
        }
        suspectsPayload = { alias: storageAlias, map: pruned };
      } catch { /* suspects untouched */ }
    }

    // Review list merge (both modes): entries for models tested today are
    // rewritten from today's evidence (review verdicts upserted; ok /
    // inconclusive / applied models drop out); untested entries survive.
    // Daily runs only ADD here — they never act on the review list.
    let reviewPayload;
    try {
      const existing = await loadReviewEntries(storageAlias);
      const mergedReview = (existing || []).filter(
        (e) => !probedKeys.has(keyOf(e.id, e.type)),
      );
      for (const rv of reviewVerdicts) {
        const entry = {
          id: rv.model.id,
          type: rv.model.type || "llm",
          reasonCode: rv.reasonCode,
          status: rv.status ?? null,
          at: new Date(now()).toISOString(),
        };
        const at = mergedReview.findIndex((e) => e.id === entry.id && (e.type || "llm") === entry.type);
        if (at >= 0) mergedReview[at] = entry;
        else mergedReview.push(entry);
      }
      reviewPayload = { alias: storageAlias, entries: mergedReview };
      result.reviewPending = mergedReview.length;
    } catch { /* review list untouched on load failure */ }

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
      generation: generations.get(keyOf(c.model.id, c.model.type)) ?? 0,
    }));

    const applyResult = await apply({
      providerId,
      storageAlias,
      leaseOwner: owner,
      actions,
      signal,
      ...(suspectsPayload ? { suspects: suspectsPayload } : {}),
      ...(reviewPayload ? { review: reviewPayload } : {}),
    });

    // An abort that landed while apply was starting (its callback awaited
    // the adapter) must not commit: apply reports "cancelled" and wrote
    // nothing; still invalidate stale suspects from today's evidence.
    if (applyResult.status === "cancelled" || signal?.aborted) {
      return abortFinish("cancelled");
    }
    if (applyResult.status === "lease_lost") return finish("lease_lost");

    return finish("applied", {
      removed: (applyResult.removed || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
      disabled: (applyResult.disabled || []).map((a) => ({ id: a.id, reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
      combosChanged: applyResult.combosChanged || [],
      combosSkipped: applyResult.combosSkipped || [],
      aliasesRemoved: applyResult.aliasesRemoved || [],
    });
  } catch (e) {
    // Any thrown probe / listing failure still invalidates stale suspect
    // evidence recorded so far before the error propagates.
    await invalidateStaleSuspects();
    throw e;
  } finally {
    if (ownLease) {
      try { await releaseLease(providerId, owner); } catch { /* release is best-effort */ }
    }
  }
}
