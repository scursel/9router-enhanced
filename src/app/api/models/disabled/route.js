import { NextResponse } from "next/server";
import { getDisabledModels, disableModels } from "@/lib/disabledModelsDb";
import {
  clearRemovedModels, getAdapter, getDisabledTx, enableModelsTx, clearRemovedModelsTx,
} from "@/lib/db/index.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";

export const dynamic = "force-dynamic";

// GET /api/models/disabled?providerAlias=xxx
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    const all = await getDisabledModels();
    if (providerAlias) return NextResponse.json({ ids: all[providerAlias] || [] });
    return NextResponse.json({ disabled: all });
  } catch (error) {
    console.log("Error fetching disabled models:", error);
    return NextResponse.json({ error: "Failed to fetch disabled models" }, { status: 500 });
  }
}

// POST /api/models/disabled  body: { providerAlias, ids: [...] }
export async function POST(request) {
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  try {
    const { providerAlias, ids } = await request.json();
    if (!providerAlias || !Array.isArray(ids)) {
      return NextResponse.json({ error: "providerAlias and ids[] required" }, { status: 400 });
    }
    // Manual action = user intent overrides the sweep: clear tombstones first.
    await clearRemovedModels(providerAlias, ids);
    await disableModels(providerAlias, ids);
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error disabling models:", error);
    return NextResponse.json({ error: "Failed to disable models" }, { status: 500 });
  }
}

// DELETE /api/models/disabled?providerAlias=xxx[&id=yyy]
export async function DELETE(request) {
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  try {
    const { searchParams } = new URL(request.url);
    const providerAlias = searchParams.get("providerAlias");
    const id = searchParams.get("id");
    if (!providerAlias) {
      return NextResponse.json({ error: "providerAlias required" }, { status: 400 });
    }
    // Enable-All clears tombstones ONLY for ids actually re-enabled, in the
    // same transaction — unrelated user-deletion tombstones must survive.
    const adapter = await getAdapter();
    adapter.transaction(() => {
      const current = getDisabledTx(adapter, providerAlias);
      const targets = id ? [id] : current;
      clearRemovedModelsTx(adapter, providerAlias, targets);
      enableModelsTx(adapter, providerAlias, targets);
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.log("Error enabling models:", error);
    return NextResponse.json({ error: "Failed to enable models" }, { status: 500 });
  }
}
