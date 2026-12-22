/**
 * Usage Fetcher - Get usage data from provider APIs
 */

import { getGitHubUsage } from "./usage/github.js";
import { getGeminiUsage, getAntigravityUsage } from "./usage/google.js";
import { getClaudeUsage, consumeClaudeResetGrant } from "./usage/claude.js";
import { getCodexUsage, consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits } from "./usage/codex.js";

// Re-exported for codexQuotaRecovery, which probes the live usage endpoint
// before trusting a persisted model lock.
export { getCodexUsage };

export { consumeCodexRateLimitResetCredit, getCodexRateLimitResetCredits, consumeClaudeResetGrant };
import { getKiroUsage } from "./usage/kiro.js";
import { getMiniMaxUsage } from "./usage/minimax.js";
import { getMiniMaxCodeUsage } from "./minimaxCodeUsage.js";
import { getCodeBuddyCnUsage, getCodeBuddyIntlUsage } from "./usage/codebuddy-cn.js";
import { getGrokCliUsage } from "./usage/grok-cli.js";
import { getKimiUsage } from "./usage/kimi.js";
import { getDeepseekUsage } from "./usage/deepseek.js";
import { getOpenRouterUsage } from "./usage/openrouter.js";
import { getOpenCodeGoUsage } from "./usage/opencode-go.js";
import { getOpenCodeZenUsage } from "./usage/opencode-zen.js";
import { getGroqUsage } from "./usage/groq.js";
import { getZedUsage } from "./usage/zed.js";
import { getXiaomiMimoUsage as getMimoDesktopUsage } from "./usage/xiaomi-mimo.js";
import { getXiaomiMimoUsage as getMimoBalanceUsage } from "./usage/xiaomiMimo.js";
import { getCursorUsage } from "./usage/cursor.js";
import { getClinepassUsage } from "./usage/clinepass.js";
import { resolveQoderCredentials } from "./qoderModels.js";
import { getGlmUsage } from "./usage/glm.js";
import { getCommandCodeUsage } from "./usage/commandcode.js";
import { getSyntheticUsage } from "./usage/synthetic.js";
import { getGoogleAiPlanUsage } from "./usage/google-ai-plan.js";
import { getDeepRelayUsage } from "./usage/deeprelay.js";
import { getOpenDesignUsage } from "./usage/opendesign.js";
import { getMistralUsage } from "./usage/mistral.js";
import {
  getIflowUsage,
  getOllamaUsage,
  getVercelAiGatewayUsage,
  getQoderUsage,
} from "./usage/misc.js";
import { getAlibabaTokenPlanUsage } from "./usage/alibabaTokenPlan.js";
import { getLocalBalanceUsage, hasLocalBalanceConfigured } from "./usage/localBalance.js";
import { normalizeXaiUsage } from "./usage/xaiNormalize.js";

const MIMO_NEUTRAL_MESSAGE = "MiMo usage unavailable: no quota data from the console cookie or the MiMo Desktop session.";

// Two independent sources are merged: the console balance (needs a quota cookie)
// and the Desktop weekly quota. The Desktop collector is ALWAYS attempted, like
// upstream: without a stored mimoPassToken it falls back to the local MiMo Desktop
// session by itself (an earlier fork gate skipped it and showed "unavailable").
// Known caveat, inherited from upstream: that local fallback is the OS user's
// single Desktop account, so with several MiMo connections and no stored token each
// card shows that account's quota; importing a per-connection pass token avoids it.
async function getXiaomiMimoCombinedUsage(c) {
  const hasBalanceSource = Boolean(c.providerSpecificData?.quotaCookie || process.env.MIMO_QUOTA_COOKIE);
  const hasPassToken = Boolean(c.providerSpecificData?.mimoPassToken);
  const run = (fn, label) => Promise.resolve().then(fn).catch((error) => ({ message: `${label} unavailable: ${error.message}` }));
  const [balance, desktop] = await Promise.all([
    hasBalanceSource ? run(() => getMimoBalanceUsage(c.providerSpecificData, c.proxyOptions), "MiMo balance") : null,
    run(() => getMimoDesktopUsage(null, c.providerSpecificData, c.proxyOptions), "MiMo Desktop"),
  ]);
  // Desktop without a pass token is opportunistic: its "not connected" notice is noise.
  const desktopCounts = desktop && (hasPassToken || desktop.quotas);
  const available = [balance, desktopCounts ? desktop : null].filter((result) => result && typeof result === "object");
  const quotas = Object.assign({}, ...available.map((result) => result.quotas || {}));

  if (!Object.keys(quotas).length) {
    // One message only. Prefer a failure from a source the user explicitly configured;
    // the Desktop "not connected" notice (no pass token) is not worth showing.
    const message = available.map((result) => result.message).find(Boolean);
    return { message: message || MIMO_NEUTRAL_MESSAGE, quotas: {} };
  }

  const messages = available.map((result) => result.message).filter(Boolean);
  const plans = available.map((result) => result.plan).filter(Boolean);
  return {
    ...(plans.length ? { plan: plans.join(" + ") } : {}),
    quotas,
    ...(messages.length ? { message: messages.join("; ") } : {}),
  };
}

