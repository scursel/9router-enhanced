import { NextResponse } from "next/server";
import {
  listHealthRules, getHealthSettings, saveHealthSettings,
} from "@/lib/modelHealth/rules.js";
import { runAllHealthSweeps } from "@/lib/modelHealth/daily.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { getAllReviewEntries } from "@/lib/db/index.js";

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch).

const forbidden = () => NextResponse.json({ error: "forbidden" }, { status: 403 });

// GET /api/models/health/auto - global daily-sweep settings + saved rules
export async function GET(request) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const [settings, rules] = await Promise.all([getHealthSettings(), listHealthRules()]);
  // Total pending review entries across EVERY alias with entries —
  // manual-only reviews count too, not just providers with saved
  // daily rules (fresh count for the profile card; null when unreadable).
  let reviewPending = null;
  try {
    reviewPending = (await getAllReviewEntries()).length;
  } catch { /* count stays null — card simply omits it */ }
  return NextResponse.json({ settings, rules, reviewPending });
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

// POST /api/models/health/auto - run enabled daily sweeps now (409 when busy).
// Delegates to runAllHealthSweeps (single-flight lives there); persists
// codes/counts/ids only and leaves lastRunAt put when every provider ended
// aborted/no_accounts/busy/error.
export async function POST(request) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const result = await runAllHealthSweeps({}, { signal: request?.signal ?? null });
  if (result?.busy) {
    return NextResponse.json({ error: "already_running" }, { status: 409 });
  }
  return NextResponse.json({ at: result.at, providers: result.providers });
}
