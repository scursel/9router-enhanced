import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { listImportCandidates, resolveStorageAlias } from "@/lib/modelImport/candidates.js";
import {
  acquireProviderLease, renewProviderLease, releaseProviderLease,
  clearRemovedModelsTx, getSuspectsTx, setSuspectsTx,
  getAdapter, isLeaseHeldTx,
} from "@/lib/db/index.js";
import { LEASE_TTL_MS } from "@/lib/modelHealth/constants.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { runImport } from "@/lib/modelImport/runImport.js";
import { getImportRule } from "@/lib/modelImport/rules.js";
import { toImportRequestModel } from "@/shared/utils/importProviderModels.js";
import { isKnownProvider } from "@/app/api/models/import/isKnownProvider.js";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";

export const dynamic = "force-dynamic";

const MAX_MODELS = 1000;

// Validate + normalize the POST body's `models` array. Returns null on any
// validation failure (caller responds 400), otherwise the normalized list.
function normalizeModels(models) {
  if (!Array.isArray(models) || models.length === 0 || models.length > MAX_MODELS) return null;

  const out = [];
  for (const model of models) {
    if (!model || typeof model !== "object") return null;
    const id = model.id;
    if (typeof id !== "string" || id.trim() === "") return null;

    const item = toImportRequestModel(model);
    // Old open picker tabs submitted the full display row without its
    // provenance flag. Keep the selection, but never promote its number.
    // Direct API clients may still supply just { id, contextLength }.
    if (item.contextLengthEstimated == null && model.kind && model.name && "reasoning" in model) {
      item.contextLength = null;
    }
    if (item.contextLengthEstimated === false) delete item.contextLengthEstimated;
    out.push(item);
  }
  return out;
}

// GET /api/models/import/[providerId] - importable candidates + saved rule
export async function GET(request, { params }) {
  const { providerId } = await params;
  if (!isKnownProvider(providerId)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 404 });
  }

  try {
    const candidates = await listImportCandidates(providerId);
    const rule = await getImportRule(providerId);
    return NextResponse.json({ ...candidates, rule });
  } catch (error) {
    console.log("Error listing import candidates (candidates_failed)");
    return NextResponse.json({ error: "candidates_failed" }, { status: 502 });
  }
}

// POST /api/models/import/[providerId] - stream an import batch as NDJSON
export async function POST(request, { params }) {
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  const { providerId } = await params;
  if (!isKnownProvider(providerId)) {
    return NextResponse.json({ error: "Unknown provider" }, { status: 404 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const models = normalizeModels(body?.models);
  if (!models) {
    return NextResponse.json(
      { error: "models must be a non-empty array (max 1000) of { id }" },
      { status: 400 },
    );
  }

  const testFirst = body?.testFirst === true;
  const storageAlias = resolveStorageAlias(providerId);

  // Manual import holds the provider lease (shared with the health sweep):
  // a sweep applies nothing while an import is writing, and vice versa.
  const leaseOwner = `import-manual:${randomUUID()}`;
  const acquired = await acquireProviderLease(providerId, leaseOwner, LEASE_TTL_MS);
  if (!acquired) {
    return NextResponse.json({ error: "busy" }, { status: 409 });
  }
  // Manual resurrection clears tombstones/suspects only for ids that were
  // actually imported (after runImport) — pre-clearing would resurrect a
  // model whose testFirst probe failed and nothing was imported.
  const forceKind =
    isOpenAICompatibleProvider(providerId) || isAnthropicCompatibleProvider(providerId) ? "llm" : null;
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const onAbort = () => {
        // Stop enqueueing on client disconnect. runImport also gets the same
        // signal: it stops starting new models once aborted, but lets any
        // in-flight probe/import finish rather than cutting it off mid-call.
        closed = true;
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      const emit = (event) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          closed = true;
        }
      };

      const renewLease = async () => {
        try { return await renewProviderLease(providerId, leaseOwner, LEASE_TTL_MS); }
        catch { return false; }
      };
      try {
        const result = await runImport({
          providerId, storageAlias, models, testFirst, forceKind, signal: request.signal, onEvent: emit,
          leaseOwner,
          deps: { onEachModel: renewLease, beforeWrite: renewLease },
        });
        const importedIds = result?.imported || [];
        if (importedIds.length > 0) {
          try {
            // Ownership-checked cleanup in ONE transaction: the lease
            // check and both writes are atomic — a lease lost mid-cleanup
            // can no longer clear tombstones/suspects after the check.
            const adapter = await getAdapter();
            adapter.transaction(() => {
              if (!isLeaseHeldTx(adapter, providerId, leaseOwner)) return;
              clearRemovedModelsTx(adapter, storageAlias, importedIds);
              const suspects = getSuspectsTx(adapter, storageAlias);
              const remaining = Object.fromEntries(Object.entries(suspects).filter(([k]) => {
                const sep = k.indexOf("\u0000");
                return !importedIds.includes(sep >= 0 ? k.slice(0, sep) : k);
              }));
              if (Object.keys(remaining).length !== Object.keys(suspects).length) {
                setSuspectsTx(adapter, storageAlias, remaining);
              }
            });
          } catch {
            // The import already landed; a lingering tombstone only blocks
            // the next auto-import until the user re-imports. Never fail the
            // stream for resurrection bookkeeping.
          }
        }
      } catch {
        emit({ type: "error", error: "import_failed" });
      } finally {
        await releaseProviderLease(providerId, leaseOwner).catch(() => {});
        request.signal.removeEventListener("abort", onAbort);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed/errored — nothing left to do.
          }
        }
      }
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "application/x-ndjson" },
  });
}
