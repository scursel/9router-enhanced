import { NextResponse } from "next/server";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { decideReviewEntry, decideAllReviewEntries } from "@/lib/modelHealth/review.js";
import { isKnownProvider } from "@/app/api/models/import/isKnownProvider.js";

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch). Ordinary API keys and the CLI
// token alone never reach catalog mutations.

// POST /api/models/health/[providerId]/review
// Body: { modelId, type, at, action: "remove"|"disable"|"dismiss" }
//    or { action: "apply_all", entries: [{ id, type, at }] } — exactly the
//    entries the dashboard displayed get their suggested action
//    (possibly_not_in_plan → disable, possibly_discontinued → remove).
// `at` pins the suggestion the user saw: one refreshed by a later sweep is
// refused (409 model_changed), never applied in its place.
// Applies user decisions on "needs your review" entries through the
// lease-guarded apply path and clears each applied entry.
export async function POST(request, { params }) {
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const { providerId } = await params;
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (body?.action === "apply_all") {
    if (!isKnownProvider(providerId)) {
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    }
    const all = await decideAllReviewEntries({
      providerId, entries: body?.entries, signal: request?.signal ?? null,
    });
    if (all.status === "invalid") return NextResponse.json({ error: "invalid_request" }, { status: 400 });
    if (all.status === "busy" && (all.results || []).length <= 1) {
      return NextResponse.json({ error: "already_running" }, { status: 409 });
    }
    // Ids/types/actions/status codes only.
    return NextResponse.json({ status: all.status, results: all.results || [] });
  }

  const modelId = body?.modelId;
  // Exact type required (no silent "llm" default), and the providerId
  // must be canonical — display aliases like "cx" share codex storage
  // under a different lease key and are rejected here.
  const type = typeof body?.type === "string" && body.type !== "" ? body.type : null;
  const action = body?.action;
  const at = typeof body?.at === "string" && body.at !== "" ? body.at : null;
  if (!isKnownProvider(providerId)
    || typeof modelId !== "string" || modelId === "" || type === null || at === null
    || !["remove", "disable", "dismiss"].includes(action)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const result = await decideReviewEntry({
    providerId,
    modelId,
    type,
    at,
    action,
    signal: request?.signal ?? null,
  });

  switch (result.status) {
    case "ok":
      return NextResponse.json({
        status: "ok",
        removed: result.removed || [],
        disabled: result.disabled || [],
        combosChanged: result.combosChanged || [],
        combosSkipped: result.combosSkipped || [],
        aliasesRemoved: result.aliasesRemoved || [],
        revalidationDropped: result.revalidationDropped || [],
      });
    case "not_found":
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    case "changed":
      return NextResponse.json({ error: "model_changed" }, { status: 409 });
    case "conflict":
      return NextResponse.json({ error: "type_conflict" }, { status: 409 });
    case "unverifiable":
      return NextResponse.json({ error: "catalog_unavailable" }, { status: 503 });
    case "busy":
      return NextResponse.json({ error: "already_running" }, { status: 409 });
    case "lease_lost":
      return NextResponse.json({ error: "lease_lost" }, { status: 409 });
    case "cancelled":
      return NextResponse.json({ error: "cancelled" }, { status: 499 });
    default:
      return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }
}
