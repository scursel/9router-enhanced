/**
 * The client API key as presented on a request — the ONE extraction rule shared
 * by the dashboard guard, the per-key access/limit check and the usage rows.
 *
 * Before this module the same request could carry three different identities:
 * the guard and the key-access check read Bearer / x-api-key / x-goog-api-key /
 * ?key=, while the handlers' own extractApiKey() read only the first two. A key
 * sent as x-goog-api-key therefore authorized a remote call (guard), was checked
 * against its limit (keyAccess) and then had its usage filed under "no key", so
 * the limit never filled. Usage attribution and the check have to agree.
 *
 * Deliberately NOT an authentication helper: routes that require a key keep
 * their own narrower rule. This only says "which key is this request about".
 */

/** Trim and drop empties, so one key is never two identities (`" sk-x"`). */
export function normalizeClientKey(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/**
 * Read the presented client key, in the same precedence the dashboard guard has
 * always used: Authorization Bearer → x-api-key → x-goog-api-key → ?key=.
 * @param {{headers?: Headers, url?: string}} request
 * @returns {string|null}
 */
export function extractClientKey(request) {
  const headers = request?.headers;
  if (headers?.get) {
    const auth = headers.get("Authorization");
    if (typeof auth === "string" && auth.startsWith("Bearer ")) {
      const bearer = normalizeClientKey(auth.slice(7));
      if (bearer) return bearer;
    }
    const xApiKey = normalizeClientKey(headers.get("x-api-key"));
    if (xApiKey) return xApiKey;
    const googKey = normalizeClientKey(headers.get("x-goog-api-key"));
    if (googKey) return googKey;
  }
  try {
    const fromQuery = normalizeClientKey(new URL(request.url).searchParams.get("key"));
    if (fromQuery) return fromQuery;
  } catch {
    // Not a parseable URL (or none): no query key.
  }
  return null;
}
