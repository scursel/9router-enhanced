import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import {
  getHealthRule,
  saveHealthRule,
  getHealthSettings,
  saveHealthSettings,
} from "@/lib/modelHealth/rules.js";
import { runModelHealthSweep } from "@/lib/modelHealth/sweep.js";
import { acquireProviderLease, releaseProviderLease } from "@/lib/db/index.js";
import { LEASE_TTL_MS } from "@/lib/modelHealth/constants.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { isKnownProvider } from "@/app/api/models/import/isKnownProvider.js";

const forbidden = () => NextResponse.json({ error: "forbidden" }, { status: 403 });

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch). The dashboardGuard alone would
// also let ordinary API keys / the CLI token through — not acceptable for
// routes that trigger sweeps.

// GET /api/providers/[providerId]/health - saved daily-sweep rule + global settings
export async function GET(request, { params }) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const { providerId } = await params;
  const [rule, settings] = await Promise.all([
    getHealthRule(providerId),
    getHealthSettings(),
  ]);
  return NextResponse.json({ rule, settings });
}

// PUT /api/providers/[providerId]/health - enable/disable the daily sweep rule
export async function PUT(request, { params }) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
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

// POST /api/providers/[providerId]/health - run a manual sweep, NDJSON events.
// Acquires the provider lease BEFORE anything else (409 when held) and
// releases it when the stream finishes.
export async function POST(request, { params }) {
  const { providerId } = await params;
  if (!isKnownProvider(providerId)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 404 });
  }
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const leaseOwner = `health-manual:${randomUUID()}`;
  const acquired = await acquireProviderLease(providerId, leaseOwner, LEASE_TTL_MS);
  if (!acquired) {
    return NextResponse.json({ error: "already_running" }, { status: 409 });
  }

  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  request?.signal?.addEventListener?.("abort", onAbort, { once: true });

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };
      const errorResult = {
        providerId, storageAlias: providerId, status: "error",
        ok: [], removed: [], disabled: [], suspects: [], inconclusive: [],
        untestable: [], combosChanged: [], combosSkipped: [], aliasesRemoved: [],
      };
      let result = errorResult;
      let threw = false;
      try {
        result = await runModelHealthSweep({
          providerId,
          mode: "manual",
          leaseOwner,
          signal: abortController.signal,
          onEvent: send,
        });
      } catch {
        threw = true;
        result = errorResult;
      }
      try {
        await saveHealthSettings({ lastRunAt: new Date().toISOString(), lastResult: result });
      } catch { /* bookkeeping must not break the stream */ }
      if (threw) send({ type: "done", result });
      closed = true;
      try { await releaseProviderLease(providerId, leaseOwner); } catch { /* best-effort */ }
      request?.signal?.removeEventListener?.("abort", onAbort);
      try { controller.close(); } catch { /* already closed */ }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-cache",
    },
  });
}
