import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { requireDashboardApiAccess } from "@/dashboardGuard";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { normalizeDomainList, normalizeEmailList } from "@/lib/auth/ssoAllowlist";
import { resetComboRotation } from "open-sse/services/combo.js";
import { requireDashboardAdmin } from "@/lib/auth/requireDashboardAdmin.js";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915).
// autoModelHealth / autoModelHealthRules are owned by
// /api/models/health/auto and autoModelImportRules by the validated
// import-rule route (lease-guarded writes) — the generic PATCH must not
// overwrite any of them.
const PROTECTED_SETTING_KEYS = ["password", "mitmSudoEncrypted", "autoModelHealth", "autoModelHealthRules", "autoModelImportRules"];

export async function GET(request) {
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const settings = await getSettings();
    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    
    return NextResponse.json({ 
      ...safeSettings, 
      enableRequestLogs,
      enableTranslator,
      hasPassword: !!password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error getting settings:", error);
    // Generic client message; the real failure detail stays in the server log.
    return NextResponse.json({ error: "Failed to load settings" }, { status: 500 });
  }
}

const MAX_PROMPT_CONFIG_BYTES = 1024 * 1024;

function validatePromptConfig(config) {
  if (!Array.isArray(config?.presets) || typeof config.active !== "string") return "Invalid prompt presets";
  if (Buffer.byteLength(JSON.stringify(config)) > MAX_PROMPT_CONFIG_BYTES) return "Prompt presets exceed 1 MB";

  const names = new Set();
  const hasText = value => typeof value === "string" && value.trim();
  for (const preset of config.presets) {
    if (!hasText(preset?.name) || preset.name !== preset.name.trim()) return "Enter a preset name";
    const key = preset.name.toLowerCase();
    if (names.has(key)) return "Preset names must be unique";
    names.add(key);
    if (typeof preset.system !== "string" || !Array.isArray(preset.pairs)) return "Invalid prompt preset";
    if (preset.pairs.some(pair => !hasText(pair?.user) || !hasText(pair?.assistant))) {
      return "Complete both messages in each pair";
    }
  }
  if (config.presets.length ? !config.presets.some(p => p.name === config.active) : config.active !== "") {
    return "Invalid active preset";
  }
  return null;
}

export async function PATCH(request) {
  // Settings writes are dashboard-admin only: the dashboardGuard alone also
  // admits CLI-token / ordinary API-key callers, which must not rewrite
  // global settings (incl. import/health enrolment).
  if (!(await requireDashboardAdmin(request))) {
    return NextResponse.json({ error: "forbidden" }, { status: 403, headers: SETTINGS_RESPONSE_HEADERS });
  }
  try {
    const denied = await requireDashboardApiAccess(request, SETTINGS_RESPONSE_HEADERS);
    if (denied) return denied;
    const body = await request.json();
    if (body.customPromptConfig !== undefined) {
      const error = validatePromptConfig(body.customPromptConfig);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const { active, presets } = body.customPromptConfig;
      body.customPromptConfig = {
        active,
        presets: presets.map(({ name, system, pairs }) => ({
          name, system, pairs: pairs.map(({ user, assistant }) => ({ user, assistant })),
        })),
      };
    }
    if ((body.customPromptEnabled !== undefined && typeof body.customPromptEnabled !== "boolean") ||
        (body.customPrompt !== undefined && typeof body.customPrompt !== "string")) {
      return NextResponse.json({ error: "Invalid custom prompt settings" }, { status: 400 });
    }
    if (body.customPrompt !== undefined && Buffer.byteLength(body.customPrompt) > MAX_PROMPT_CONFIG_BYTES) {
      return NextResponse.json({ error: "Custom prompt exceeds 1 MB" }, { status: 400 });
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    // SSO allowlists are stored normalized (trimmed, lowercased, deduped) so the
    // OIDC/SAML callbacks can match without re-implementing the rules.
    for (const [key, normalize] of [
      ["ssoAllowedEmails", normalizeEmailList],
      ["ssoAllowedEmailDomains", normalizeDomainList],
    ]) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      const value = body[key];
      const entriesAreStrings =
        (Array.isArray(value) || typeof value === "string") &&
        (!Array.isArray(value) || value.every((entry) => typeof entry === "string"));
      if (!entriesAreStrings) {
        return NextResponse.json({ error: `${key} must be an array of strings` }, { status: 400 });
      }
      body[key] = normalize(value);
    }

    // An explicit newPassword must be a non-empty string: `if (body.newPassword)`
    // below is falsy for "", which used to answer 200 while changing nothing.
    // (No strength policy imposed here — out of scope.)
    if (Object.prototype.hasOwnProperty.call(body, "newPassword")) {
      if (typeof body.newPassword !== "string" || body.newPassword.length === 0) {
        return NextResponse.json({ error: "New password must be a non-empty string" }, { status: 400 });
      }
    }

    // If updating password, hash it
    if (body.newPassword) {
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await bcrypt.compare(body.currentPassword, currentHash);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        // Allow empty currentPassword or default "123456"
        if (body.currentPassword && body.currentPassword !== "123456") {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
      delete body.newPassword;
      delete body.currentPassword;
    }

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (!body.oidcClientSecret || !String(body.oidcClientSecret).trim()) {
        delete body.oidcClientSecret;
      }
    }

    const settings = await updateSettings(body);

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    const { password, oidcClientSecret, ...safeSettings } = settings;
    safeSettings.oidcConfigured = !!(safeSettings.oidcIssuerUrl && safeSettings.oidcClientId && oidcClientSecret);
    return NextResponse.json(safeSettings, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    console.log("Error updating settings:", error);
    // Generic client message; the real failure detail stays in the server log.
    return NextResponse.json({ error: "Failed to update settings" }, { status: 500 });
  }
}
