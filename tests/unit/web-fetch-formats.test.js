import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleFetchCore } from "../../open-sse/handlers/fetch/index.js";
import firecrawl from "../../open-sse/providers/registry/firecrawl.js";
import jina from "../../open-sse/providers/registry/jina-reader.js";
import tavily from "../../open-sse/providers/registry/tavily.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());

const CONFIGS = {
  "jina-reader": jina.fetchConfig,
  tavily: tavily.fetchConfig,
  firecrawl: firecrawl.fetchConfig,
};

function run(provider, format, extra = {}) {
  const config = CONFIGS[provider];
  return handleFetchCore({ url: "https://example.com", provider, format,
    providerConfig: config, credentials: { apiKey: "test-key" }, ...extra });
}

describe("web fetch output formats (#2239)", () => {
  it.each([
    [undefined, "markdown", "# Hello"],
    ["html", "html", "<p>Hello</p>"],
  ])("uses Firecrawl v2 with format %s", async (format, requestedFormat, content) => {
    fetch.mockResolvedValue(Response.json({
      success: true,
      data: { markdown: "# Hello", html: "<p>Hello</p>", metadata: { title: "Hello" } },
    }));

    const result = await run("firecrawl", format);
    const [endpoint, request] = fetch.mock.calls[0];
    expect(endpoint).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(request.method).toBe("POST");
    expect(request.headers.authorization).toBe("Bearer test-key");
    expect(JSON.parse(request.body)).toEqual({ url: "https://example.com", formats: [requestedFormat] });
    expect(result).toMatchObject({
      success: true,
      data: { title: "Hello", content: { format: requestedFormat, text: content, length: content.length } },
    });
  });

  it("rejects Firecrawl's unsupported text format locally", async () => {
    expect(await run("firecrawl", "text")).toMatchObject({ success: false, status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["html", "<article>Hello</article>"],
    ["text", "Hello"],
    ["markdown", "# Hello"],
    [undefined, "# Hello"],
  ])("asks Jina for %s and returns that content", async (format, content) => {
    fetch.mockImplementation(async (_url, init) => {
      const actualFormat = init.headers["x-respond-with"];
      const expectedFormat = format || "markdown";
      return new Response(actualFormat === expectedFormat ? content : "# Wrong default Markdown");
    });
    const result = await run("jina-reader", format);
    expect(result.success).toBe(true);
    expect(result.data.content).toEqual({ format: format || "markdown", text: content, length: content.length });
    expect(fetch.mock.calls[0][1].headers.authorization).toBe("Bearer test-key");
  });

  it.each(["text", "markdown", undefined])("forwards Tavily format %s", async (format) => {
    fetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body);
      const expectedFormat = format || "markdown";
      const content = body.format === expectedFormat ? "requested output" : "wrong default";
      return Response.json({ results: [{ raw_content: content }] });
    });
    const result = await run("tavily", format);
    expect(result.success).toBe(true);
    expect(result.data.content.text).toBe("requested output");
    expect(result.data.content.format).toBe(format || "markdown");
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ urls: ["https://example.com"], extract_depth: "basic" });
  });

  it.each([["tavily", "html"], ["jina-reader", "pdf"]])(
    "rejects unsupported %s format %s before sending an upstream request", async (provider, format) => {
      fetch.mockResolvedValue(new Response("ignored"));
      const result = await run(provider, format);
      expect(result).toMatchObject({ success: false, status: 400 });
      expect(result.error).toContain(provider);
      expect(result.error).toContain("Supported:");
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("retains truncation for requested HTML", async () => {
    fetch.mockResolvedValue(new Response("<p>Hello</p>"));
    const result = await run("jina-reader", "html", { maxCharacters: 4 });
    expect(result.data.content).toEqual({ format: "html", text: "<p>H", length: 4 });
  });

  it("preserves provider error responses", async () => {
    fetch.mockResolvedValue(new Response("denied", { status: 403 }));
    expect(await run("jina-reader", "html")).toMatchObject({ success: false, status: 403, error: "denied" });
  });

  it.each(["capacity", "quota exceeded"])("keeps invalid format %s request-scoped", async (format) => {
    const result = await run("tavily", format);
    expect(result).toMatchObject({ success: false, status: 400 });
    expect(checkFallbackError(result.status, result.error, 0, "tavily"))
      .toMatchObject({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("firecrawl v2 scrape", () => {
  it.each([
    [undefined, "markdown", "# Hello Firecrawl"],
    ["markdown", "markdown", "# Hello Firecrawl"],
    ["html", "html", "<article>Hello Firecrawl</article>"],
  ])("calls /v2/scrape for %s and extracts %s content and metadata.title", async (format, expectedFormat, expectedContent) => {
    fetch.mockResolvedValue(Response.json({
      success: true,
      data: {
        markdown: "# Hello Firecrawl",
        html: "<article>Hello Firecrawl</article>",
        metadata: { title: "Example Title" },
      },
    }));

    const result = await run("firecrawl", format);

    expect(result.success).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetch.mock.calls[0];
    expect(calledUrl).toBe("https://api.firecrawl.dev/v2/scrape");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer test-key");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ url: "https://example.com", formats: [expectedFormat] });
    expect(result.data.title).toBe("Example Title");
    expect(result.data.content).toEqual({
      format: expectedFormat,
      text: expectedContent,
      length: expectedContent.length,
    });
  });

  it("uses custom providerConfig.baseUrl when given and defaults to /v2/scrape when omitted", async () => {
    fetch.mockResolvedValue(Response.json({
      success: true,
      data: { markdown: "Custom endpoint" },
    }));

    const custom = await run("firecrawl", "markdown", {
      providerConfig: { ...firecrawl.fetchConfig, baseUrl: "https://firecrawl.internal.example/v2/scrape" },
    });
    expect(custom.success).toBe(true);
    expect(fetch.mock.calls[0][0]).toBe("https://firecrawl.internal.example/v2/scrape");

    const fallback = await handleFetchCore({
      url: "https://example.com",
      provider: "firecrawl",
      providerConfig: {},
      credentials: { apiKey: "test-key" },
    });
    expect(fallback.success).toBe(true);
    expect(fetch.mock.calls[1][0]).toBe("https://api.firecrawl.dev/v2/scrape");
  });

  it.each(["text", "pdf"])("rejects unsupported firecrawl format %s before fetching", async (format) => {
    fetch.mockResolvedValue(Response.json({ success: true, data: { markdown: "ignored" } }));

    const withConfig = await run("firecrawl", format);
    expect(withConfig).toMatchObject({ success: false, status: 400 });
    expect(withConfig.error).toContain("firecrawl");
    expect(checkFallbackError(withConfig.status, withConfig.error, 0, "firecrawl"))
      .toMatchObject({ shouldFallback: false, cooldownMs: 0, requestScoped: true });

    const withoutFormatConfig = await handleFetchCore({
      url: "https://example.com",
      provider: "firecrawl",
      format,
      providerConfig: {},
      credentials: { apiKey: "test-key" },
    });
    expect(withoutFormatConfig).toMatchObject({ success: false, status: 400 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("handles upstream HTTP errors (JSON and plain text) and v2 success=false payloads", async () => {
    fetch.mockResolvedValueOnce(Response.json({ success: false, code: "RATE_LIMIT", error: "Rate limit exceeded" }, { status: 429 }));
    expect(await run("firecrawl", "markdown")).toMatchObject({
      success: false,
      status: 429,
      error: "Rate limit exceeded",
    });

    fetch.mockResolvedValueOnce(new Response("Gateway Bad Response", { status: 502 }));
    expect(await run("firecrawl", "markdown")).toMatchObject({
      success: false,
      status: 502,
      error: "Gateway Bad Response",
    });

    fetch.mockResolvedValueOnce(Response.json({ success: false, error: "Scrape timed out" }, { status: 200 }));
    expect(await run("firecrawl", "markdown")).toMatchObject({
      success: false,
      status: 502,
      error: "Scrape timed out",
    });
  });

  it("truncates firecrawl output to maxCharacters", async () => {
    fetch.mockResolvedValue(Response.json({
      success: true,
      data: { markdown: "# Long Firecrawl Content", metadata: { title: "Truncated" } },
    }));

    const result = await run("firecrawl", "markdown", { maxCharacters: 6 });

    expect(result.success).toBe(true);
    expect(result.data.content).toEqual({ format: "markdown", text: "# Long", length: 6 });
  });
});
