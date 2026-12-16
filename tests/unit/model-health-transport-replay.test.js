// Transport-level audit replay (round 4): REAL probeModelOnAccount →
// REAL handleChatCore → REAL executor rewrites (CommandCode NDJSON
// stream errors, OpenAI/Anthropic error bodies) with TWO accounts and
// BOTH manual passes, apply intercepted (recorded, then run for real).
// Only the network transport (proxyAwareFetch) is stubbed; upstream
// bodies are realistic provider shapes with fake values.
//
// Assertions: account-type failures (quota stream errors, 403 hiding
// in bodies/details, nested 429 / expired tokens) NEVER remove/disable
// — even with the model absent from every catalog. A clean not-found
// with the model absent from all catalogs IS removed; the same 404
// with the model still listed goes to review.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const fetchMock = vi.fn();
const h = vi.hoisted(() => ({ upstream: null }));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => fetchMock(...args),
}));

const originalDataDir = process.env.DATA_DIR;
let tempDir;
let db;
let runModelHealthSweep;
let probeModelOnAccount;
let combineAccountResults;
let catalogAbsence;

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-mh-transport-"));
  process.env.DATA_DIR = tempDir;
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  ({ runModelHealthSweep } = await import("@/lib/modelHealth/sweep.js"));
  ({ probeModelOnAccount } = await import("@/lib/modelHealth/probe.js"));
  ({ combineAccountResults } = await import("@/lib/modelHealth/verdict.js"));
  ({ catalogAbsence } = await import("@/lib/modelHealth/catalog.js"));
  await db.initDb();
}, 180_000);

afterAll(() => {
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
});

const ALPHA = "alpha";
const WARM = "warm-ok";
const futureIso = () => new Date(Date.now() + 3600_000).toISOString();

beforeEach(async () => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url, init) => {
    const bodyText = JSON.stringify(init?.body ?? "");
    return h.upstream(bodyText.includes(WARM));
  });
  for (const alias of ["commandcode", "openai", "anthropic"]) {
    await db.setReviewEntries(alias, []);
    await db.setSuspects(alias, {});
    await db.enableModels(alias, null);
    await db.clearRemovedModels(alias, null);
  }
});

function ndjsonResponse(events) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(`${JSON.stringify(e)}\n`));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const commandcodeWarm = () => ndjsonResponse([
  { type: "start" },
  { type: "text-delta", text: "hi" },
  { type: "finish" },
]);
const openaiWarm = () => jsonResponse(200, {
  id: "chatcmpl-test", choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 },
});
const anthropicWarm = () => jsonResponse(200, {
  id: "msg_test", type: "message", role: "assistant", model: WARM,
  content: [{ type: "text", text: "hi" }], stop_reason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 },
});

function makeDeps(providerId, { catalogAbsent }) {
  const state = { nowMs: new Date(2026, 11, 16, 10, 0, 0).getTime(), applyCalls: [] };
  const accountFor = (connectionId) => ({
    connection: { id: connectionId, provider: providerId },
    credentials: {
      accessToken: "AT-fake", apiKey: `fake-key-${connectionId}`,
      connectionId, expiresAt: futureIso(), providerSpecificData: {},
    },
  });
  const deps = {
    now: () => state.nowMs,
    sleep: async (ms) => { state.nowMs += ms; },
    hasUsableAccount: async () => true,
    listModelsToTest: async () => ({
      storageAlias: providerId,
      models: [
        { id: WARM, type: "llm", kind: "llm", source: "builtin" },
        { id: ALPHA, type: "llm", kind: "llm", source: "builtin" },
      ],
    }),
    fetchProviderCatalogs: async () => {
      const ids = catalogAbsent ? new Set([WARM]) : new Set([WARM, ALPHA]);
      return [
        { connectionId: "a1", ok: true, ids },
        { connectionId: "a2", ok: true, ids },
      ];
    },
    probeModelAllAccounts: async ({ modelId, kind, signal, catalogs }) => {
      const modelInfo = { provider: providerId, model: modelId };
      const results = [];
      for (const connectionId of ["a1", "a2"]) {
        results.push(await probeModelOnAccount({
          providerId, modelId, kind, account: accountFor(connectionId), signal, modelInfo,
        }));
      }
      const absent = catalogAbsence(catalogs || [], ["a1", "a2"], [modelId]);
      return { ...combineAccountResults({ results, vetoes: [], catalogAbsent: absent }), catalogAbsent: absent };
    },
    applySweepActions: async (args) => {
      state.applyCalls.push(args);
      const { applySweepActions } = await import("@/lib/modelHealth/apply.js");
      return applySweepActions(args);
    },
  };
  return { state, deps };
}

