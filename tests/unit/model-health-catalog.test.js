// Fresh per-account catalog fetches + absence check (catalog-absence
// rule): removal proof needs EVERY eligible account fetched OK and the
// model absent from all of them. Failures fail closed.

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  listed: new Map(), // connectionId -> listConnectionModels result
  resolvable: new Set(), // connectionIds with a resolvable models URL
}));

vi.mock("@/lib/modelSync/connectionCatalog.js", () => ({
  resolveModelsUrl: (conn) => (mocks.resolvable.has(conn?.id) ? `https://vendor.example/${conn.id}/models` : null),
  listConnectionModels: async (conn) => mocks.listed.get(conn?.id) || { error: "nope", status: 400, models: [] },
}));

const { fetchCatalogsForConnections, catalogAbsence } = await import("@/lib/modelHealth/catalog.js");

beforeEach(() => {
  mocks.listed.clear();
  mocks.resolvable.clear();
});

const conn = (id) => ({ id, provider: "openai", apiKey: "fake-key" });

describe("fetchCatalogsForConnections", () => {
  it("syncable provider: ids normalized (raw + prefix-stripped), ok on non-empty 2xx list", async () => {
    mocks.resolvable.add("c1");
    mocks.listed.set("c1", { models: [{ id: "gpt-a" }, { id: "openai/gpt-b" }, { id: "embed-1" }] });
    const out = await fetchCatalogsForConnections([conn("c1")], { providerId: "openai" });
    expect(out).toHaveLength(1);
    expect(out[0].ok).toBe(true);
    expect(out[0].ids.has("gpt-a")).toBe(true);
    expect(out[0].ids.has("gpt-b")).toBe(true);
    expect(out[0].ids.has("openai/gpt-b")).toBe(true);
  });

  it("empty catalog list is a failed fetch (never proof of absence)", async () => {
    mocks.resolvable.add("c1");
    mocks.listed.set("c1", { models: [] });
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [{ id: "gpt-a" }] }), { status: 200 }));
    const out = await fetchCatalogsForConnections([conn("c1")], { providerId: "openai", fetchImpl });
    // Falls through to the route path; route answer has no warningCode.
    expect(out[0].ok).toBe(true);
    expect(out[0].ids.has("gpt-a")).toBe(true);
  });

  it("route fallback with warningCode (static disguise) counts as failed", async () => {
    const fetchImpl = vi.fn(async () => new Response(
      JSON.stringify({ models: [{ id: "gpt-a" }], warningCode: "discovery_http_error" }),
      { status: 200 },
    ));
    const out = await fetchCatalogsForConnections([conn("c9")], { providerId: "codex", fetchImpl });
    expect(out[0]).toMatchObject({ connectionId: "c9", ok: false, ids: null });
  });

  it("route non-2xx and thrown fetch both fail closed", async () => {
    const notOk = await fetchCatalogsForConnections([conn("c9")], {
      providerId: "codex",
      fetchImpl: async () => new Response("no", { status: 502 }),
    });
    expect(notOk[0].ok).toBe(false);
    const thrown = await fetchCatalogsForConnections([conn("c9")], {
      providerId: "codex",
      fetchImpl: async () => { throw new Error("down"); },
    });
    expect(thrown[0].ok).toBe(false);
  });
});

describe("catalogAbsence", () => {
  const entry = (connectionId, ok, ids) => ({ connectionId, ok, ids: ok ? new Set(ids) : null });

  it("all fetched + absent everywhere → true", () => {
    expect(catalogAbsence([entry("a", true, ["x"]), entry("b", true, ["y"])], ["a", "b"], ["gone"])).toBe(true);
  });

  it("present in one catalog → false", () => {
    expect(catalogAbsence([entry("a", true, ["gone"]), entry("b", true, ["y"])], ["a", "b"], ["gone"])).toBe(false);
  });

  it("alternate id form present (upstream id) → false", () => {
    expect(catalogAbsence([entry("a", true, ["upstream/gone"])], ["a"], ["gone", "upstream/gone"])).toBe(false);
  });

  it("failed fetch on one account → false", () => {
    expect(catalogAbsence([entry("a", true, ["x"]), entry("b", false, [])], ["a", "b"], ["gone"])).toBe(false);
  });

  it("missing catalog entry for an account → false", () => {
    expect(catalogAbsence([entry("a", true, ["x"])], ["a", "b"], ["gone"])).toBe(false);
  });

  it("zero eligible accounts → false", () => {
    expect(catalogAbsence([], [], ["gone"])).toBe(false);
  });
});
