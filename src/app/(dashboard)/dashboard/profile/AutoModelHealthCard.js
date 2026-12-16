"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { Card, Button, Toggle, ErrorReason } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { useNotificationStore } from "@/store/notificationStore";
import { AI_PROVIDERS } from "@/shared/constants/providers";

export default function AutoModelHealthCard() {
  const [loading, setLoading] = useState(true);
  const [settings, setSettings] = useState({ enabled: false, lastRunAt: null, lastResult: null });
  const [rules, setRules] = useState({});
  const [saving, setSaving] = useState(false);
  const [runLoading, setRunLoading] = useState(false);
  const [reviewPendingTotal, setReviewPendingTotal] = useState(null);
  const [error, setError] = useState("");
  const notify = useNotificationStore();
  // Custom (OpenAI-compatible) nodes are stored under generated ids; show
  // their names instead of "openai-compatible-chat-8bfc…".
  const [nodeNames, setNodeNames] = useState(null);

  const fetchSettings = async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/models/health/auto");
      if (res.ok) {
        const data = await res.json();
        setSettings(data.settings || { enabled: false, lastRunAt: null, lastResult: null });
        setRules(data.rules || {});
        setReviewPendingTotal(typeof data.reviewPending === "number" ? data.reviewPending : null);
      } else {
        setError(translate("Failed to load daily model test settings"));
      }
    } catch (err) {
      setError(translate("An error occurred while loading settings"));
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchSettings();
    fetch("/api/provider-nodes")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data) return; // unknown ≠ removed: keep null so nothing is flagged
        const names = {};
        for (const node of data?.nodes || []) if (node?.id && node?.name) names[node.id] = node.name;
        setNodeNames(names);
      })
      .catch(() => {});
  }, []);

  const providerName = (id) => nodeNames?.[id] || AI_PROVIDERS[id]?.name || id;
  const isRemovedProvider = (id) => nodeNames !== null && !nodeNames[id] && !AI_PROVIDERS[id];

  const handleToggle = async (enabled) => {
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/models/health/auto", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error(translate("Failed to update daily model test settings"));
      const data = await res.json();
      setSettings((prev) => ({ ...prev, ...(data.settings || { enabled }) }));
    } catch (err) {
      setError(err?.message || translate("An error occurred"));
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async () => {
    setRunLoading(true);
    setError("");
    try {
      const res = await fetch("/api/models/health/auto", { method: "POST" });
      if (res.ok) {
        notify.success(translate("Daily model test finished."));
        // Re-read persisted settings: the server only advances lastRunAt
        // when a provider actually applied something — never fabricate it.
        await fetchSettings();
      } else {
        const data = await res.json().catch(() => ({}));
        const message = res.status === 409
          ? translate("Daily model test is already running")
          : data.errorCode
            ? `${translate("Failed to run daily model test")} (${data.errorCode})`
            : translate("Failed to run daily model test");
        setError(message);
        notify.error(message);
      }
    } catch (err) {
      const message = translate("An error occurred while running the daily model test");
      setError(message);
      notify.error(message);
      console.error(err);
    } finally {
      setRunLoading(false);
    }
  };

  if (loading) {
    return (
      <Card>
        <div className="text-center py-8 text-text-muted">
          <span className="material-symbols-outlined animate-spin text-[24px]">
            progress_activity
          </span>
        </div>
      </Card>
    );
  }

  const lastRunAt = settings.lastRunAt ? new Date(settings.lastRunAt).toLocaleString() : null;
  const lastResult = settings.lastResult;
  const lastResultAt = lastResult?.at ? new Date(lastResult.at).toLocaleString() : null;
  const enabledProviderIds = Object.entries(rules)
    .filter(([, rule]) => rule?.enabled === true)
    .map(([id]) => id);

  return (
    <Card>
      <div className="flex items-center gap-3 mb-4">
        <div className="size-10 rounded-lg bg-teal-500/10 text-teal-500 flex items-center justify-center shrink-0">
          <span className="material-symbols-outlined text-[20px]">
            health_and_safety
          </span>
        </div>
        <div>
          <h3 className="text-base sm:text-lg font-semibold">
            Daily Model Health Test
          </h3>
          <p className="text-xs sm:text-sm text-text-muted">
            {translate("Test models daily and list problems for your review — nothing changes without you")}
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-4">
        <label className="flex items-start sm:items-center justify-between gap-4">
          <div className="flex-1 min-w-0">
            <p className="font-medium text-sm sm:text-base">
              {translate("Enable daily model test")}
            </p>
            <p className="text-xs sm:text-sm text-text-muted">
              {translate("Runs at the auto-import hour, after the import")}
            </p>
          </div>
          <Toggle
            checked={settings.enabled === true}
            onChange={handleToggle}
            disabled={saving}
          />
        </label>

        <div className="flex">
          <Button
            onClick={handleRunNow}
            loading={runLoading}
            disabled={saving}
            className="w-full sm:w-auto"
          >
            {translate("Run now")}
          </Button>
        </div>

        {error && (
          <div className="p-3 rounded-lg bg-danger/10 border border-danger/20" role="alert">
            <p className="text-sm text-danger">{error}</p>
          </div>
        )}

        {reviewPendingTotal > 0 && (
          <p className="text-xs text-amber-700 dark:text-amber-400" role="status">
            {translate("Models awaiting your review")}: {reviewPendingTotal}
          </p>
        )}

        {lastResult && (
          <div className="pt-4 border-t border-border">
            <p className="text-sm font-medium mb-2">
              {lastResultAt && (
                <><span>{translate("Last result")}</span>: <span className="font-normal text-text-muted">{lastResultAt}</span></>
              )}
              {lastRunAt && (
                <span className="ml-2"><span>{translate("Last run")}</span>: <span className="font-normal text-text-muted">{lastRunAt}</span></span>
              )}
            </p>
            <div className="space-y-2">
              {lastResult.providers && lastResult.providers.length > 0 ? (
                lastResult.providers.map((provider) => (
                  <div
                    key={provider.providerId}
                    className="flex items-start justify-between gap-2 p-2 rounded-lg bg-surface-2"
                  >
                    <div className="flex-1 min-w-0">
                      <p className="truncate text-xs sm:text-sm font-medium" title={provider.providerId}>
                        {providerName(provider.providerId)}
                      </p>
                      <p className="mt-0.5 text-[11px] text-text-muted">
                        {provider.status}
                        {provider.abortReason ? ` · ${provider.abortReason}` : ""}
                      </p>
                      {(provider.suspects || []).length > 0 && (
                        <p className="mt-0.5 truncate text-[11px] text-text-muted" title={(provider.suspects || []).join(", ")}>
                          {translate("Suspect (confirmed on the next daily run)")}: {(provider.suspects || []).join(", ")}
                        </p>
                      )}
                      {provider.abortReason && (
                        <ErrorReason error={provider.abortReason} compact className="mt-1 text-xs" />
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1 text-[11px]">
                      {(provider.removed || 0) > 0 && (
                        <span className="rounded-md bg-red-500/10 px-1.5 py-0.5 text-red-600 dark:text-red-400">
                          {provider.removed} <span>{translate("removed")}</span>
                        </span>
                      )}
                      {(provider.disabled || 0) > 0 && (
                        <span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-400">
                          {provider.disabled} <span>{translate("disabled")}</span>
                        </span>
                      )}
                      {(provider.reviewPending || 0) > 0 && (
                        <span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-400">
                          {provider.reviewPending} {translate("to review")}
                        </span>
                      )}
                      {(provider.inconclusive || 0) > 0 && (
                        <span className="rounded-md bg-surface-3 px-1.5 py-0.5 text-text-muted">
                          {provider.inconclusive} <span>{translate("inconclusive")}</span>
                        </span>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-xs text-text-muted">{translate("No providers ran")}</p>
              )}
            </div>
          </div>
        )}

        {enabledProviderIds.length > 0 ? (
          <div className="pt-4 border-t border-border">
            <p className="text-sm font-medium mb-2">{translate("Tested daily")}</p>
            <div className="space-y-2">
              {enabledProviderIds.map((providerId) => (
                <Link key={providerId} href={`/dashboard/providers/${providerId}`}>
                  <div className="flex items-center justify-between gap-2 p-2 rounded-lg bg-surface-2 hover:bg-surface-3 transition-colors cursor-pointer">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                      <p className={`truncate text-xs sm:text-sm font-medium ${isRemovedProvider(providerId) ? "text-text-muted" : "text-text-main"}`} title={providerId}>
                        {providerName(providerId)}
                      </p>
                      {isRemovedProvider(providerId) && (
                        <span className="rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-400">
                          {translate("Provider removed")}
                        </span>
                      )}
                    </div>
                    <span className="material-symbols-outlined shrink-0 text-[18px] text-text-muted">chevron_right</span>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        ) : (
          <div className="pt-4 border-t border-border">
            <p className="text-sm text-text-muted">
              {translate("No providers are tested daily yet. Turn on \"Test daily\" on a provider page.")}
            </p>
          </div>
        )}

        <div className="p-3 rounded-lg bg-bg border border-border">
          <p className="text-xs text-text-muted leading-relaxed">
            {translate("Quota, account and connection errors never change anything. A verdict is only applied when the same result appears on two runs on different days.")}
          </p>
        </div>
      </div>
    </Card>
  );
}
