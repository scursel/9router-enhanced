import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getHealthRule } from "@/lib/modelHealth/rules.js";
import { runModelHealthSweep } from "@/lib/modelHealth/sweep.js";
import {
  acquireProviderLease, releaseProviderLease,
  getRemovedModels, getSuspects,
} from "@/lib/db/index.js";
import { resolveStorageAlias } from "@/lib/modelImport/candidates.js";
import { LEASE_TTL_MS } from "@/lib/modelHealth/constants.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { isKnownProvider } from "@/app/api/models/import/isKnownProvider.js";

const forbidden = () => NextResponse.json({ error: "forbidden" }, { status: 403 });

export const dynamic = "force-dynamic";

// Auth: requireDashboardAdmin (verified dashboard session cookie, or the
// strict trusted-loopback no-login branch). The dashboardGuard alone would
// also let ordinary API keys / the CLI token through — not acceptable for
// routes that trigger sweeps.

// GET /api/models/health/[providerId] - saved daily-sweep rule, tombstones,
// and pending suspects (ids + verdict/reasonCode only).
export async function GET(request, { params }) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const { providerId } = await params;
  const storageAlias = resolveStorageAlias(providerId);
  const [rule, removed, suspectsMap] = await Promise.all([
    getHealthRule(providerId),
    getRemovedModels(storageAlias),
    getSuspects(storageAlias),
  ]);
  const suspects = Object.entries(suspectsMap || {}).map(([id, s]) => ({
    id, verdict: s.verdict, reasonCode: s.reasonCode,
  }));
  return NextResponse.json({ rule, removed, suspects });
}

// POST /api/models/health/[providerId] - run a manual sweep, NDJSON events.
// Acquires the provider lease BEFORE creating the stream (409 when held)
// and releases it in the stream's finally path.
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
    cancel() {
      // Client went away mid-sweep: abort the run (nothing applied).
      abortController.abort();
    },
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
      } finally {
        // Lease release is unconditional. NOTE: a manual run never writes
        // the global daily settings (lastRunAt/lastResult) — those belong
        // to runAllHealthSweeps; a cancelled/failed manual run must not
        // mark the daily routine done or skip other providers.
        try { await releaseProviderLease(providerId, leaseOwner); } catch { /* best-effort */ }
      }
      if (threw) send({ type: "done", result });
      closed = true;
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
