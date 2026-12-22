import { NextResponse } from "next/server";
import { getProviderConnectionById } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { hasValidCliToken } from "@/dashboardGuard.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import { withModelCapabilities, discoverConnectionModels, discoveryWarningCode } from "@/lib/modelCatalog/discovery";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels({ params }, forceRefresh, manual = false) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (connection.isActive === false || (manual && !supportsLiveCatalog(connection))) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    const { provider } = connection;
    const compatible = isOpenAICompatibleProvider(provider) || isAnthropicCompatibleProvider(provider);
    if (compatible && !connection.providerSpecificData?.baseUrl) {
      return NextResponse.json({ error: "No base URL configured for this compatible provider" }, { status: 400 });
    }

    // A compatible node is often a local server whose list changes by the minute, so opening
    // it always asks the node; the saved list covers for it when the node is down.
    const result = supportsLiveCatalog(connection)
      ? await getProviderCatalog(provider, forceRefresh || compatible)
      : await discoverConnectionModels(connection);
    // Fixed codes only: upstream bodies and exception text can carry secrets.
    const { warningCode } = result;
    if (result.error) {
      return NextResponse.json({ error: result.error, warningCode }, { status: result.status || 502 });
    }
    // Nous ids carry a vendor namespace that Basic Chat would read as the provider. Qoder ids
    // stay bare: the provider page and the pickers add the alias themselves.
    const models = provider === "nous"
      ? result.models.map((model) => ({ ...model, id: `${provider}/${model.id}` }))
      : result.models;
    return NextResponse.json({
      provider, connectionId: id,
      models: withModelCapabilities(provider, models),
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
      warningCode,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models", warningCode: discoveryWarningCode(error) }, { status: 500 });
  }
}

export async function GET(request, context) {
  // Detect, import and health review record what the provider says now, so a saved list up
  // to six hours old is not enough. Only our own internal token may ask for that.
  const fresh = Boolean(request?.url) && new URL(request.url).searchParams.get("fresh") === "1"
    && await hasValidCliToken(request);
  return listModels(context, fresh);
}

export async function POST(request, context) {
  // Spends the account's credential on demand: dashboard admins only, never plain API keys.
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return listModels(context, true, true);
}
