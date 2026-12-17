// Audit replay suite (rounds 1-3): every reproduction from the three
// Codex audits is replayed through the REAL path — parseUpstreamError
// capture inside a probe context → classifyProbeFailure →
// combineAccountResults (two accounts) → runModelHealthSweep with an
// intercepted apply — and apply must NEVER receive remove/disable for
// them. Positives (allowlisted signatures) must still remove/disable,
// and a non-allowlisted provider with a perfect "model not found" must
// land in review, not apply. All bodies are realistic shapes with fake
// values; no real provider calls.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let runModelHealthSweep;
let realApplySweepActions;
let runInProbeContext;
let parseUpstreamError;
let classifyProbeFailure;
let combineAccountResults;
let CommandCodeExecutor;
let createCursorErrorResponse;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-replay-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ runModelHealthSweep } = await import("@/lib/modelHealth/sweep.js"));
  ({ applySweepActions: realApplySweepActions } = await import("@/lib/modelHealth/apply.js"));
  ({ runInProbeContext } = await import("../../open-sse/utils/probeContext.js"));
  ({ parseUpstreamError } = await import("../../open-sse/utils/error.js"));
  ({ classifyProbeFailure } = await import("@/lib/modelHealth/classify.js"));
  ({ combineAccountResults } = await import("@/lib/modelHealth/verdict.js"));
  ({ CommandCodeExecutor } = await import("../../open-sse/executors/commandcode.js"));
  ({ createErrorResponse: createCursorErrorResponse } = await import("../../open-sse/executors/cursor.js"));
  await db.initDb();
}, 180_000);

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const ALPHA = "alpha";
const WARM = "warm-ok";

async function probeViaRealCapture({ providerId, httpStatus, body, executor = null }) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const { upstreamError } = await runInProbeContext(async () => {
    await parseUpstreamError(
      new Response(text, { status: httpStatus, headers: { "content-type": "application/json" } }),
      executor,
    );
  });
  const classified = classifyProbeFailure({
    providerId,
    modelId: ALPHA,
    status: upstreamError?.rawStatus ?? upstreamError?.status ?? null,
    parsedStatus: upstreamError?.parsedStatus ?? null,
    statuses: upstreamError?.statuses ?? [],
    code: upstreamError?.code ?? null,
    type: upstreamError?.type ?? null,
    statusField: upstreamError?.statusField ?? null,
    reasons: upstreamError?.reasons ?? [],
    message: upstreamError?.message ?? "",
    rawBody: upstreamError?.rawBody ?? null,
    local: upstreamError ? upstreamError.local === true : true,
  });
  const perAccount = (connectionId) => ({
    connectionId, ok: false, category: classified.category,
    reasonCode: classified.reasonCode, status: upstreamError?.rawStatus ?? httpStatus,
  });
  const combined = combineAccountResults({ results: [perAccount("a1"), perAccount("a2")], vetoes: [] });
  return { classified, combined };
}

function makeSweepDeps(fixture, combined) {
  const state = {
    nowMs: new Date(2026, 11, 16, 10, 0, 0).getTime(),
    applyCalls: [],
  };
  const deps = {
    now: () => state.nowMs,
    sleep: async (ms) => { state.nowMs += ms; },
    hasUsableAccount: async () => true,
    listModelsToTest: async () => ({
      storageAlias: fixture.providerId,
      models: [
        { id: WARM, type: "llm", kind: "llm", source: "builtin" },
        { id: ALPHA, type: "llm", kind: "llm", source: "builtin" },
      ],
    }),
    probeModelAllAccounts: async ({ modelId }) => {
      if (modelId === WARM) {
        return { verdict: "ok", reasonCode: null, status: 200, accounts: [{ connectionId: "a1", ok: true, status: 200 }] };
      }
      return combined;
    },
    applySweepActions: async (args) => {
      state.applyCalls.push(args);
      return realApplySweepActions(args);
    },
  };
  return { state, deps };
}

beforeEach(async () => {
  await db.clearRemovedModels("openai", null);
  for (const alias of ["openai", "codex", "commandcode", "anthropic", "github", "cursor", "gemini", "openrouter", "kiro", "opencode"]) {
    await db.setReviewEntries(alias, []);
    await db.setSuspects(alias, {});
    await db.enableModels(alias, null);
    await db.clearRemovedModels(alias, null);
  }
});

