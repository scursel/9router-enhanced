import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  listHealthRules, getHealthSettings, saveHealthSettings,
} from "@/lib/modelHealth/rules.js";
import { runModelHealthSweep } from "@/lib/modelHealth/sweep.js";
import { acquireProviderLease, releaseProviderLease } from "@/lib/db/index.js";
import { LEASE_TTL_MS } from "@/lib/modelHealth/constants.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch).

const forbidden = () => NextResponse.json({ error: "forbidden" }, { status: 403 });

// GET /api/models/health/auto - global daily-sweep settings + saved rules
export async function GET(request) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const [settings, rules] = await Promise.all([getHealthSettings(), listHealthRules()]);
  return NextResponse.json({ settings, rules });
}

// PUT /api/models/health/auto - toggle the daily sweep globally
export async function PUT(request) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  const settings = await saveHealthSettings({ enabled: body.enabled });
  return NextResponse.json({ settings });
}

// In-process single-flight for run-now (per-provider leases still guard
// against a manual sweep or import holding the same provider).
let running = false;

// POST /api/models/health/auto - run enabled daily sweeps now (409 when busy).
// Persists codes/counts/ids only; lastRunAt stays put when every provider
// ended aborted/no_accounts/busy/error.
export async function POST(request) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  if (running) {
    return NextResponse.json({ error: "already_running" }, { status: 409 });
  }
  running = true;
  try {
    const at = new Date().toISOString();
    const settings = await getHealthSettings();
    const rules = await listHealthRules();
    const providers = [];
    for (const [providerId, rule] of Object.entries(rules || {})) {
      if (rule?.enabled !== true) continue;
      const owner = `health-daily:${randomUUID()}`;
      let acquired = false;
      try {
        acquired = await acquireProviderLease(providerId, owner, LEASE_TTL_MS);
      } catch {
        acquired = false;
      }
      if (!acquired) {
        providers.push({ providerId, status: "busy", removed: 0, disabled: 0, suspects: [], inconclusive: 0 });
        continue;
      }
      try {
        const result = await runModelHealthSweep({ providerId, mode: "daily", leaseOwner: owner });
        providers.push({
          providerId,
          status: result?.status || "error",
          ...(result?.abortReason ? { abortReason: result.abortReason } : {}),
          removed: result?.removed?.length || 0,
          disabled: result?.disabled?.length || 0,
          suspects: (result?.suspects || []).map((s) => s.id),
          inconclusive: result?.inconclusive?.length || 0,
        });
      } catch {
        providers.push({ providerId, status: "error", abortReason: "sweep_failed", removed: 0, disabled: 0, suspects: [], inconclusive: 0 });
      } finally {
        try { await releaseProviderLease(providerId, owner); } catch { /* best-effort */ }
      }
    }
    const nothingApplied = providers.length > 0 && providers.every((p) =>
      p.status === "aborted" || p.status === "no_accounts" || p.status === "busy" || p.status === "error");
    await saveHealthSettings({
      lastRunAt: nothingApplied ? settings.lastRunAt ?? null : at,
      lastResult: { at, providers },
    });
    return NextResponse.json({ at, providers });
  } finally {
    running = false;
  }
}