async function runCase(providerId, alphaResponder, warmResponder, catalogAbsent) {
  h.upstream = (isWarm) => (isWarm ? warmResponder() : alphaResponder());
  const { state, deps } = makeDeps(providerId, { catalogAbsent });
  const result = await runModelHealthSweep({ providerId, mode: "manual", deps });
  const appliedIds = state.applyCalls.flatMap((c) => (c.actions || []).map((a) => `${a.id}:${a.action}`));
  return { result, state, appliedIds };
}

const expectNoAlphaAction = async (providerId, result, appliedIds) => {
  expect(appliedIds).not.toContain(`${ALPHA}:remove`);
  expect(appliedIds).not.toContain(`${ALPHA}:disable`);
  expect(result.removed.map((r) => r.id)).not.toContain(ALPHA);
  expect(result.disabled.map((d) => d.id)).not.toContain(ALPHA);
  expect(await db.getDisabledByProvider(providerId)).not.toContain(ALPHA);
};

describe("transport replay: account failures never reach apply (even absent from catalogs)", () => {
  it("commandcode NDJSON stream error: insufficient_quota rewritten as model_not_found", async () => {
    const { result, appliedIds } = await runCase("commandcode",
      () => ndjsonResponse([{ type: "error", error: { statusCode: 400, code: "insufficient_quota", type: "model_not_found", message: "Model alpha not found" } }]),
      commandcodeWarm, true);
    await expectNoAlphaAction("commandcode", result, appliedIds);
  }, 60_000);

  it("openai 404 model_not_found with a nested 403 in details", async () => {
    const { result, appliedIds } = await runCase("openai",
      () => jsonResponse(404, { error: { code: "model_not_found", message: "The model alpha does not exist", details: [{ status: 403 }] } }),
      openaiWarm, true);
    await expectNoAlphaAction("openai", result, appliedIds);
  }, 60_000);

  it("openai 404 model_not_found with nested metadata.raw code 429", async () => {
    const { result, appliedIds } = await runCase("openai",
      () => jsonResponse(404, { error: { code: "model_not_found", message: "The model alpha does not exist", metadata: { raw: { error: { code: 429 } } } } }),
      openaiWarm, true);
    await expectNoAlphaAction("openai", result, appliedIds);
  }, 60_000);

  it("openai 403 subscription_required with an expired token in the body", async () => {
    const { result, appliedIds } = await runCase("openai",
      () => jsonResponse(403, { error: { code: "subscription_required", message: "Your token has expired" } }),
      openaiWarm, true);
    await expectNoAlphaAction("openai", result, appliedIds);
  }, 60_000);
});

describe("transport replay: clean 404 + catalog absence removes; still listed → review", () => {
  it("commandcode clean model_deprecated stream error + absent everywhere → removed", async () => {
    const { result, appliedIds } = await runCase("commandcode",
      () => ndjsonResponse([{ type: "error", error: { code: "model_deprecated", type: "model_not_found", message: "Model alpha is deprecated" } }]),
      commandcodeWarm, true);
    expect(appliedIds).toContain(`${ALPHA}:remove`);
    expect(result.removed.map((r) => r.id)).toContain(ALPHA);
    expect(await db.getDisabledByProvider("commandcode")).toContain(ALPHA);
  }, 60_000);

  it("anthropic 404 not_found_error + absent everywhere → removed", async () => {
    const { result, appliedIds } = await runCase("anthropic",
      () => jsonResponse(404, { type: "error", error: { type: "not_found_error", message: "model: alpha" } }),
      anthropicWarm, true);
    expect(appliedIds).toContain(`${ALPHA}:remove`);
    expect(result.removed.map((r) => r.id)).toContain(ALPHA);
  }, 60_000);

  it("anthropic 404 not_found_error but still in the catalog → review, NOT removed", async () => {
    const { result, appliedIds } = await runCase("anthropic",
      () => jsonResponse(404, { type: "error", error: { type: "not_found_error", message: "model: alpha" } }),
      anthropicWarm, false);
    await expectNoAlphaAction("anthropic", result, appliedIds);
    expect(result.review).toMatchObject([{ id: ALPHA, reasonCode: "possibly_discontinued" }]);
    expect(await db.getReviewEntries("anthropic")).toMatchObject([{ id: ALPHA }]);
  }, 60_000);

  it("openai clean 404 + code model_not_found but still listed → review, NOT removed", async () => {
    const { result, appliedIds } = await runCase("openai",
      () => jsonResponse(404, { error: { code: "model_not_found", message: "The model alpha does not exist", type: "invalid_request_error" } }),
      openaiWarm, false);
    await expectNoAlphaAction("openai", result, appliedIds);
    expect(result.review).toMatchObject([{ id: ALPHA, reasonCode: "possibly_discontinued" }]);
  }, 60_000);
});
