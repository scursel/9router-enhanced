import { vibeProxyConfigError } from "open-sse/executors/mistral-vibe.js";
import { isVibeKey } from "open-sse/services/usage/mistral.js";
import { NextResponse } from "next/server";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import {
  getProviderConnectionById,
  getProxyPoolById,
  updateProviderConnection,
  deleteProviderConnection,
} from "@/models";
import { toProviderConnectionResponse, SECRET_PROVIDER_SPECIFIC_KEYS } from "@/lib/providerConnectionResponse";
import { validateLocalBalancePatch } from "open-sse/services/usage/localBalance.js";
import { invalidateLocalBalanceCache } from "@/lib/localBalanceGuard.js";
import { invalidateAlibabaTokenPlanCache } from "open-sse/services/usage/alibabaTokenPlan.js";
import {
  ALIBABA_QUOTA_PROVIDERS,
  ALIBABA_SEC_TOKEN_KEYS,
  QUOTA_COOKIE_KEYS,
  validateQuotaCookieInput,
} from "open-sse/config/alibabaQuotaConstants.js";

function normalizeProxyConfig(body = {}) {
  const hasAnyProxyField =
    Object.prototype.hasOwnProperty.call(body, "connectionProxyEnabled") ||
    Object.prototype.hasOwnProperty.call(body, "connectionProxyUrl") ||
    Object.prototype.hasOwnProperty.call(body, "connectionNoProxy");

  if (!hasAnyProxyField) return { hasAnyProxyField: false };

  const enabled = body?.connectionProxyEnabled === true;
  const url = typeof body?.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
  const noProxy = typeof body?.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";

  if (enabled && !url) {
    return {
      hasAnyProxyField: true,
      error: "Connection proxy URL is required when connection proxy is enabled",
    };
  }

  return {
    hasAnyProxyField: true,
    connectionProxyEnabled: enabled,
    connectionProxyUrl: url,
    connectionNoProxy: noProxy,
  };
}

async function normalizeProxyPoolUpdate(proxyPoolIdInput) {
  if (proxyPoolIdInput === undefined) {
    return { hasProxyPoolField: false, proxyPoolId: null };
  }

  if (proxyPoolIdInput === null || proxyPoolIdInput === "" || proxyPoolIdInput === "__none__") {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPoolId = String(proxyPoolIdInput).trim();
  if (!proxyPoolId) {
    return { hasProxyPoolField: true, proxyPoolId: null };
  }

  const proxyPool = await getProxyPoolById(proxyPoolId);
  if (!proxyPool) {
    return { hasProxyPoolField: true, error: "Proxy pool not found" };
  }

  return { hasProxyPoolField: true, proxyPoolId };
}

function normalizeIncomingAlibabaCookies(provider, rawIncoming, mergedPsd) {
  if (!ALIBABA_QUOTA_PROVIDERS.has(provider)) return null;
  for (const key of QUOTA_COOKIE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(rawIncoming, key)) continue;
    const rawVal = rawIncoming[key];
    if (rawVal === null) {
      if (key === "quotaCookie") {
        for (const alias of QUOTA_COOKIE_KEYS) delete mergedPsd[alias];
        for (const secKey of ALIBABA_SEC_TOKEN_KEYS) delete mergedPsd[secKey];
      }
      continue;
    }
    if (rawVal === "") continue;
    const check = validateQuotaCookieInput(rawVal);
    if (check.kind === "invalid" || check.kind === "blank") {
      return "Invalid console cookie format";
    }
    if (check.kind === "valid") {
      mergedPsd[key] = check.value;
      if (key === "quotaCookie") {
        for (const alias of QUOTA_COOKIE_KEYS) {
          if (alias !== "quotaCookie") delete mergedPsd[alias];
        }
        for (const secKey of ALIBABA_SEC_TOKEN_KEYS) delete mergedPsd[secKey];
      }
    }
  }
  return null;
}

function shouldMergeProviderSpecificData(existing, incoming, hasLegacyProxy, hasProxyPoolField) {
  return existing !== undefined || incoming !== undefined || hasLegacyProxy || hasProxyPoolField;
}

