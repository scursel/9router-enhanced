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
// Automatic REMOVE needs, on every eligible account: a veto-clean
// not-found probe failure AND absence from that account's freshly
// fetched live catalog (catalog.js), confirmed twice (both passes
// re-fetch the catalogs). Custom-origin models and suspicious-catalog
// runs go to review instead. Disable is never automatic: plan-looking
// evidence becomes a review entry (see review.js) — daily runs add to
// that list but never act on it.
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
import { fetchProviderCatalogs as defaultFetchProviderCatalogs } from "./catalog.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import {
  PROBE_DELAY_MS,
  CONFIRM_MIN_GAP_MS,
  ACCOUNT_STREAK_ABORT,
  SUSPICIOUS_RATIO,
  SUSPICIOUS_MIN_TESTED,
  CATALOG_ABSENCE_MAX_COUNT,
  CATALOG_ABSENCE_MAX_FRACTION,
  CATALOG_ABSENCE_FRACTION_MIN_KNOWN,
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

// Delete the (id,type) suspect and any legacy bare-id key for the id:
// bare entries are type-agnostic leftovers and must never confirm (or
// linger) once the id has been tested under the (id,type) scheme.
function deleteSuspect(map, id, type) {
  delete map[keyOf(id, type)];
  delete map[id];
}