// body may be an object, a raw string, or { cursorError: <jsonError> }
// (built by the real cursor createErrorResponse inside a probe context).
async function resolveBody(fixture) {
  if (fixture.body && typeof fixture.body === "object" && "cursorError" in fixture.body) {
    const { value } = await runInProbeContext(async () => createCursorErrorResponse(fixture.body.cursorError).text());
    return value;
  }
  return fixture.body;
}

const NEGATIVES = [
  // Audit 1 originals
  { label: "A1 insufficient_quota code + not-found message", providerId: "openai", httpStatus: 400, body: { error: { code: "insufficient_quota", message: "Model alpha not found" } }, verdict: "none" },
  { label: "A1 no capacity + deployment not found", providerId: "openai", httpStatus: 404, body: { error: { message: "No capacity for alpha, deployment not found" } }, verdict: "none" },
  { label: "A1 408 + not found", providerId: "openai", httpStatus: 408, body: { error: { message: "Model alpha not found" } }, verdict: "none" },
  { label: "A1 403 model_not_found + Forbidden", providerId: "openai", httpStatus: 403, body: { error: { code: "model_not_found", message: "Forbidden" } }, verdict: "none" },
  { label: "A1 ambiguous missing-or-no-access 404", providerId: "openai", httpStatus: 404, body: { error: { message: "Model alpha not found or you do not have access to it" } }, verdict: "none" },
  // Audit 2
  { label: "A2 code model_not_found + type insufficient_quota (400)", providerId: "openai", httpStatus: 400, body: { error: { code: "model_not_found", type: "insufficient_quota", message: "Model alpha not found" } }, verdict: "none" },
  { label: "A2 403 model_not_found + access message", providerId: "openai", httpStatus: 403, body: { error: { code: "model_not_found", message: "You do not have access to model alpha" } }, verdict: "none" },
  { label: "A2 invalid_token + retirement message", providerId: "openai", httpStatus: 400, body: { error: { code: "invalid_token", message: "The model alpha does not exist" } }, verdict: "none" },
  { label: "A2 rateLimitExceeded reason + retirement message", providerId: "gemini", httpStatus: 429, body: { error: { message: "The model alpha does not exist", details: [{ reason: "rateLimitExceeded" }] } }, verdict: "none" },
  { label: "A2 UNAVAILABLE status + missing wording", providerId: "gemini", httpStatus: 404, body: { error: { message: "The model alpha does not exist", status: "UNAVAILABLE" } }, verdict: "none" },
  { label: "A2 capacity exhausted + missing wording", providerId: "openai", httpStatus: 404, body: { error: { message: "Capacity exhausted. The model alpha does not exist." } }, verdict: "none" },
  { label: "A2 credit balance too low + missing wording", providerId: "openai", httpStatus: 400, body: { error: { message: "Credit balance too low. The model alpha does not exist." } }, verdict: "none" },
  { label: "A2 does-not-exist-or-no-access 404", providerId: "openai", httpStatus: 404, body: { error: { message: "The model alpha does not exist or you do not have access to it." } }, verdict: "none" },
  // Audit 3
  { label: "A3 opencode FreeUsageLimitError monthly limit + upgrade (403)", providerId: "opencode", httpStatus: 403, body: { error: { code: "FreeUsageLimitError", message: "Monthly usage limit reached for alpha, upgrade to continue" } }, verdict: "none" },
  { label: "A3 github exhausted premium requests", providerId: "github", httpStatus: 403, body: { error: { message: "You have exhausted your premium requests for alpha" } }, verdict: "none" },
  { label: "A3 bare upgrade SDK message naming model", providerId: "github", httpStatus: 400, body: { error: { message: "Upgrade your SDK to use model alpha!" } }, verdict: "none" },
  { label: "A3 commandcode HTTP400 numeric code 429 + type model_not_found", providerId: "commandcode", httpStatus: 400, body: { error: { code: 429, type: "model_not_found", message: "Model alpha not found" } }, verdict: "none", useCommandCodeExecutor: true },
  { label: "A3 google UNAUTHENTICATED + QuotaFailure details", providerId: "gemini", httpStatus: 403, body: { error: { code: 403, message: "The model alpha does not exist", status: "UNAUTHENTICATED", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure" }] } }, verdict: "none" },
  { label: "A3 openrouter metadata.raw insufficient_quota", providerId: "openrouter", httpStatus: 404, body: { error: { code: "model_not_found", message: "No endpoints found for alpha", metadata: { raw: { error: { code: "insufficient_quota" } } } } }, verdict: "none" },
  { label: "A3 codex usage_limit_reached + model_not_found", providerId: "codex", httpStatus: 429, body: { error: { code: "model_not_found", type: "usage_limit_reached", message: "You have hit your usage limit" } }, verdict: "none" },
  { label: "A3 kiro USER_REQUEST_RATE_EXCEEDED + missing wording", providerId: "kiro", httpStatus: 400, body: { error: { message: "The model alpha does not exist", details: [{ reason: "USER_REQUEST_RATE_EXCEEDED" }] } }, verdict: "none" },
  { label: "A3 api-key-not-found display wording naming model", providerId: "openai", httpStatus: 404, body: { error: { message: "API key not found for model alpha" } }, verdict: "none" },
  { label: "A3 does-not-exist-or-dont-have-access wording", providerId: "openai", httpStatus: 404, body: { error: { message: "alpha does not exist or you don't have access" } }, verdict: "none" },
  { label: "A3 missing wording + try again later", providerId: "openai", httpStatus: 404, body: { error: { message: "The model alpha does not exist. Please try again later." } }, verdict: "none" },
  { label: "A3 missing wording + NO_CAPACITY", providerId: "openai", httpStatus: 404, body: { error: { message: "The model alpha does not exist", status: "NO_CAPACITY" } }, verdict: "none" },
  { label: "A3 missing wording + add credits", providerId: "openai", httpStatus: 400, body: { error: { message: "Please add credits. The model alpha does not exist." } }, verdict: "none" },
  { label: "A3 github rerouted shape: insufficient_quota at 404", providerId: "github", httpStatus: 404, body: { error: { code: "insufficient_quota", message: "The requested model is not supported" } }, verdict: "none" },
  { label: "A3 cursor permission_denied mapped to MODEL_NOT_FOUND (probe-preserved original)", providerId: "cursor", httpStatus: 400, body: { cursorError: { error: { code: "permission_denied", message: "denied", details: [{ debug: { error: "MODEL_NOT_FOUND", details: { title: "Model alpha missing" } } }] } } }, verdict: "none" },
  // Text-only retirement on allowlisted + non-allowlisted providers → review, never apply
  { label: "text-only retirement naming model (openai, no code)", providerId: "openai", httpStatus: 404, body: { error: { message: "The model `alpha` does not exist" } }, verdict: "review" },
  // Rodada 5 audit: a 403 is never a suggestion, even plan-shaped.
  { label: "text plan denial naming model (403) → never flagged", providerId: "openai", httpStatus: 403, body: { error: { message: "Model alpha is not available on your current plan" } }, verdict: "none" },
  { label: "structured plan code under 403 → never flagged", providerId: "openai", httpStatus: 403, body: { error: { message: "x", code: "model_not_in_plan" } }, verdict: "none" },
  { label: "404 Account not found → never flagged", providerId: "openai", httpStatus: 404, body: { error: { message: "Account not found" } }, verdict: "none" },
  { label: "404 Invalid credentials → never flagged", providerId: "openai", httpStatus: 404, body: { error: { message: "Invalid credentials" } }, verdict: "none" },
  { label: "400 model_not_found with serialized nested quoted status 429 → never flagged", providerId: "openai", httpStatus: 400, body: { error: { code: "model_not_found", message: "Model alpha not found", metadata: { raw: JSON.stringify({ status: "429" }) } } }, verdict: "none" },
];

// Review-only (audit round 5): even the cleanest retirement signal is a
// suggestion; nothing is removed or disabled without the user.
const POSITIVES = [
  { label: "openai 404 + code model_not_found → review only (never automatic)", providerId: "openai", httpStatus: 404, body: { error: { message: "The model `alpha` does not exist", type: "invalid_request_error", code: "model_not_found" } }, verdict: "review" },
  { label: "codex 404 + code model_not_found → review only (never automatic)", providerId: "codex", httpStatus: 404, body: { error: { message: "The model alpha does not exist", type: "invalid_request_error", code: "model_not_found" } }, verdict: "review" },
  { label: "commandcode structured model_deprecated → review only (never automatic)", providerId: "commandcode", httpStatus: 400, body: { error: { code: "model_deprecated", message: "Model alpha is deprecated" } }, verdict: "review", useCommandCodeExecutor: true },
  { label: "anthropic 404 not_found_error → review only (never automatic)", providerId: "anthropic", httpStatus: 404, body: { type: "error", error: { type: "not_found_error", message: "model: alpha" } }, verdict: "review" },
  { label: "openai structured plan code (400) → review possibly_not_in_plan, NEVER disable", providerId: "openai", httpStatus: 400, body: { error: { message: "Model alpha is not available on your current plan", type: "invalid_request_error", code: "model_not_available_on_plan" } }, verdict: "review" },
  { label: "github perfect model_not_found → review only (never automatic)", providerId: "github", httpStatus: 404, body: { error: { message: "The model alpha does not exist", code: "model_not_found" } }, verdict: "review" },
];

async function runFixture(fixture) {
  const body = await resolveBody(fixture);
  const executor = fixture.useCommandCodeExecutor ? new CommandCodeExecutor() : null;
  const { classified, combined } = await probeViaRealCapture({
    providerId: fixture.providerId, httpStatus: fixture.httpStatus, body, executor,
  });
  const { state, deps } = makeSweepDeps(fixture, combined);
  const result = await runModelHealthSweep({ providerId: fixture.providerId, mode: "manual", deps });
  return { classified, combined, result, state };
}

describe("audit replay: negatives never reach apply with remove/disable", () => {
  it.each(NEGATIVES)("$label → verdict $verdict, apply untouched for alpha", async (fixture) => {
    const { combined, result, state } = await runFixture(fixture);
    expect(combined.verdict).toBe(fixture.verdict);
    for (const call of state.applyCalls) {
      for (const action of call.actions || []) {
        expect(action.id).not.toBe(ALPHA);
      }
    }
    expect(result.removed.map((r) => r.id)).not.toContain(ALPHA);
    expect(result.disabled.map((d) => d.id)).not.toContain(ALPHA);
    expect(await db.getDisabledByProvider(fixture.providerId)).not.toContain(ALPHA);
    expect(await db.getRemovedModels(fixture.providerId)).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: ALPHA })]),
    );
    if (fixture.verdict === "review") {
      expect(result.review).toMatchObject([{ id: ALPHA, reasonCode: expect.stringMatching(/^possibly_/) }]);
      expect(await db.getReviewEntries(fixture.providerId)).toMatchObject([{ id: ALPHA }]);
    }
  }, 60_000);
});