// The stored row plus this update, not the old row beside the patch. A legacy
// proxy only blocks the write when it is still there afterwards; clearing it is
// the way out of a connection that was saved before the restriction.
function resultingVibeConfig(existing, body, providerSpecificData) {
  const merged = { ...(existing?.providerSpecificData || {}) };
  if (providerSpecificData && typeof providerSpecificData === "object" && !Array.isArray(providerSpecificData)) {
    Object.assign(merged, providerSpecificData);
  }
  const hasLegacyField = ["connectionProxyEnabled", "connectionProxyUrl", "connectionNoProxy"]
    .some((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (hasLegacyField) {
    merged.connectionProxyEnabled = body.connectionProxyEnabled === true;
    merged.connectionProxyUrl = typeof body.connectionProxyUrl === "string" ? body.connectionProxyUrl.trim() : "";
    merged.connectionNoProxy = typeof body.connectionNoProxy === "string" ? body.connectionNoProxy.trim() : "";
  }
  if (Object.prototype.hasOwnProperty.call(body, "proxyPoolId")) {
    const pool = body.proxyPoolId;
    if (pool === null || pool === "" || pool === "__none__") delete merged.proxyPoolId;
    else merged.proxyPoolId = String(pool);
  }
  for (const key of ["strictProxy", "vercelRelayUrl", "connectionProxyPoolId"]) {
    if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
    if (body[key] === null || body[key] === "" || body[key] === false) delete merged[key];
    else merged[key] = body[key];
  }
  return merged;
}

const VIBE_PROXY_RECOVERY_HINT = "Clear connectionProxyEnabled (set false), proxyPoolId (null), strictProxy, vercelRelayUrl, and connectionProxyPoolId, then update again.";

// GET /api/providers/[id] - Get single connection
export async function GET(request, { params }) {
  try {
    const denied = await requireDashboardApiAccess(request);
    if (denied) return denied;
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(connection) });
  } catch (error) {
    console.log("Error fetching connection:", error);
    return NextResponse.json({ error: "Failed to fetch connection" }, { status: 500 });
  }
}

