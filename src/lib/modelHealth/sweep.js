// Model-health sweep orchestrator — REVIEW-ONLY.
//
// The sweep never removes or disables anything by itself. Five audit
// rounds showed that neither upstream error text/codes nor live
// catalogs can prove "discontinued" or "not in plan" safely across the
// 70+ providers (executors rewrite errors, catalogs are plan-filtered,
// paginated, cached or id-mapped). So the sweep only TESTS: each model
// is probed (slowly, sequentially) on every eligible account, and models
// that look discontinued or out of plan are written to the provider's
// "needs your review" list (review.js). The user decides per model —
// Remove / Disable / Dismiss, or "apply all suggestions" — and only that
// explicit decision goes through the lease-guarded apply transaction
// (tombstones, disabled list, combo pruning).
//
// Daily mode only adds to the review list; pending entries the user has
// not decided survive a daily run. A manual run is fresh user-requested
// evidence and supersedes pending entries for the models it probed.
//
// Safety breakers still stop the run early (nothing written): warm-up
// abort when the first probe is account/transient-blocked, abort after
// ACCOUNT_STREAK_ABORT consecutive account vetoes, and a suspicious
// abort when more than SUSPICIOUS_RATIO of ≥ SUSPICIOUS_MIN_TESTED
// probed models would be flagged (a broken account, not a catalog of
// dead models).
//
// Review entries are keyed by (id, type) and carry the model generation
// snapshotted BEFORE probing; a user decision is revalidated against it
// inside the apply transaction, so a model replaced since the test is
// never removed through an old suggestion.
import { randomUUID } from "node:crypto";
import {
  getAdapter, getModelGenerationTx, getReviewEntries,
  acquireProviderLease, renewProviderLease, releaseProviderLease,
} from "@/lib/db/index.js";
import { hasUsableAccount } from "@/sse/services/auth.js";
import { probeModelAllAccounts } from "./probe.js";
import { listModelsToTest, resolveStorageAlias } from "./models.js";
import { applySweepActions } from "./apply.js";
import {
  PROBE_DELAY_MS,
  ACCOUNT_STREAK_ABORT,
  SUSPICIOUS_RATIO,
  SUSPICIOUS_MIN_TESTED,
  LEASE_TTL_MS,
} from "./constants.js";

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const keyOf = (id, type) => `${id}\u0000${type || "llm"}`;

const REVIEW_REASONS = new Set(["possibly_discontinued", "possibly_not_in_plan"]);