/**
 * Get usage data for a provider connection
 * @param {Object} connection - Provider connection with accessToken
 * @returns {Object} Usage data with quotas
 */
// provider → usage handler (ctx carries every arg each handler needs)
const USAGE_HANDLERS = {
  github: (c) => getGitHubUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  "gemini-cli": (c) => getGeminiUsage(c.accessToken, c.providerDataWithProjectId, c.proxyOptions),
  "google-ai-plan": (c) => getGoogleAiPlanUsage(c.accessToken, c.proxyOptions),
  antigravity: (c) => getAntigravityUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  claude: (c) => getClaudeUsage(c.accessToken, c.proxyOptions, { force: c.force }),
  codex: (c) => getCodexUsage(c.accessToken, c.proxyOptions),
  kiro: (c) => getKiroUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  qoder: (c) => getQoderUsageFor(c),
  "qoder-cn": (c) => getQoderUsageFor(c),
  iflow: (c) => getIflowUsage(c.accessToken),
  ollama: (c) => getOllamaUsage(c.apiKey, c.providerSpecificData, c.proxyOptions),
  // OAuth connections store the coding-plan key on accessToken (no apiKey)
  glm: (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  "glm-cn": (c) => getGlmUsage(c.apiKey || c.accessToken, c.provider, c.proxyOptions),
  minimax: (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  "minimax-cn": (c) => getMiniMaxUsage(c.apiKey, c.provider, c.proxyOptions),
  // MiniMax Code (mcode) credits lane — signed account API + plan windows
  "minimax-code": (c) => getMiniMaxCodeUsage(c),
  "minimax-code-global": (c) => getMiniMaxCodeUsage(c),
  "vercel-ai-gateway": (c) => getVercelAiGatewayUsage(c.apiKey, c.proxyOptions),
  "codebuddy-cn": (c) => getCodeBuddyCnUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "codebuddy-intl": (c) => getCodeBuddyIntlUsage(c.accessToken, c.apiKey, c.providerSpecificData, c.proxyOptions),
  "grok-cli": async (c) => normalizeXaiUsage(await getGrokCliUsage(c.accessToken, c.providerSpecificData, c.proxyOptions)),
  kimi: (c) => getKimiUsage(c.accessToken, c.apiKey, c.proxyOptions, c.providerSpecificData),
  // OAuth (Console) connections carry the bearer on accessToken; API keys still win.
  "opencode-go": (c) => getOpenCodeGoUsage(c.apiKey || c.accessToken, c.proxyOptions),
  "opencode-zen": (c) => getOpenCodeZenUsage(c.apiKey || c.accessToken, c.proxyOptions),
  deepseek: (c) => getDeepseekUsage(c.apiKey, c.proxyOptions),
  groq: (c) => getGroqUsage(c.apiKey, c.proxyOptions),
  openrouter: (c) => getOpenRouterUsage(c.apiKey || c.accessToken, c.proxyOptions),
  zed: (c) => getZedUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  commandcode: (c) => getCommandCodeUsage(c.apiKey, c.proxyOptions),
  "xiaomi-mimo": (c) => getXiaomiMimoCombinedUsage(c),
  "alitp-intl": (c) => getAlibabaTokenPlanUsage(c),
  qwencloud: (c) => getAlibabaTokenPlanUsage(c),
  synthetic: (c) => getSyntheticUsage(c.apiKey, c.proxyOptions),
  deeprelay: (c) => getDeepRelayUsage(c.apiKey, c.proxyOptions),
  // OpenDesign Go reads quota with the control-plane key from
  // `providerSpecificData`, never the runtime apiKey (sk-amr cannot see quota).
  "opendesign-go": (c) => getOpenDesignUsage(c),
  cursor: (c) => getCursorUsage(c.accessToken, c.providerSpecificData, c.proxyOptions),
  // OAuth WorkOS JWT (workos: prefix) or plain ClinePass API key — same usage-limits URL.
  clinepass: (c) => getClinepassUsage(c.accessToken, c.apiKey, c.proxyOptions),
  "mistral-vibe": (c) => getMistralUsage(c.apiKey, c.proxyOptions, true),
  mistral: (c) => getMistralUsage(c.apiKey || c.accessToken, c.proxyOptions),
  // These upstreams publish no quota endpoint for third-party clients.
  chatgpt: () => ({
    message: "OpenAI exposes no quota API for Sign in with ChatGPT. Check plan usage at https://chatgpt.com/settings/usage.",
  }),
};

// Qoder intl/CN share one usage path: PATs must be exchanged to a job token
// before the quota endpoint accepts them, and the quota URL comes from the
// provider's own registry usage block (region-correct via c.provider).
async function getQoderUsageFor(c) {
  const resolved = await resolveQoderCredentials(c, c.proxyOptions).catch(() => null);
  return getQoderUsage(resolved?.accessToken || c.accessToken, c.proxyOptions, c.provider || "qoder");
}

export const USAGE_IMPLEMENTED_PROVIDERS = Object.keys(USAGE_HANDLERS);

export async function getUsageForProvider(connection, proxyOptions = null, options = {}) {
  // connectionId originates from database record (connection.id or connection.connectionId)
  const connectionId = String(connection.connectionId || connection.id || "").trim();
  const { provider, accessToken, apiKey, providerSpecificData, projectId } = connection;
  const providerDataWithProjectId = {
    ...(providerSpecificData || {}),
    ...(projectId ? { projectId } : {}),
  };

  const ctx = {
    id: connectionId,
    connectionId,
    provider,
    authType: connection.authType,
    accessToken,
    apiKey,
    providerSpecificData,
    providerDataWithProjectId,
    proxyOptions,
    force: options.force === true,
    liveFxRate: options.liveFxRate ?? null,
  };
  const hasLocal = hasLocalBalanceConfigured(providerSpecificData);
  const handler = USAGE_HANDLERS[provider];

  if (!handler) {
    if (hasLocal) return await getLocalBalanceUsage(ctx);
    return { message: `Usage API not implemented for ${provider}` };
  }

  const nativeResult = await handler(ctx);
  if (!hasLocal) return nativeResult;

  const localResult = await getLocalBalanceUsage(ctx);
  const localQuotas = localResult?.quotas || {};
  if (Object.keys(localQuotas).length === 0) return nativeResult;

  const nativeQuotas = nativeResult?.quotas || {};
  const hasNativeQuotas = Object.keys(nativeQuotas).length > 0;
  const mergedQuotas = { ...nativeQuotas, ...localQuotas };

  if (!hasNativeQuotas) {
    const combinedNotice = [nativeResult?.message, localResult?.notice].filter(Boolean).join(" · ");
    return {
      plan: localResult?.plan,
      status: localResult?.status || "ok",
      source: localResult?.source || "router-local",
      fetchedAt: localResult?.fetchedAt,
      ...(combinedNotice ? { notice: combinedNotice } : {}),
      quotas: mergedQuotas,
    };
  }

  const combinedNotice = [nativeResult?.notice, localResult?.notice].filter(Boolean).join(" · ");
  return {
    ...nativeResult,
    ...(combinedNotice ? { notice: combinedNotice } : {}),
    quotas: mergedQuotas,
  };
}
