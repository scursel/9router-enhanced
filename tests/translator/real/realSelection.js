// Shared selection + skip helpers for the REAL translator tests
// (smoke-providers / thinking / all-formats). Pure and offline: no DB, no
// network — the offline regression suite
// (tests/unit/real-matrix-selection-skip.test.js) exercises this module
// with synthetic model lists.
//
// Why this exists (concrete bug, OpenRouter): the static registry for
// openrouter contains NO chat models — its `models` list starts with
// embedding entries (`openai/text-embedding-3-large`, kind "embedding")
// and continues with tts/image/video/systemone (chat ids arrive via the
// passthrough models fetcher, not the static list). The old smoke picker
// tested only `m.type`, which is absent on those entries, so every entry
// defaulted to "llm" and the embedding model was sent a chat prompt.
// all-formats' fallback instead landed on the trailing `systemone`
// entry. Both are non-chat kinds: the canonical resolved kind is
// `kind || type || "llm"` (see providers/models/schema.js `modelKind`),
// and only kind === "llm" is a chat model.
import { modelKind } from "../../../open-sse/providers/models/schema.js";

// Defense in depth on top of the resolved kind: a chat call must never be
// sent to a model whose *id* names a non-chat modality, even when the
// entry carries no kind at all (mislabeled/user-added catalog rows). This
// guard matches zero `kind: "llm"` (or kind-less) entries in the current
// registry, so it only ever vetoes entries that are not chat models —
// verified offline against PROVIDER_MODELS. It deliberately does NOT
// include "vision" (the kiro "vision-model" router alias is a chat
// model) or "image" alone.
export const NON_CHAT_ID_RE =
  /embedding|\bembed\b|tts|whisper|rerank|text-to-speech|speech-to-text|dall-e|imagen|stable-diffusion/i;

export function isChatModelEntry(entry) {
  if (!entry?.id) return false;
  if (modelKind(entry) !== "llm") return false;
  return !NON_CHAT_ID_RE.test(String(entry.id));
}

// Trim an explicitly chosen model id. When `providerId` is known, a
// leading "<providerId>/" prefix is stripped (tests address models as
// `${providerId}/${model}`); vendor slashes inside the id itself
// (openrouter's "openai/gpt-...") are kept verbatim.
export function normalizeExplicitModel(value, providerId) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (providerId && raw.startsWith(`${providerId}/`)) {
    return raw.slice(providerId.length + 1).trim() || null;
  }
  return raw;
}

// Explicit model chosen by the operator, from the environment:
//   REAL_MODEL_<PROVIDER>=<id>  — per-provider, always applies to that
//                                 provider; "<provider>/<id>" is unqualified.
//   REAL_MODEL=<id>             — generic fallback. A value qualified with
//                                 a *different* "<provider>/<id>" prefix is
//                                 ignored for this provider (it was chosen
//                                 for another one); a bare id applies as-is.
// Without providerId only the generic form is considered.
export function explicitModelFromEnv(env = process.env, providerId) {
  if (!env) return null;
  if (providerId) {
    const perKey = `REAL_MODEL_${String(providerId).toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
    const per = normalizeExplicitModel(env[perKey], providerId);
    if (per) return per;
  }
  const genericRaw = String(env.REAL_MODEL ?? "").trim();
  if (!genericRaw) return null;
  const slash = genericRaw.indexOf("/");
  if (slash > 0 && providerId && genericRaw.slice(0, slash) !== providerId) {
    // Qualified for another provider (or a vendor-prefixed id meant to be
    // set per-provider) — never silently reuse it here.
    return null;
  }
  return normalizeExplicitModel(genericRaw, providerId);
}

// Pick the model a REAL chat test should call.
// - An explicit model (opts.explicitModel) is returned verbatim (after
//   provider-prefix stripping): an operator-chosen model is NEVER swapped
//   for another one, even if it looks non-chat or lacks reasoning — the
//   upstream result then stands as a real pass/fail.
// - Otherwise the first valid chat entry wins: resolved kind "llm" and
//   no non-chat id token. With opts.reasoning, additionally requires
//   opts.isReasoningCapable(modelId) when a predicate is supplied.
// Returns the model id, or null when the catalog holds no valid chat
// model (callers report that through skipWith — never a false pass).
export function pickChatModel(models, opts = {}) {
  const explicit = normalizeExplicitModel(opts.explicitModel, opts.providerId);
  if (explicit) return explicit;
  if (!Array.isArray(models)) return null;
  for (const entry of models) {
    if (!isChatModelEntry(entry)) continue;
    if (opts.reasoning && typeof opts.isReasoningCapable === "function") {
      if (!opts.isReasoningCapable(entry.id)) continue;
    }
    return entry.id;
  }
  return null;
}

// One-line catalog description for skip causes: counts + resolved kinds
// only (registry metadata, no ids beyond kinds, no payloads).
export function catalogSummary(models) {
  const list = Array.isArray(models) ? models : [];
  if (!list.length) return "empty local catalog";
  const kinds = [...new Set(list.map((m) => modelKind(m)))].slice(0, 6).join(",");
  return `${list.length} local models (kinds: ${kinds})`;
}

const SECRET_PATTERNS = [
  /https?:\/\/\S+/gi,
  /\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{8,}){1,2}\b/g,
  /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{4,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g,
  /\bglpat-[A-Za-z0-9_-]{4,}/g,
  /\bBearer\s+\S+/gi,
  /\b(api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|secret|authorization)\s*[:=]\s*\S+/gi,
];

// Reduce an internal skip cause to a single sanitized line: secret-shaped
// tokens, URLs (may carry query credentials) and key=value pairs are
// redacted, whitespace is collapsed, and the result is truncated. Callers
// build causes from status codes, keywords and registry metadata only —
// never from upstream bodies — and this is the second line of defense.
export function sanitizeSkipReason(input) {
  let s = String(input ?? "skipped");
  s = s.replace(SECRET_PATTERNS[0], "[url]");
  s = s.replace(SECRET_PATTERNS[1], "[redacted]");
  s = s.replace(SECRET_PATTERNS[2], "[redacted]");
  s = s.replace(SECRET_PATTERNS[3], "[redacted]");
  s = s.replace(SECRET_PATTERNS[4], "[redacted]");
  s = s.replace(SECRET_PATTERNS[5], "Bearer [redacted]");
  s = s.replace(SECRET_PATTERNS[6], "$1=[redacted]");
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, 200) || "skipped";
}

// Report an internal skip through the Vitest test context instead of
// passing silently: `ctx.skip(note)` marks the test skipped (with the
// sanitized cause shown by the reporter) and throws by design — callers
// must not catch it. Assertion failures are never routed here: only
// preconditions that were never verified (no valid chat model in the
// local registry, no usable credential, credential/quota status,
// capability rejection) may skip. When no Vitest context is available
// (should not happen in these suites) fail closed with a plain Error
// carrying the same sanitized cause, rather than passing.
export function skipWith(ctx, reason) {
  const note = sanitizeSkipReason(reason);
  if (ctx && typeof ctx.skip === "function") {
    ctx.skip(note);
  }
  throw new Error(`real-test skip without Vitest context: ${note}`);
}
