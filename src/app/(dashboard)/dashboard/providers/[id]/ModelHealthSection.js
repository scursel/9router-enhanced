"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Button, Modal, Toggle } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { useNotificationStore } from "@/store/notificationStore";
import { splitNdjsonLines, flushNdjsonBuffer } from "@/shared/utils/ndjson.js";

const CONFIRM_MESSAGE =
  "Each model is tested one at a time on every connection. Nothing is removed or disabled automatically: models that look discontinued or outside your plan are listed under \"Needs your review\", and you decide what happens to each one. Quota, account and connection errors are never flagged.";

const SUGGESTED_ACTION = {
  possibly_discontinued: "remove",
  possibly_not_in_plan: "disable",
};

const formatEntry = (entry) => {
  if (typeof entry === "string") return entry;
  const parts = [entry.type ? `${entry.id} (${entry.type})` : entry.id];
  if (entry.reasonCode) parts.push(entry.reasonCode);
  if (entry.status != null) parts.push(`HTTP ${entry.status}`);
  return parts.join(" · ");
};

export default function ModelHealthSection({ providerId, onSweepDone }) {
  const notify = useNotificationStore();
  const [ruleEnabled, setRuleEnabled] = useState(false);
  const [suspects, setSuspects] = useState([]);
  const [reviewEntries, setReviewEntries] = useState([]);
  const [decidingKey, setDecidingKey] = useState(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [applyingAll, setApplyingAll] = useState(false);
  const [savingRule, setSavingRule] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [phase, setPhase] = useState("idle"); // idle | running | done
  const [total, setTotal] = useState(0);
  const [testedCount, setTestedCount] = useState(0);
  const [current, setCurrent] = useState(null); // { id, type }
  const [result, setResult] = useState(null);
  const [runError, setRunError] = useState(null);
  const abortControllerRef = useRef(null);

  const fetchRule = useCallback(async () => {
    try {
      const res = await fetch(`/api/models/health/${providerId}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      setRuleEnabled(data?.rule?.enabled === true);
      setSuspects(Array.isArray(data?.suspects) ? data.suspects : []);
      setReviewEntries(Array.isArray(data?.review) ? data.review : []);
    } catch {
      // Rule state is best-effort; the toggle simply reflects the last load.
    }
  }, [providerId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchRule();
  }, [fetchRule]);

  // Abort an in-flight sweep if the component unmounts mid-stream.
  useEffect(() => () => abortControllerRef.current?.abort(), []);

  const handleToggleRule = async (enabled) => {
    setSavingRule(true);
    setRuleEnabled(enabled);
    try {
      const res = await fetch(`/api/models/health/${providerId}/rule`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setRuleEnabled(data?.rule?.enabled === true);
    } catch {
      setRuleEnabled(!enabled);
      notify.error(translate("Could not update the daily model test setting."));
    } finally {
      setSavingRule(false);
    }
  };

  const handleReviewDecision = async (entry, action) => {
    const key = `${entry.id}\u0000${entry.type || "llm"}`;
    setDecidingKey(key);
    try {
      const res = await fetch(`/api/models/health/${providerId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modelId: entry.id, type: entry.type || "llm", at: entry.at, action }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 || res.status === 503) {
        notify.error(reviewRefusalCopy(data?.error));
        fetchRule();
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await onSweepDone?.();
      fetchRule();
    } catch {
      notify.error(translate("Could not apply the review decision."));
    } finally {
      setDecidingKey(null);
    }
  };

  const reviewRefusalCopy = (code) => ({
    model_changed: translate("That model changed since it was tested — nothing was applied. Run the test again to refresh the suggestion."),
    type_conflict: translate("This model id also exists with another type — nothing was applied. Remove or disable it from the model list instead."),
    already_running: translate("A sweep or import is already running for this provider"),
    lease_lost: translate("A sweep or import is already running for this provider"),
    catalog_unavailable: translate("Couldn't read this provider's live model list to check for other copies of this model — nothing was applied. Try again later."),
  }[code] || translate("Could not apply the review decision."));

  const handleApplyAll = async () => {
    if (!confirmAll) {
      setConfirmAll(true);
      return;
    }
    setConfirmAll(false);
    setApplyingAll(true);
    try {
      const res = await fetch(`/api/models/health/${providerId}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Exactly the suggestions on screen: anything a later sweep added
        // or refreshed is not applied by this confirmation.
        body: JSON.stringify({
          action: "apply_all",
          entries: reviewEntries.map((e) => ({ id: e.id, type: e.type || "llm", at: e.at })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        notify.error(reviewRefusalCopy(data?.error));
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const refused = (data?.results || []).filter((r) => r.status !== "ok");
      if (refused.length > 0) {
        notify.error(`${translate("Some suggestions were not applied and stay in the list")}: ${refused.map((r) => `${r.id} (${r.type})`).join(", ")}`);
      }
      await onSweepDone?.();
    } catch {
      notify.error(translate("Could not apply the review decision."));
    } finally {
      setApplyingAll(false);
      fetchRule();
    }
  };

  const applyEvents = (events) => {
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.type === "start") {
        setTotal(event.total || 0);
      } else if (event.type === "testing") {
        setCurrent({ id: event.id, type: event.modelType });
      } else if (event.type === "tested") {
        setTestedCount((n) => n + 1);
      } else if (event.type === "done") {
        setResult(event.result || null);
      }
    }
  };

  const handleRunSweep = async () => {
    setPhase("running");
    setRunError(null);
    setResult(null);
    setTotal(0);
    setTestedCount(0);
    setCurrent(null);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const res = await fetch(`/api/models/health/${providerId}`, {
        method: "POST",
        signal: controller.signal,
      });

      if (res.status === 409) {
        setRunError(translate("A sweep or import is already running for this provider"));
        setPhase("done");
        return;
      }
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data?.error || `Request failed: ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const split = splitNdjsonLines(buffer, decoder.decode(value, { stream: true }));
        buffer = split.remainder;
        applyEvents(split.events);
      }
      applyEvents(flushNdjsonBuffer(buffer));

      setPhase("done");
      fetchRule();
    } catch (err) {
      if (err?.name === "AbortError") {
        // Cancelled: a sweep never changes models; just refresh the list.
        fetchRule();
        setPhase("idle");
        setDialogOpen(false);
        return;
      }
      setRunError(err?.message || String(err));
      setPhase("done");
    } finally {
      abortControllerRef.current = null;
    }
  };

  const handleClose = () => {
    if (phase === "running") abortControllerRef.current?.abort();
    setDialogOpen(false);
    setPhase("idle");
    setResult(null);
    setRunError(null);
  };

  const summaryGroup = (label, entries) => {
    if (!entries || entries.length === 0) return null;
    return (
      <div>
        <p className="text-xs font-medium text-text-muted mb-1">
          {label} ({entries.length})
        </p>
        <div className="flex flex-wrap gap-1.5">
          {entries.map((entry, i) => (
            <span
              key={`${formatEntry(entry)}-${i}`}
              className="rounded-md bg-surface-2 px-2 py-1 text-[11px] text-text-main"
            >
              {formatEntry(entry)}
            </span>
          ))}
        </div>
      </div>
    );
  };

  const statusBanner = () => {
    if (!result) return null;
    if (result.status === "applied") return null;
    const copy = {
      aborted: translate("Sweep stopped — an account or connection problem was detected. Nothing was changed."),
      suspicious: translate("Suspicious result — almost every model failed, which usually means an account problem. Nothing was flagged."),
      cancelled: translate("Sweep cancelled. Nothing was changed."),
      busy: translate("A sweep or import is already running for this provider"),
      no_accounts: translate("No usable connection for this provider. Nothing was tested."),
      lease_lost: translate("Sweep stopped — another process took over. Nothing was changed."),
    }[result.status];
    if (!copy) return null;
    return (
      <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20" role="status">
        <p className="text-sm text-amber-700 dark:text-amber-400">
          {copy}
          {result.abortReason ? ` (${result.abortReason})` : ""}
        </p>
      </div>
    );
  };

  const footer = phase === "running" ? (
    <div className="flex w-full items-center justify-between gap-3">
      <span className="text-xs text-text-muted">
        {`${translate("Tested")} ${testedCount}/${total}`}
      </span>
      <Button variant="ghost" onClick={handleClose}>
        {translate("Cancel")}
      </Button>
    </div>
  ) : (
    <div className="flex w-full items-center justify-end gap-3">
      <Button variant="ghost" onClick={handleClose}>
        {translate("Close")}
      </Button>
      {phase === "idle" && (
        <Button onClick={handleRunSweep}>{translate("Test models")}</Button>
      )}
    </div>
  );

  return (
    <div className="mb-4 flex flex-col gap-2 rounded-lg border border-border bg-bg p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="secondary" icon="health_and_safety" onClick={() => setDialogOpen(true)}>
            {translate("Test models")}
          </Button>
          <Toggle
            size="sm"
            checked={ruleEnabled}
            onChange={handleToggleRule}
            disabled={savingRule}
            label={translate("Test daily")}
          />
        </div>
        {suspects.length > 0 && (
          <p className="text-[11px] text-text-muted">
            {translate("Not auto-imported (failed the import test; confirmed on the next daily run)")}:{" "}
            {suspects.map((s) => (s.type ? `${s.id} (${s.type})` : s.id)).join(", ")}
          </p>
        )}
        {reviewEntries.length > 0 && (
          <div className="flex flex-col gap-1.5" role="status">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[11px] font-medium text-text-muted">
                {translate("Needs your review")} ({reviewEntries.length}) — {translate("probably discontinued or outside your plan; nothing was changed")}
              </p>
              <Button
                size="sm"
                variant={confirmAll ? "primary" : "secondary"}
                disabled={applyingAll || decidingKey !== null}
                onClick={handleApplyAll}
                onBlur={() => setConfirmAll(false)}
              >
                {applyingAll
                  ? translate("Applying...")
                  : confirmAll
                    ? `${translate("Confirm: apply to")} ${reviewEntries.length}`
                    : translate("Apply all suggestions")}
              </Button>
            </div>
            {reviewEntries.map((entry) => {
              const key = `${entry.id}\u0000${entry.type || "llm"}`;
              const busy = decidingKey === key || applyingAll;
              const suggested = SUGGESTED_ACTION[entry.reasonCode];
              return (
                <div key={key} className="flex flex-wrap items-center gap-1.5 rounded-md bg-surface-2 px-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-[11px] text-text-main">
                    {entry.type ? `${entry.id} (${entry.type})` : entry.id}
                    {entry.reasonCode ? ` · ${entry.reasonCode}` : ""}
                    {entry.status != null ? ` · HTTP ${entry.status}` : ""}
                  </span>
                  <Button size="sm" variant={suggested === "remove" ? "primary" : "secondary"} disabled={busy} onClick={() => handleReviewDecision(entry, "remove")}>
                    {translate("Remove")}
                  </Button>
                  <Button size="sm" variant={suggested === "disable" ? "primary" : "secondary"} disabled={busy} onClick={() => handleReviewDecision(entry, "disable")}>
                    {translate("Disable")}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => handleReviewDecision(entry, "dismiss")}>
                    {translate("Dismiss")}
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <Modal
        isOpen={dialogOpen}
        onClose={handleClose}
        title={translate("Test models")}
        footer={footer}
      >
        {phase === "idle" && <p className="text-sm text-text-muted">{translate(CONFIRM_MESSAGE)}</p>}

        {phase === "running" && (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <span className="material-symbols-outlined animate-spin text-[24px] text-text-muted">
              progress_activity
            </span>
            <p className="text-sm text-text-muted">
              {current
                ? `${translate("Testing")} ${current.type ? `${current.id} (${current.type})` : current.id}`
                : translate("Starting...")}
            </p>
            <p className="text-xs text-text-muted">{`${translate("Tested")} ${testedCount}/${total}`}</p>
          </div>
        )}

        {phase === "done" && (
          <div className="flex flex-col gap-4">
            {runError && (
              <div className="p-3 rounded-lg bg-danger/10 border border-danger/20" role="alert">
                <p className="text-sm text-danger">{runError}</p>
              </div>
            )}
            {statusBanner()}
            {result && (
              <>
                {summaryGroup(translate("Flagged for your review"), result.review)}
                {summaryGroup(translate("Inconclusive (account, quota or connection — not flagged)"), result.inconclusive)}
                {summaryGroup(translate("Untestable"), result.untestable)}
                {result.status === "applied" && (result.review?.length || 0) === 0 && (
                  <p className="text-sm text-text-muted">{translate("No problems found. Nothing was changed.")}</p>
                )}
                {result.status === "applied" && (result.review?.length || 0) > 0 && (
                  <p className="text-sm text-text-muted">{translate("Nothing was changed. Decide on the flagged models under Needs your review.")}</p>
                )}
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
