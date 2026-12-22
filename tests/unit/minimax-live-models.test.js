import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetCatalogPool } from "../helpers/providerCatalogs.js";

const db = vi.hoisted(() => ({ connection: null }));
vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...(await importOriginal()),
  ...(await import("../helpers/providerCatalogs.js")).catalogRepo(() => [db.connection]),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async () => [db.connection],
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/models", () => ({ getProviderConnectionById: async () => db.connection }));

import { resolveMiniMaxModels } from "../../open-sse/services/minimaxModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";
import { GET as getDashboardModels } from "@/app/api/providers/[id]/models/route.js";

const OPENAI = "https://api.minimax.io/v1/models";
const ANTHROPIC = "https://api.minimax.io/anthropic/v1/models";
const connection = (id) => ({ id, provider: "minimax", apiKey: `fixture-${id}`, isActive: true });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(resetCatalogPool);

describe("MiniMax live discovery", () => {
  it("merges both authenticated catalogs, deduplicates, and preserves non-chat models", async () => {
    const fetchImpl = vi.fn(async (url) => Response.json({
      data: url === OPENAI
        ? [{ id: "MiniMax-M3.1-Flash" }, { id: "MiniMax-OpenAI-Only" }, { id: null }]
        : [{ id: "MiniMax-M3.1-Flash", display_name: "M3.1 Flash" }, { id: "MiniMax-Messages-Only" }],
    }));
    const conn = connection("merge");
    const result = await resolveMiniMaxModels(conn, fetchImpl);
    // The third argument is the caller's proxy policy (null when the caller has
    // none) — the fork routes discovery through the connection's egress policy.
    expect(fetchImpl).toHaveBeenCalledWith(OPENAI, expect.objectContaining({
      headers: { Authorization: "Bearer fixture-merge" }, redirect: "error",
    }), null);
    expect(fetchImpl).toHaveBeenCalledWith(ANTHROPIC, expect.objectContaining({
      headers: { "x-api-key": "fixture-merge", "anthropic-version": "2023-06-01" },
    }), null);
    expect(result.models.filter(({ id }) => id === "MiniMax-M3.1-Flash")).toEqual([
      { id: "MiniMax-M3.1-Flash", name: "M3.1 Flash" },
    ]);
    expect(result.models.map(({ id }) => id)).toEqual(expect.arrayContaining([
      "MiniMax-OpenAI-Only", "MiniMax-Messages-Only", "speech-2.8-hd",
    ]));
    expect(JSON.stringify(result)).not.toContain(conn.apiKey);
    await resolveMiniMaxModels(conn, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("keeps the previous protocol list if only that endpoint fails on refresh", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    const conn = connection("stale");
    const first = (url) => Response.json({ data: [{ id: url === OPENAI ? "MiniMax-A" : "MiniMax-B" }] });
    await resolveMiniMaxModels(conn, first);
    now.mockReturnValue(701000);
    const result = await resolveMiniMaxModels(conn, (url) => url === OPENAI
      ? new Response(null, { status: 503 })
      : Response.json({ data: [{ id: "MiniMax-C" }] }));
    const ids = result.models.map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining(["MiniMax-A", "MiniMax-C"]));
    expect(ids).not.toContain("MiniMax-B");
    expect(result.reportedModels.map(({ id }) => id)).toEqual(["MiniMax-C"]);
  });

  it("publishes live IDs in both route lists and honors the explicit gateway model selection", async () => {
    db.connection = connection("routes");
    vi.stubGlobal("fetch", async () => Response.json({ data: [{ id: "MiniMax-Newly-Listed" }] }));
    const gateway = await buildModelsList(["llm"]);
    expect(gateway.some(({ id }) => id === "minimax/MiniMax-Newly-Listed")).toBe(true);
    const req = new Request("http://localhost/api/providers/routes/models");
    const reply = await getDashboardModels(req, { params: Promise.resolve({ id: "routes" }) });
    expect(reply.status).toBe(200);
    expect((await reply.json()).models.some(({ id }) => id === "MiniMax-Newly-Listed")).toBe(true);
    db.connection.providerSpecificData = { enabledModels: ["MiniMax-M4"] };
    const restricted = await buildModelsList(["llm"]);
    expect(restricted.some(({ id }) => id === "minimax/MiniMax-Newly-Listed")).toBe(false);
  });

  it("falls back to the static list when both endpoints fail on first use", async () => {
    db.connection = connection("offline");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    const gateway = await buildModelsList(["llm"]);
    expect(gateway.some(({ id }) => id === "minimax/MiniMax-M3.1-Flash")).toBe(true);
    const req = new Request("http://localhost/api/providers/offline/models");
    const reply = await getDashboardModels(req, { params: Promise.resolve({ id: "offline" }) });
    expect(await reply.json()).toMatchObject({
      warningCode: "discovery_http_error",
      models: expect.arrayContaining([expect.objectContaining({ id: "MiniMax-M4" })]),
    });
  });

  it("publishes the available context when one protocol fails and marks uncertain windows", async () => {
    db.connection = connection("context");
    vi.stubGlobal("fetch", async (url) => url === OPENAI
      ? new Response(null, { status: 503 })
      : Response.json({ data: [{ id: "MiniMax-Listed", context_length: 262144 }, { id: "MiniMax-Without-Context" }] }));
    const req = new Request("http://localhost/api/providers/context/models");
    const reply = await getDashboardModels(req, { params: Promise.resolve({ id: "context" }) });
    const { models, warningCode } = await reply.json();
    expect(warningCode).toBeUndefined();
    expect(models.find(({ id }) => id === "MiniMax-Listed")).toMatchObject({ contextLength: 262144 });
    expect(models.find(({ id }) => id === "MiniMax-Listed").contextLengthEstimated).toBeUndefined();
    expect(models.find(({ id }) => id === "MiniMax-Without-Context")).toMatchObject({
      contextLengthEstimated: true, listingIncomplete: true,
    });
    expect(models.find(({ id }) => id === "MiniMax-M4")).toMatchObject({
      contextLengthEstimated: true, listingIncomplete: true,
    });
  });

  it("prefers the declared protocol and marks partial observations as incomplete, also when saved", async () => {
    db.connection = connection("protocol-choice");
    const fetchImpl = vi.fn(async (url) => Response.json({
      has_more: url === ANTHROPIC,
      data: [{ id: "MiniMax-M4", context_length: url === ANTHROPIC ? 8192 : 1048576 }, { id: "unmeasured" }],
    }));
    vi.stubGlobal("fetch", fetchImpl);
    const getRows = async () => {
      const req = new Request("http://localhost/api/providers/protocol-choice/models");
      const reply = await getDashboardModels(req, { params: Promise.resolve({ id: db.connection.id }) });
      return (await reply.json()).models;
    };
    const first = await getRows();
    expect(first.find((m) => m.id === "MiniMax-M4")?.contextLength).toBe(8192);
    expect(first.find((m) => m.id === "unmeasured")?.listingIncomplete).toBe(true);
    const cached = await getRows();
    expect(cached.find((m) => m.id === "unmeasured")?.listingIncomplete).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
