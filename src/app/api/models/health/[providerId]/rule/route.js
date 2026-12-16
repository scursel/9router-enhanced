import { NextResponse } from "next/server";
import { saveHealthRule } from "@/lib/modelHealth/rules.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";

export const dynamic = "force-dynamic";

// PUT /api/models/health/[providerId]/rule - enable/disable the daily sweep
// rule for one provider. Admin-only (see requireDashboardAdmin).
export async function PUT(request, { params }) {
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
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  const rule = await saveHealthRule(providerId, { enabled: body.enabled });
  return NextResponse.json({ rule });
}
