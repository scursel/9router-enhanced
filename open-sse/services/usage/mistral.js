/**
 * Mistral usage — reads billing subscription, budget meters, and key type:
 *   GET https://api.mistral.ai/v1/billing/subscription  (Bearer key)
 *     → { plan_name, payg_enabled, vibe_payg_enabled, enterprise }
 *   GET https://api.mistral.ai/v1/billing/budget        (Bearer key)
 *     → { vibe_budget, api_budget, usage_percentage, initial_budget, currency, reset_at }
 *   GET https://console.mistral.ai/api/vibe/whoami      (Bearer key, best-effort)
 *     → { plan_type: "CHAT"|"API", plan_name: "FREE"|"INDIVIDUAL"|"EDU"|"TEAM", ... }
 *
 * When whoami identifies the key's lane, we display only the meter that key
 * actually draws from (CHAT → Vibe, API → Studio/API). If whoami is unavailable
 * or returns an unknown plan_type, both meters are shown so nothing is hidden.
 *
 * Every upstream field is validated defensively; never set an absolute
 * `remaining` field on a row (ProviderLimits treats `remaining` as a 0-100%).
 */

import { VIBE_WHOAMI_TIMEOUT_MS } from "../../config/runtimeConfig.js";
import { fetchWithTimeout, parseResetTime, toFiniteNumber, U } from "./shared.js";

const FETCH_TIMEOUT_MS = 8000;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

const PLAN_LABELS = {
  FREE: "Free",
  INDIVIDUAL: "Pro",
  EDU: "EDU",
  TEAM: "Team",
  ENTERPRISE: "Enterprise",
};

function parsePercent(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function normalizeCurrency(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(code) ? code : null;
}

// One billing meter → { key, row } or null when no usable usage_percentage is present.
// Currency goes into the key suffix `(USD)` so formatQuotaUsage formats currency cleanly
// without appending a duplicate unit string.
function meterToEntry(baseLabel, budget) {
  if (!budget || typeof budget !== "object") return null;
  const percent = parsePercent(budget.usage_percentage);
  if (percent === null) return null;

  const usedPercent = Math.max(0, Math.min(100, percent));
  const remainingPercentage = Math.round((100 - usedPercent) * 100) / 100;
  const total = toFiniteNumber(budget.initial_budget, null);
  const currency = normalizeCurrency(budget.currency);
  const resetAt = parseResetTime(budget.reset_at);

  if (total !== null && total > 0) {
    const key = currency ? `${baseLabel} (${currency})` : baseLabel;
    return {
      key,
      row: {
        used: Math.round(((usedPercent / 100) * total) * 100) / 100,
        total,
        remainingPercentage,
        resetAt,
        unlimited: false,
      },
    };
  }

  return {
    key: baseLabel,
    row: {
      used: Math.round(usedPercent * 100) / 100,
      total: 100,
      remainingPercentage,
      resetAt,
      unlimited: false,
    },
  };
}

async function readJson(url, apiKey, proxyOptions) {
  if (!url) return { error: "not configured" };
  try {
    const response = await fetchWithTimeout(
      url,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
      },
      FETCH_TIMEOUT_MS,
      proxyOptions,
    );
    if (!response.ok) return { error: `HTTP ${response.status}`, status: response.status };
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object") return { error: "invalid JSON" };
    return { data };
  } catch (error) {
    return { error: error?.message || String(error) };
  }
}

function formatPlanName(subscriptionData, whoamiData) {
  const planType = typeof whoamiData?.plan_type === "string"
    ? whoamiData.plan_type.trim().toLowerCase()
    : "";
  const rawPlan = (
    (typeof subscriptionData?.plan_name === "string" && subscriptionData.plan_name.trim())
    || (typeof whoamiData?.plan_name === "string" && whoamiData.plan_name.trim())
    || ""
  );
  const upper = rawPlan.toUpperCase();
  const basePlan = PLAN_LABELS[upper] || rawPlan || null;

  if (planType === "chat") return basePlan ? `Vibe · ${basePlan}` : "Vibe";
  if (planType === "api") return basePlan ? `Studio/API · ${basePlan}` : "Studio/API";
  return basePlan || undefined;
}