// Legacy bare-id entries are reported (`legacy: true`) but NEVER
// returned as confirmable evidence: a bare chain recorded for one type
// must not confirm an action on another (audit round 4).
function findSuspect(map, id, type) {
  const composite = map[keyOf(id, type)];
  const legacy = composite === undefined && map[id] !== undefined;
  return { entry: composite, legacy };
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
  const fetchCatalogs = deps.fetchProviderCatalogs || defaultFetchProviderCatalogs;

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
    catalogSuspicious: false,
    revalidationDropped: [],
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

  // Fresh catalogs for this pass; any failure degrades to [] so the
  // real probe can never assemble removal proof this pass.
  const safeFetchCatalogs = async (modelHint) => {
    try {
      const out = await fetchCatalogs(providerId, { signal, modelId: modelHint || "" });
      return Array.isArray(out) ? out : [];
    } catch { return []; }
  };

  // Latest probe evidence per (id,type) this run ("candidate" | "ok" |
  // "inconclusive" | "review"). On every abort/cancel/throw exit we
  // persist deletions for non-candidate evidence: intervening success
  // must invalidate a day-1 suspect even when the run never reaches
  // apply, or it could falsely confirm days later. Candidate evidence
  // is left untouched (and never added on partial runs).
  const evidence = new Map();
  const probedKeys = new Set();
  // Evidence kind for an observation, recorded IMMEDIATELY when a probe
  // resolves — before abort checks, emits, or lease renewals that may
  // throw and would otherwise lose today's evidence (audit round 4).
  const evidenceKindFor = (verdict, model) => {
    if (verdict === "ok") return "ok";
    if (verdict === "remove" && model?.source !== "custom") return "candidate";
    return "inconclusive";
  };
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

    // Fresh live catalogs for pass 1 (refetched for pass 2 below):
    // removal proof needs absence on every account in BOTH passes.
    const firstTestable = models.find((m) => m.kind === "llm" || m.kind === "embedding");
    let catalogs = firstTestable ? await safeFetchCatalogs(firstTestable.id) : [];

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
        probeResult = await probe({ providerId, modelId: model.id, kind: model.kind, signal, catalogs });
      } catch (e) {
        // A thrown probe still records evidence: this model gave no
        // candidate verdict today, so any day-1 suspect for it is stale.
        evidence.set(key, "inconclusive");
        throw e;
      }
      // Record the observation immediately (before abort/renewal paths
      // that may throw), then: an abort that landed during the probe
      // cancels the whole run — nothing may be applied afterwards.
      probedKeys.add(key);
      evidence.set(key, evidenceKindFor(probeResult.verdict, model));
      if (signal?.aborted) return abortFinish("cancelled");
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
      } else if (probeResult.verdict === "remove" && model.source === "custom") {
        // User-added custom models are never auto-removed (their origin
        // is the user, not the provider catalog) — review only.
        reviewVerdicts.push({ model, reasonCode: "possibly_discontinued", status: probeResult.status ?? null });
        result.review.push({ id: model.id, type: model.type || "llm", reasonCode: "possibly_discontinued", status: probeResult.status ?? null });
        evidence.set(key, "inconclusive");
        accountStreak = 0;
      } else if (probeResult.verdict === "remove") {
        candidates.push({ model, verdict: probeResult.verdict, reasonCode: probeResult.reasonCode, status: probeResult.status ?? null, accounts: probeResult.accounts || [] });
        evidence.set(key, "candidate");
        accountStreak = 0;
      } else if (probeResult.verdict === "disable") {
        // Defensive: the real probe never emits "disable" anymore
        // (plan evidence is review-grade). If one ever arrives, it is
        // recorded for the user, never applied.
        reviewVerdicts.push({ model, reasonCode: "possibly_not_in_plan", status: probeResult.status ?? null });
        result.review.push({ id: model.id, type: model.type || "llm", reasonCode: "possibly_not_in_plan", status: probeResult.status ?? null });
        evidence.set(key, "inconclusive");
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

    // Catalog sanity: if the absence set would swallow a large share
    // of the provider's known models, the fetched catalog itself is
    // suspect (partial listing, wrong endpoint, outage). No automatic
    // action this run — every candidate becomes a review entry.
    {
      const absenceIds = new Set(usableCandidates.map((c) => c.model.id));
      if (absenceIds.size > 0) {
        const knownIds = new Set(models.map((m) => m.id));
        try {
          for (const m of getModelsByProviderId(providerId)) {
            if (m?.id) knownIds.add(m.id);
          }
        } catch { /* listing ids alone still bound the fraction */ }
        const suspiciousCatalog = absenceIds.size >= CATALOG_ABSENCE_MAX_COUNT
          || (knownIds.size >= CATALOG_ABSENCE_FRACTION_MIN_KNOWN
            && absenceIds.size > CATALOG_ABSENCE_MAX_FRACTION * knownIds.size);
        if (suspiciousCatalog) {
          result.catalogSuspicious = true;
          emit({ type: "catalog_suspicious", count: absenceIds.size });
          for (const c of usableCandidates) {
            reviewVerdicts.push({ model: c.model, reasonCode: "possibly_discontinued", status: c.status ?? null });
            if (!result.review.some((r) => r.id === c.model.id && r.type === (c.model.type || "llm"))) {
              result.review.push({ id: c.model.id, type: c.model.type || "llm", reasonCode: "possibly_discontinued", status: c.status ?? null });
            }
            evidence.set(keyOf(c.model.id, c.model.type), "inconclusive");
          }
          usableCandidates = [];
        }
      }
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

      // Absence must hold on BOTH passes: refetch fresh catalogs now.
      if (usableCandidates.length > 0) {
        catalogs = await safeFetchCatalogs(usableCandidates[0].model.id);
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
          probeResult = await probe({ providerId, modelId: c.model.id, kind: c.model.kind, signal, catalogs });
        } catch (e) {
          evidence.set(key, "inconclusive");
          throw e;
        }
        // Record immediately (see pass 1), then: cancellation during
        // the final pass-2 probe must not commit confirmations
        // gathered earlier in pass 2.
        probedKeys.add(key);
        evidence.set(key, evidenceKindFor(probeResult.verdict, c.model));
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
          if (probeResult.verdict === "review" || probeResult.verdict === "disable") {
            const reviewReason = probeResult.verdict === "disable" ? "possibly_not_in_plan" : probeResult.reasonCode;
            reviewVerdicts.push({ model: c.model, reasonCode: reviewReason, status: probeResult.status ?? null });
            if (!result.review.some((r) => r.id === c.model.id && r.type === (c.model.type || "llm"))) {
              result.review.push({ id: c.model.id, type: c.model.type || "llm", reasonCode: reviewReason, status: probeResult.status ?? null });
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

    // Review list merge: today's review verdicts are upserted. Pending
    // entries the user has not decided SURVIVE a daily run untouched
    // (an ok/inconclusive daily result must never delete a pending
    // review); a manual retest is fresh user-requested evidence and
    // supersedes pending entries for models probed today.
    let reviewPayload;
    try {
      const existing = await loadReviewEntries(storageAlias);
      const mergedReview = mode === "daily"
        ? [...(existing || [])]
        : (existing || []).filter((e) => !probedKeys.has(keyOf(e.id, e.type)));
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

    // Type isolation (sweep side): id-wide effects (the disabled
    // registry, alias deletion, combo pruning) are only safe when
    // EVERY type of the id in the listing is confirmed for the same
    // action. Annotate each confirmed candidate; apply.js then keeps
    // per-type effects only (custom record delete + type tombstone)
    // and drops/reports id-wide ones for incomplete ids.
    {
      const typesById = new Map();
      for (const m of models) {
        const set = typesById.get(m.id) || new Set();
        set.add(m.type || "llm");
        typesById.set(m.id, set);
      }
      const confirmedById = new Map();
      for (const c of confirmed) {
        const entry = confirmedById.get(c.model.id) || { types: new Set(), verdicts: new Set() };
        entry.types.add(c.model.type || "llm");
        entry.verdicts.add(c.verdict);
        confirmedById.set(c.model.id, entry);
      }
      for (const c of confirmed) {
        const allTypes = typesById.get(c.model.id);
        const entry = confirmedById.get(c.model.id);
        const complete = !!(allTypes && [...allTypes].every((t) => entry.types.has(t)) && entry.verdicts.size === 1);
        c.idWideConfirmed = complete;
        if (!complete && c.model.source !== "custom") {
          result.inconclusive.push({ id: c.model.id, type: c.model.type || "llm", reasonCode: "conflicting_verdicts", status: c.status ?? null, accounts: c.accounts || [] });
          evidence.set(keyOf(c.model.id, c.model.type), "inconclusive");
        }
      }
    }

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
      idWideConfirmed: c.idWideConfirmed === true,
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
      removed: (applyResult.removed || []).map((a) => ({ id: a.id, type: a.type || "llm", reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
      disabled: (applyResult.disabled || []).map((a) => ({ id: a.id, type: a.type || "llm", reasonCode: a.reasonCode, status: a.status ?? null, accounts: a.accounts || [] })),
      combosChanged: applyResult.combosChanged || [],
      combosSkipped: applyResult.combosSkipped || [],
      aliasesRemoved: applyResult.aliasesRemoved || [],
      revalidationDropped: applyResult.revalidationDropped || [],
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