// PUT /api/providers/[id] - Update connection
export async function PUT(request, { params }) {
  try {
    const denied = await requireDashboardApiAccess(request);
    if (denied) return denied;
    const { id } = await params;
    const body = await request.json();
    const {
      name,
      priority,
      globalPriority,
      defaultModel,
      isActive,
      apiKey,
      testStatus,
      lastError,
      lastErrorAt,
      providerSpecificData,
      localBalanceAction,
    } = body;

    if (localBalanceAction !== undefined) {
      const hasOtherUpdateFields =
        name !== undefined ||
        priority !== undefined ||
        globalPriority !== undefined ||
        defaultModel !== undefined ||
        isActive !== undefined ||
        apiKey !== undefined ||
        testStatus !== undefined ||
        lastError !== undefined ||
        lastErrorAt !== undefined ||
        providerSpecificData !== undefined ||
        Object.prototype.hasOwnProperty.call(body, "connectionProxyEnabled") ||
        Object.prototype.hasOwnProperty.call(body, "connectionProxyUrl") ||
        Object.prototype.hasOwnProperty.call(body, "connectionNoProxy") ||
        Object.prototype.hasOwnProperty.call(body, "proxyPoolId");
      if (hasOtherUpdateFields) {
        return NextResponse.json(
          { error: "localBalanceAction cannot be combined with connection fields" },
          { status: 400 },
        );
      }
      if (!localBalanceAction || typeof localBalanceAction !== "object" || Array.isArray(localBalanceAction)) {
        return NextResponse.json({ error: "Invalid localBalanceAction" }, { status: 400 });
      }
      const actionType = localBalanceAction.type;
      const amount = localBalanceAction.amount;
      const fxRate = localBalanceAction.fxRate;
      if (actionType !== "calibrate" && actionType !== "topup") {
        return NextResponse.json({ error: "Invalid localBalanceAction.type" }, { status: 400 });
      }
      if (
        typeof amount !== "number" ||
        !Number.isFinite(amount) ||
        amount > 1e9 ||
        (actionType === "calibrate" ? amount < 0 : amount <= 0)
      ) {
        return NextResponse.json({ error: "Invalid localBalanceAction.amount" }, { status: 400 });
      }
      if (
        fxRate !== undefined &&
        (typeof fxRate !== "number" || !Number.isFinite(fxRate) || fxRate <= 0 || fxRate >= 1000)
      ) {
        return NextResponse.json({ error: "Invalid localBalanceAction.fxRate" }, { status: 400 });
      }

      let actionError = null;
      const updatedAction = await updateProviderConnection(id, (existingConn) => {
        const existingLb = existingConn?.providerSpecificData?.localBalance;
        if (!existingLb || existingLb.enabled !== true) {
          actionError = "Local balance is not enabled for this connection";
          return null;
        }
        const candidate =
          actionType === "calibrate"
            ? {
                ...existingLb,
                initialAmount: amount,
                since: new Date().toISOString(),
                ...(fxRate !== undefined ? { fxRate } : {}),
              }
            : {
                ...existingLb,
                initialAmount: (Number(existingLb.initialAmount) || 0) + amount,
              };
        const check = validateLocalBalancePatch(candidate);
        if (!check.valid) {
          actionError = check.error;
          return null;
        }
        return {
          providerSpecificData: {
            ...(existingConn.providerSpecificData || {}),
            localBalance: check.value,
          },
        };
      });

      if (!updatedAction) {
        return NextResponse.json({ error: "Connection not found" }, { status: 404 });
      }
      if (actionError) {
        return NextResponse.json({ error: actionError }, { status: 400 });
      }
      invalidateLocalBalanceCache(id);
      return NextResponse.json({ connection: toProviderConnectionResponse(updatedAction) });
    }

    const existing = await getProviderConnectionById(id);
    if (!existing) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (existing.provider === "mistral-vibe") {
      const proxyError = vibeProxyConfigError(resultingVibeConfig(existing, body, providerSpecificData));
      if (proxyError) {
        return NextResponse.json({ error: `${proxyError}. ${VIBE_PROXY_RECOVERY_HINT}` }, { status: 400 });
      }
      if (apiKey !== undefined && !await isVibeKey(apiKey)) {
        return NextResponse.json({ error: "A Mistral Vibe plan key is required" }, { status: 400 });
      }
    }
    const proxyConfig = normalizeProxyConfig(body);
    if (proxyConfig.error) {
      return NextResponse.json({ error: proxyConfig.error }, { status: 400 });
    }

    const proxyPoolResult = await normalizeProxyPoolUpdate(body.proxyPoolId);
    if (proxyPoolResult.error) {
      return NextResponse.json({ error: proxyPoolResult.error }, { status: 400 });
    }

    // Root-level strict-proxy fields are the recovery contract the guard above
    // already validated via resultingVibeConfig; the persisted row must match it.
    const hasStrictProxyRootField = ["strictProxy", "vercelRelayUrl", "connectionProxyPoolId"]
      .some((key) => Object.prototype.hasOwnProperty.call(body, key));

    let validationError = null;
    let validationStatus = 400;
    const updated = await updateProviderConnection(id, (liveExisting) => {
      if (!liveExisting) return null;
      const patch = {};
      if (name !== undefined) patch.name = name;
      if (priority !== undefined) patch.priority = priority;
      if (globalPriority !== undefined) patch.globalPriority = globalPriority;
      if (defaultModel !== undefined) patch.defaultModel = defaultModel;
      if (isActive !== undefined) patch.isActive = isActive;
      if (apiKey && liveExisting.authType === "apikey") patch.apiKey = apiKey;
      if (testStatus !== undefined) patch.testStatus = testStatus;
      if (lastError !== undefined) patch.lastError = lastError;
      if (lastErrorAt !== undefined) patch.lastErrorAt = lastErrorAt;

      if (
        shouldMergeProviderSpecificData(
          liveExisting.providerSpecificData,
          providerSpecificData,
          proxyConfig.hasAnyProxyField,
          proxyPoolResult.hasProxyPoolField || (existing.provider === "mistral-vibe" && hasStrictProxyRootField)
        )
      ) {
        const rawIncoming =
          providerSpecificData && typeof providerSpecificData === "object" && !Array.isArray(providerSpecificData)
            ? providerSpecificData
            : {};
        const incomingProviderSpecificData = { ...rawIncoming };
        delete incomingProviderSpecificData.hasQuotaCookie;
        // The edit form cannot read stored secrets back (they are redacted from the
        // response). An empty field means keep the saved credential; null explicitly
        // removes it.
        for (const key of SECRET_PROVIDER_SPECIFIC_KEYS) {
          if (incomingProviderSpecificData[key] === "") delete incomingProviderSpecificData[key];
        }
        patch.providerSpecificData = {
          ...(liveExisting.providerSpecificData || {}),
          ...incomingProviderSpecificData,
        };
        delete patch.providerSpecificData.hasQuotaCookie;
        for (const key of SECRET_PROVIDER_SPECIFIC_KEYS) {
          if (incomingProviderSpecificData[key] === null) delete patch.providerSpecificData[key];
        }

        const cookieError = normalizeIncomingAlibabaCookies(
          liveExisting.provider,
          rawIncoming,
          patch.providerSpecificData,
        );
        if (cookieError) {
          validationError = cookieError;
          return null;
        }

        if (Object.prototype.hasOwnProperty.call(incomingProviderSpecificData, "localBalance")) {
          if (incomingProviderSpecificData.localBalance === null) {
            delete patch.providerSpecificData.localBalance;
          } else {
            const rawLb = incomingProviderSpecificData.localBalance;
            const existingLb = liveExisting.providerSpecificData?.localBalance;
            const candidate =
              rawLb &&
              typeof rawLb === "object" &&
              !Array.isArray(rawLb) &&
              rawLb.since === undefined &&
              existingLb?.enabled === true &&
              existingLb?.since
                ? { ...rawLb, since: existingLb.since }
                : rawLb;
            const check = validateLocalBalancePatch(candidate);
            if (!check.valid) {
              validationError = check.error;
              return null;
            }
            patch.providerSpecificData.localBalance = check.value;
          }
        }

        if (proxyConfig.hasAnyProxyField) {
          patch.providerSpecificData.connectionProxyEnabled = proxyConfig.connectionProxyEnabled;
          patch.providerSpecificData.connectionProxyUrl = proxyConfig.connectionProxyUrl;
          patch.providerSpecificData.connectionNoProxy = proxyConfig.connectionNoProxy;
        }

        if (proxyPoolResult.hasProxyPoolField) {
          if (proxyPoolResult.proxyPoolId === null) {
            delete patch.providerSpecificData.proxyPoolId;
          } else {
            patch.providerSpecificData.proxyPoolId = proxyPoolResult.proxyPoolId;
          }
        }

        // Persist the root-level strict-proxy clearing the guard validated:
        // null/""/false removes the stored key (same semantics as
        // resultingVibeConfig), anything else stores it. Without this the
        // recovery update answers 200 but the legacy value survives, and the
        // next rename bounces with 400 again. Scoped to mistral-vibe: the
        // recovery contract is vibe-only, and chatCore consumes these fields
        // for credential traffic — other providers must not grow new stored
        // proxy fields from a PUT body (audit finding).
        if (liveExisting.provider === "mistral-vibe") {
          for (const key of ["strictProxy", "vercelRelayUrl", "connectionProxyPoolId"]) {
            if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
            if (body[key] === null || body[key] === "" || body[key] === false) delete patch.providerSpecificData[key];
            else patch.providerSpecificData[key] = body[key];
          }
        }
      }
      return patch;
    });

    if (validationError) {
      return NextResponse.json({ error: validationError }, { status: validationStatus });
    }

    // T1.5 §B2: the row can be deleted between the `existing` snapshot above
    // and this write — updateProviderConnection then returns null and
    // `{...updated}` used to spread it into `{}` → 200 {connection:{}}.
    if (!updated) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    invalidateLocalBalanceCache(id);
    if (ALIBABA_QUOTA_PROVIDERS.has(updated.provider)) {
      invalidateAlibabaTokenPlanCache(id);
    }

    return NextResponse.json({ connection: toProviderConnectionResponse(updated) });
  } catch (error) {
    console.log("Error updating connection:", error?.name || "Error");
    return NextResponse.json({ error: "Failed to update connection" }, { status: 500 });
  }
}

// DELETE /api/providers/[id] - Delete connection
export async function DELETE(request, { params }) {
  try {
    const denied = await requireDashboardApiAccess(request);
    if (denied) return denied;
    const { id } = await params;

    const deleted = await deleteProviderConnection(id);
    if (!deleted) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }
    invalidateAlibabaTokenPlanCache(id);

    return NextResponse.json({ message: "Connection deleted successfully" });
  } catch (error) {
    console.log("Error deleting connection:", error?.name || "Error");
    return NextResponse.json({ error: "Failed to delete connection" }, { status: 500 });
  }
}
