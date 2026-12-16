import { NextResponse } from "next/server";
import { getSettings } from "@/lib/db/index.js";
import { listImportRules } from "@/lib/modelImport/rules.js";
import { runAllAutoImports } from "@/lib/modelImport/autoImport.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";

export const dynamic = "force-dynamic";

// GET /api/models/import/auto - current auto-import settings + saved rules
export async function GET() {
  try {
    const settings = await getSettings();
    const rules = await listImportRules();
    return NextResponse.json({ settings: settings.autoModelImport, rules });
  } catch {
    console.log("Error reading auto-import settings (import_failed)");
    return NextResponse.json({ errorCode: "import_failed" }, { status: 500 });
  }
}

// POST /api/models/import/auto - trigger a daily auto-import sweep now
export async function POST(request) {
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  try {
    const result = await runAllAutoImports();

    if (result?.busy) {
      return NextResponse.json({ error: "Auto-import already running" }, { status: 409 });
    }
    if (result?.errorCode) {
      return NextResponse.json({ errorCode: result.errorCode }, { status: 500 });
    }

    return NextResponse.json(result);
  } catch {
    console.log("Error running auto-import sweep (import_failed)");
    return NextResponse.json({ errorCode: "import_failed" }, { status: 500 });
  }
}
