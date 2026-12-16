import { NextResponse } from "next/server";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { decideReviewEntry } from "@/lib/modelHealth/review.js";
import { isKnownProvider } from "@/app/api/models/import/isKnownProvider.js";

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch). Ordinary API keys and the CLI
// token alone never reach catalog mutations.

// POST /api/models/health/[providerId]/review
// Body: { modelId, type?, action: "remove"|"disable"|"dismiss" }
// Applies a user decision on a "needs your review" entry through the same
// lease-guarded apply path as a sweep and clears the entry.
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
  const modelId = body?.modelId;
  // Exact type required (no silent "llm" default), and the providerId
  // must be canonical — display aliases like "cx" share codex storage
  // under a different lease key and are rejected here.
  const type = typeof body?.type === "string" && body.type !== "" ? body.type : null;
  const action = body?.action;
  if (!isKnownProvider(providerId)
    || typeof modelId !== "string" || modelId === "" || type === null
    || !["remove", "disable", "dismiss"].includes(action)) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400 });
  }

  const result = await decideReviewEntry({
    providerId,
    modelId,
    type,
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
