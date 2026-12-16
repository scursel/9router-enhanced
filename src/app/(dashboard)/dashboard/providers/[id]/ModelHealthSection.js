"use client";

import { useState, useEffect, useRef, useCallback } from "react";
import { Button, Modal, Toggle } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { useNotificationStore } from "@/store/notificationStore";
import { splitNdjsonLines, flushNdjsonBuffer } from "@/shared/utils/ndjson.js";

const CONFIRM_MESSAGE =
  "Each model is tested one at a time. A model is removed only when it fails as not found on every connection AND is absent from the provider's live model list on every connection (checked twice). Anything only probably wrong — including models that look outside your plan — is listed under \"Needs your review\" for you to decide; disabling is always your choice. Quota, account and connection errors never change anything.";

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
  const [savingRule, setSavingRule] = useState(false);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [phase, setPhase] = useState("idle"); // idle | running | done
  const [total, setTotal] = useState(0);
  const [testedCount, setTestedCount] = useState(0);
  const [confirmCount, setConfirmCount] = useState(0);
  const [current, setCurrent] = useState(null); // { id, pass }
  const [applying, setApplying] = useState(false);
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
        body: JSON.stringify({ modelId: entry.id, type: entry.type || "llm", action }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json().catch(() => ({}));
      if (Array.isArray(data?.revalidationDropped) && data.revalidationDropped.length > 0) {
        notify.error(translate("That model changed since the sweep — nothing was applied for it. Please refresh and try again."));
      }
      await onSweepDone?.();
      fetchRule();
    } catch {
      notify.error(translate("Could not apply the review decision."));
    } finally {
      setDecidingKey(null);
    }
  };

  const applyEvents = (events) => {
    for (const event of events) {
      if (!event || typeof event !== "object") continue;
      if (event.type === "start") {
        setTotal(event.total || 0);
      } else if (event.type === "testing") {
        setCurrent({ id: event.id, pass: event.pass });
      } else if (event.type === "tested") {
        // Counts are per pass: pass-2 confirmations must not push the
        // pass-1 counter past the model total.
        if (event.pass === 1) setTestedCount((n) => n + 1);
        else setConfirmCount((n) => n + 1);
        setCurrent({ id: event.id, pass: event.pass });
      } else if (event.type === "applying") {
        setApplying(true);
        setCurrent(null);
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
    setConfirmCount(0);
    setCurrent(null);
    setApplying(false);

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
      await onSweepDone?.();
      fetchRule();
    } catch (err) {
      if (err?.name === "AbortError") {
        // Cancelled: nothing was applied unless the sweep already reached
        // the apply step — refresh the parent lists either way.
        await onSweepDone?.();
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
      suspicious: translate("Suspicious result — too many models failed. Nothing was changed; please review."),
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
        {applying
          ? translate("Applying changes...")
          : current?.pass === 2
            ? `${translate("Confirming")} ${confirmCount}`
            : `${translate("Tested")} ${testedCount}/${total}`}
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
        <Button onClick={handleRunSweep}>{translate("Test and clean models")}</Button>
      )}
    </div>
  );

  return (
    <div className="mb-4 flex flex-col gap-2 rounded-lg border border-border bg-bg p-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" variant="secondary" icon="health_and_safety" onClick={() => setDialogOpen(true)}>
            {translate("Test and clean models")}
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
            {translate("Suspect models (will be confirmed on the next daily run)")}:{" "}
            {suspects.map((s) => (s.type ? `${s.id} (${s.type})` : s.id)).join(", ")}
          </p>
        )}
        {reviewEntries.length > 0 && (
          <div className="flex flex-col gap-1.5" role="status">
            <p className="text-[11px] font-medium text-text-muted">
              {translate("Needs your review")} ({reviewEntries.length}) — {translate("probably discontinued or outside your plan; nothing was changed")}
            </p>
            {reviewEntries.map((entry) => {
              const key = `${entry.id}\u0000${entry.type || "llm"}`;
              const busy = decidingKey === key;
              return (
                <div key={key} className="flex flex-wrap items-center gap-1.5 rounded-md bg-surface-2 px-2 py-1.5">
                  <span className="min-w-0 flex-1 truncate text-[11px] text-text-main">
                    {entry.type ? `${entry.id} (${entry.type})` : entry.id}
                    {entry.reasonCode ? ` · ${entry.reasonCode}` : ""}
                    {entry.status != null ? ` · HTTP ${entry.status}` : ""}
                  </span>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => handleReviewDecision(entry, "remove")}>
                    {translate("Remove")}
                  </Button>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => handleReviewDecision(entry, "disable")}>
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
        title={translate("Test and clean models")}
        footer={footer}
      >
        {phase === "idle" && <p className="text-sm text-text-muted">{translate(CONFIRM_MESSAGE)}</p>}

        {phase === "running" && (
          <div className="flex flex-col items-center gap-3 py-6 text-center">
            <span className="material-symbols-outlined animate-spin text-[24px] text-text-muted">
              progress_activity
            </span>
            <p className="text-sm text-text-muted">
              {applying
                ? translate("Applying changes...")
                : current
                  ? `${translate("Testing")} ${current.id} (${translate("pass")} ${current.pass}/2)`
                  : translate("Starting...")}
            </p>
            <p className="text-xs text-text-muted">
              {current?.pass === 2
                ? `${translate("Confirming")} ${confirmCount}`
                : `${translate("Tested")} ${testedCount}/${total}`}
            </p>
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
            {result?.catalogSuspicious && (
              <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/20" role="status">
                <p className="text-sm text-amber-700 dark:text-amber-400">
                  {translate("The provider catalog looked incomplete — nothing was removed automatically. Candidates are listed under Needs your review.")}
                </p>
              </div>
            )}
            {result && (
              <>
                {summaryGroup(translate("Removed"), result.removed)}
                {summaryGroup(translate("Disabled"), result.disabled)}
                {summaryGroup(translate("Needs your review"), result.review)}
                {summaryGroup(translate("Inconclusive"), result.inconclusive)}
                {summaryGroup(translate("Not applied (changed since the test)"), result.revalidationDropped)}
                {summaryGroup(translate("Untestable"), result.untestable)}
                {summaryGroup(translate("Combos changed"), result.combosChanged)}
                {summaryGroup(translate("Combos skipped (would be emptied)"), result.combosSkipped)}
                {summaryGroup(translate("Aliases removed"), result.aliasesRemoved)}
                {result.status === "applied" &&
                  (result.removed?.length || 0) === 0 &&
                  (result.disabled?.length || 0) === 0 && (
                    <p className="text-sm text-text-muted">{translate("All models passed. Nothing was changed.")}</p>
                  )}
              </>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
