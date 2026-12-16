import { NextResponse } from "next/server";
import { getHealthSettings, saveHealthSettings } from "@/lib/modelHealth/rules.js";

export const dynamic = "force-dynamic";

// Auth: src/dashboardGuard.js PROTECTED_API_PATHS covers /api/models — same
// enforcement as the model-import routes.

// GET /api/models/health-settings - global daily-sweep switch + last run info
export async function GET() {
  return NextResponse.json(await getHealthSettings());
}

// PUT /api/models/health-settings - toggle the daily sweep globally
export async function PUT(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body?.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  return NextResponse.json(await saveHealthSettings({ enabled: body.enabled }));
}
