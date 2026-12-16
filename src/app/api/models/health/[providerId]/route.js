import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getHealthRule } from "@/lib/modelHealth/rules.js";
import { runModelHealthSweep } from "@/lib/modelHealth/sweep.js";
import {
  acquireProviderLease, releaseProviderLease,
  getRemovedModels, getSuspects, getReviewEntries,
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
// pending suspects ((id, type) + verdict/reasonCode only) and pending
// review entries ("needs your review": ids/codes/status only).
export async function GET(request, { params }) {
  if (!(await requireDashboardAdmin(request))) return forbidden();
  const { providerId } = await params;
  const storageAlias = resolveStorageAlias(providerId);
  const [rule, removed, suspectsMap, review] = await Promise.all([
    getHealthRule(providerId),
    getRemovedModels(storageAlias),
    getSuspects(storageAlias),
    getReviewEntries(storageAlias),
  ]);
  const suspects = Object.entries(suspectsMap || {}).map(([key, s]) => {
    const sep = key.indexOf("\u0000");
    return {
      id: sep >= 0 ? key.slice(0, sep) : key,
      type: sep >= 0 ? key.slice(sep + 1) : (s?.type || "llm"),
      verdict: s?.verdict, reasonCode: s?.reasonCode,
    };
  });
  return NextResponse.json({ rule, removed, suspects, review: review || [] });
}

// POST /api/models/health/[providerId] - run a manual sweep, NDJSON events.
// Acquires the provider lease BEFORE creating the stream (409 when held)
// and releases it in the stream's finally path.
export async function POST(request, { params }) {
  // Combine the request signal and the stream-cancel signal FIRST: a client
  // that disconnects during auth/lease acquisition must cancel the run. An
  // "abort" listener attached later never fires for an already-aborted
  // signal, which previously let a disconnected request still apply changes.
  const abortController = new AbortController();
  const onAbort = () => abortController.abort();
  const reqSignal = request?.signal ?? null;
  if (reqSignal?.aborted) abortController.abort();
  else reqSignal?.addEventListener?.("abort", onAbort, { once: true });
  const cleanupSignal = () => {
    try { reqSignal?.removeEventListener?.("abort", onAbort); } catch { /* best-effort */ }
  };
  const cancelled = () => NextResponse.json({ error: "cancelled" }, { status: 499 });

  const { providerId } = await params;
  if (abortController.signal.aborted) { cleanupSignal(); return cancelled(); }
  if (!isKnownProvider(providerId)) {
    cleanupSignal();
    return NextResponse.json({ error: "Unknown provider" }, { status: 404 });
  }
  if (!(await requireDashboardAdmin(request))) { cleanupSignal(); return forbidden(); }
  if (abortController.signal.aborted) { cleanupSignal(); return cancelled(); }
  const leaseOwner = `health-manual:${randomUUID()}`;
  const acquired = await acquireProviderLease(providerId, leaseOwner, LEASE_TTL_MS);
  if (!acquired) {
    cleanupSignal();
    return NextResponse.json({ error: "already_running" }, { status: 409 });
  }
  if (abortController.signal.aborted) {
    try { await releaseProviderLease(providerId, leaseOwner); } catch { /* best-effort */ }
    cleanupSignal();
    return cancelled();
  }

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
      cleanupSignal();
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