// Any non-ok verdict that still implicates the MODEL (not the account,
// not the network) is review-grade. "remove"/"disable" can no longer be
// produced by the probe; if one ever arrives it is downgraded here too.
function reviewReasonFor(probeResult) {
  if (probeResult.verdict === "disable") return "possibly_not_in_plan";
  if (probeResult.verdict === "remove") return "possibly_discontinued";
  if (probeResult.verdict === "review") {
    return REVIEW_REASONS.has(probeResult.reasonCode) ? probeResult.reasonCode : "possibly_discontinued";
  }
  return null;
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
  const loadReviewEntries = deps.getReviewEntries || getReviewEntries;

  let storageAlias = resolveStorageAlias(providerId);
  // removed/disabled stay in the result shape for API/UI compatibility;
  // a sweep never fills them (only user review decisions act).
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
    revalidationDropped: [],
  };

  const emit = (event) => {
    if (!onEvent) return;
    try { onEvent(event); } catch { /* listener errors never stop the sweep */ }
  };
  const finish = (status, extra = {}) => {
    Object.assign(result, extra, { status });
    // Only an applied run persisted its suggestions; any other ending
    // (aborted, suspicious, cancelled, lease lost) wrote nothing, so it
    // must not show models as "flagged for your review".
    if (status !== "applied") result.review = [];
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
    if (signal?.aborted) return finish("cancelled");
    if (!(await hasUsable(providerId))) return finish("no_accounts");

    const listing = await listModels(providerId);
    const { models } = listing;
    storageAlias = listing.storageAlias;
    result.storageAlias = storageAlias;

    // Generation snapshot per id, taken BEFORE probing (the listing
    // snapshots before slow live discovery). Stored in each review entry
    // and revalidated when the user decides.
    const generations = new Map();
    if (listing.generations && typeof listing.generations === "object") {
      for (const m of models) generations.set(m.id, listing.generations[m.id] ?? 0);
    } else {
      const adapter = await getAdapter();
      for (const m of models) generations.set(m.id, getModelGenerationTx(adapter, storageAlias, m.id));
    }

    emit({ type: "start", total: models.length });

    const reviewVerdicts = []; // { model, reasonCode, status }
    const probedKeys = new Set();
    let tested = 0;
    let firstProbed = true;
    let accountStreak = 0;

    for (const model of models) {
      const type = model.type || "llm";
      if (signal?.aborted) return finish("cancelled");

      emit({ type: "testing", id: model.id, modelType: type, pass: 1 });

      if (model.kind !== "llm" && model.kind !== "embedding") {
        result.untestable.push({ id: model.id, type });
        emit({ type: "tested", id: model.id, modelType: type, pass: 1, verdict: "none", reasonCode: "untestable_kind", status: null, accounts: [] });
        continue;
      }

      if (tested > 0) await sleep(PROBE_DELAY_MS);
      if (signal?.aborted) return finish("cancelled");

      const probeResult = await probe({ providerId, modelId: model.id, kind: model.kind, signal, beforeAccount: renew });
      if (signal?.aborted) return finish("cancelled");
      if (probeResult?.leaseLost) return finish("lease_lost");
      probedKeys.add(keyOf(model.id, type));
      tested += 1;
      emit({
        type: "tested", id: model.id, modelType: type, pass: 1,
        verdict: probeResult.verdict, reasonCode: probeResult.reasonCode,
        status: probeResult.status ?? null, accounts: probeResult.accounts || [],
      });

      if (!(await renew())) return finish("lease_lost");

      if (probeResult.verdict === "ok") {
        result.ok.push({ id: model.id, type });
        accountStreak = 0;
        firstProbed = false;
        continue;
      }

      const reviewReason = reviewReasonFor(probeResult);
      if (reviewReason) {
        reviewVerdicts.push({ model, reasonCode: reviewReason, status: probeResult.status ?? null });
        result.review.push({ id: model.id, type, reasonCode: reviewReason, status: probeResult.status ?? null });
        accountStreak = 0;
        firstProbed = false;
        continue;
      }

      result.inconclusive.push({
        id: model.id, type, reasonCode: probeResult.reasonCode,
        status: probeResult.status ?? null, accounts: probeResult.accounts || [],
      });
      if (probeResult.vetoedBy === "account") accountStreak += 1;
      else accountStreak = 0;
      const warmUpAbort = firstProbed
        && (probeResult.vetoedBy === "account" || probeResult.vetoedBy === "transient" || probeResult.vetoedBy === "blocked");
      if (warmUpAbort || accountStreak >= ACCOUNT_STREAK_ABORT) {
        emit({ type: "aborted", reasonCode: probeResult.reasonCode, id: model.id });
        return finish("aborted", { abortReason: probeResult.reasonCode });
      }
      firstProbed = false;
    }

    if (tested >= SUSPICIOUS_MIN_TESTED && reviewVerdicts.length / Math.max(tested, 1) > SUSPICIOUS_RATIO) {
      emit({ type: "aborted", reasonCode: "suspicious" });
      return finish("suspicious", { review: [] });
    }

    // Review list merge. Daily: pending entries survive untouched, today's
    // flags are upserted. Manual: pending entries for models probed in
    // this run are superseded by this run's evidence.
    const existing = await loadReviewEntries(storageAlias);
    const mergedReview = mode === "daily"
      ? [...(existing || [])]
      : (existing || []).filter((e) => !probedKeys.has(keyOf(e.id, e.type)));
    const at = new Date(now()).toISOString();
    for (const rv of reviewVerdicts) {
      const entry = {
        id: rv.model.id,
        type: rv.model.type || "llm",
        reasonCode: rv.reasonCode,
        status: rv.status ?? null,
        at,
        generation: generations.get(rv.model.id) ?? 0,
      };
      const idx = mergedReview.findIndex((e) => e.id === entry.id && (e.type || "llm") === entry.type);
      if (idx >= 0) mergedReview[idx] = entry;
      else mergedReview.push(entry);
    }

    // Final cancellation gate before the only write of the run.
    if (signal?.aborted) return finish("cancelled");

    const applyResult = await apply({
      providerId,
      storageAlias,
      leaseOwner: owner,
      actions: [],
      signal,
      review: { alias: storageAlias, entries: mergedReview },
    });
    if (applyResult.status === "cancelled" || signal?.aborted) return finish("cancelled");
    if (applyResult.status === "lease_lost") return finish("lease_lost");

    result.reviewPending = mergedReview.length;
    return finish("applied");
  } finally {
    if (ownLease) {
      try { await releaseLease(providerId, owner); } catch { /* release is best-effort */ }
    }
  }
}