// Same whoami the usage meter reads. CHAT is a Vibe plan key; API is Studio.
// A non-401/403 failure is an outage (status 503), not a rejected key.
function planVerificationUnavailable() {
  const unavailable = new Error("Mistral plan verification unavailable");
  unavailable.status = 503;
  return unavailable;
}

export async function isVibeKey(key, fetcher = fetch, signal = AbortSignal.timeout(VIBE_WHOAMI_TIMEOUT_MS)) {
  if (typeof key !== "string" || !key.trim()) return false;
  let response;
  try {
    response = await fetcher(U("mistral").whoamiUrl, {
      headers: { Authorization: `Bearer ${key}` }, signal, redirect: "error",
    });
  } catch (error) {
    // A caller abort or the whoami timeout is the caller's business; anything
    // else (network, DNS, TLS) is a whoami outage, not an ACP-installation problem.
    if (error?.name === "AbortError" || error?.name === "TimeoutError") throw error;
    throw planVerificationUnavailable();
  }
  if (!response.ok) {
    if ([401, 403].includes(response.status)) return false;
    throw planVerificationUnavailable();
  }
  let plan;
  try {
    plan = (await response.json())?.plan_type;
  } catch {
    // 200 with a non-JSON body (captive portal, proxy page) is an outage too.
    throw planVerificationUnavailable();
  }
  return typeof plan === "string" && plan.toUpperCase() === "CHAT";
}

export async function getMistralUsage(apiKey = null, proxyOptions = null, includeBothMeters = false) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    return {
      message: "Mistral API key not available. Add a key to view usage.",
    };
  }

  const { subscriptionUrl, budgetUrl, whoamiUrl } = U("mistral");
  if (!subscriptionUrl || !budgetUrl) {
    return { message: "Mistral billing endpoints are not configured." };
  }

  const key = apiKey.trim();
  const [subscription, budget, whoami] = await Promise.all([
    readJson(subscriptionUrl, key, proxyOptions),
    readJson(budgetUrl, key, proxyOptions),
    whoamiUrl ? readJson(whoamiUrl, key, proxyOptions) : Promise.resolve({ error: "not configured" }),
  ]);

  if (subscription.status === 401 || budget.status === 401 || budget.status === 403) {
    return {
      message: "Mistral authentication failed. Check the API key.",
    };
  }
  if (subscription.error && budget.error) {
    return {
      message: `Mistral billing API error (${budget.error}).`,
    };
  }

  const plan = formatPlanName(subscription.data, whoami.data);
  const planType = typeof whoami.data?.plan_type === "string"
    ? whoami.data.plan_type.trim().toLowerCase()
    : "";
  const showVibe = planType !== "api";
  const showApi = includeBothMeters || planType !== "chat";

  const quotas = {};
  if (showVibe) {
    const entry = meterToEntry("Vibe", budget.data?.vibe_budget);
    if (entry) quotas[entry.key] = entry.row;
  }
  if (showApi) {
    const entry = meterToEntry("Studio/API", budget.data?.api_budget);
    if (entry) quotas[entry.key] = entry.row;
  }

  // Fallback for accounts returning only top-level budget fields (no nested vibe/api meters).
  if (Object.keys(quotas).length === 0 && budget.data) {
    const fallbackLabel = planType === "chat" ? "Vibe" : "Studio/API";
    const entry = meterToEntry(fallbackLabel, budget.data);
    if (entry) quotas[entry.key] = entry.row;
  }

  if (Object.keys(quotas).length === 0) {
    return {
      ...(plan ? { plan } : {}),
      message: budget.error
        ? `Mistral billing API error (${budget.error}).`
        : "Mistral budget response did not contain valid quota data.",
    };
  }

  return { ...(plan ? { plan } : {}), quotas };
}