describe("audit replay: clean retirement/plan signals become review entries, never actions", () => {
  it.each(POSITIVES)("$label", async (fixture) => {
    const { combined, result, state } = await runFixture(fixture);
    expect(combined.verdict).toBe(fixture.verdict);
    const appliedIds = state.applyCalls.flatMap((c) => (c.actions || []).map((a) => `${a.id}:${a.action}`));
    if (fixture.verdict === "remove") {
      expect(appliedIds).toContain(`${ALPHA}:remove`);
      expect(result.removed.map((r) => r.id)).toContain(ALPHA);
      expect(await db.getDisabledByProvider(fixture.providerId)).toContain(ALPHA);
    } else if (fixture.verdict === "disable") {
      expect(appliedIds).toContain(`${ALPHA}:disable`);
      expect(result.disabled.map((d) => d.id)).toContain(ALPHA);
      expect(await db.getDisabledByProvider(fixture.providerId)).toContain(ALPHA);
    } else {
      // review: recorded, never applied
      expect(appliedIds).not.toContain(`${ALPHA}:remove`);
      expect(appliedIds).not.toContain(`${ALPHA}:disable`);
      expect(result.review).toMatchObject([{ id: ALPHA }]);
      expect(await db.getReviewEntries(fixture.providerId)).toMatchObject([{ id: ALPHA }]);
      expect(await db.getDisabledByProvider(fixture.providerId)).not.toContain(ALPHA);
    }
  }, 60_000);
});
