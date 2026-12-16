// Dashboard-admin gate for mutation routes (model import writes, health
// sweeps, custom/disabled model writes).
//
// The dashboardGuard alone is NOT enough here: it lets ordinary API keys
// and the loopback CLI token through /api/* (see canAccessPublicLlmApi /
// hasValidCliToken in src/dashboardGuard.js), which is right for the LLM
// gateway but wrong for routes that write the catalog. Admin means:
//
//   1. a verified `auth_token` dashboard session cookie, OR
//   2. login disabled (`requireLogin === false`) AND a trusted loopback
//      peer (custom-server-stamped headers + loopback Host/Origin via
//      isLocalRequest, in EVERY environment — the development Host
//      fallback inside isLocalRequest never grants admin on its own
//      because hasTrustedPeerHeaders is also required) AND no client
//      API key presented (any form) AND no Authorization header AND
//      no x-9r-cli-token header.
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession.js";
import { getSettings } from "@/lib/db/index.js";
import { hasTrustedPeerHeaders, isLocalRequest } from "@/dashboardGuard.js";
import { extractClientKey } from "@/shared/utils/clientKey.js";

function authTokenCookie(request) {
  try {
    const value = request?.cookies?.get?.("auth_token")?.value;
    if (value) return value;
  } catch { /* fall through to the raw Cookie header */ }
  const header = request?.headers?.get?.("cookie") || "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === "auth_token") {
      return part.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

export async function requireDashboardAdmin(request) {
  const token = authTokenCookie(request);
  if (token && (await verifyDashboardAuthToken(token))) return true;

  let settings = null;
  try {
    settings = await getSettings();
  } catch {
    return false;
  }
  if (settings?.requireLogin !== false) return false;
  if (!hasTrustedPeerHeaders(request)) return false;
  if (!isLocalRequest(request)) return false;
  if (extractClientKey(request)) return false;
  if (request?.headers?.get?.("Authorization")) return false;
  if (request?.headers?.get?.("x-9r-cli-token")) return false;
  return true;
}
