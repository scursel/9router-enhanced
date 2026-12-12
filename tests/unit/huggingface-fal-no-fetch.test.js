/**
 * HuggingFace fal-ai branch — adapter units and the no-fetch guarantee.
 *
 * Companion to huggingface-image-end-to-end.test.js (core seam) and
 * huggingface-router-migration.test.js (registry). This file pins the adapter
 * contract restored from upstream 3155c4da, plus the fork's deliberate
 * deviation: no remote URL is ever fetched by the adapter.
 *  - fal text-to-image: { prompt, sync_mode: true } (+ num_images / image_size)
 *  - fal image-to-image: image_urls[] (or single image_url for FLUX.1 Kontext)
 *  - fal responses: data URIs decode locally to b64_json; https URLs are
 *    forwarded as `url` and never fetched
 *  - self-hosted (custom baseUrl): legacy { inputs } payload + binary reply,
 *    and a remote source image is rejected instead of fetched
 *
 * All upstream interaction is mocked; nothing here touches the network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import imageAdapter from "../../open-sse/handlers/imageProviders/huggingface.js";

const originalFetch = global.fetch;
const SCHNELL = "black-forest-labs/FLUX.1-schnell";
const KONTEXT = "black-forest-labs/FLUX.1-Kontext-dev";
const QWEN_EDIT = "Qwen/Qwen-Image-Edit";
const SELF_HOSTED = { providerSpecificData: { baseUrl: "https://tgi.internal" } };

function jsonResponse(payload) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => payload,
  };
}

function binaryResponse(bytes) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "image/png" }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

describe("HuggingFace fal buildBody", () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => {
      throw new Error("adapter must not fetch");
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("builds fal text-to-image with prompt and sync_mode, never { inputs }", async () => {
    const body = await imageAdapter.buildBody(SCHNELL, { prompt: "a lighthouse" });

    expect(body).toEqual({ prompt: "a lighthouse", sync_mode: true });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("maps OpenAI size and n onto fal image_size / num_images", async () => {
    const body = await imageAdapter.buildBody(SCHNELL, { prompt: "x", size: "1024x768", n: 3 });

    expect(body).toEqual({
      prompt: "x",
      sync_mode: true,
      num_images: 3,
      image_size: { width: 1024, height: 768 },
    });
  });

  it("ignores a malformed size and n <= 1", async () => {
    const body = await imageAdapter.buildBody(SCHNELL, { prompt: "x", size: "large", n: 1 });

    expect(body).toEqual({ prompt: "x", sync_mode: true });
  });

  it("sends every edit source image as fal image_urls without fetching remote refs", async () => {
    const body = await imageAdapter.buildBody(QWEN_EDIT, {
      prompt: "make it snow",
      images: ["data:image/png;base64,AAAA", "https://example.com/source.png", "BBBB"],
    });

    expect(body).toEqual({
      prompt: "make it snow",
      sync_mode: true,
      image_urls: ["data:image/png;base64,AAAA", "https://example.com/source.png", "data:image/png;base64,BBBB"],
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("sends FLUX.1 Kontext's single source image as image_url", async () => {
    const body = await imageAdapter.buildBody(KONTEXT, {
      prompt: "make it green",
      image: "https://example.com/source.png",
    });

    expect(body).toEqual({ prompt: "make it green", sync_mode: true, image_url: "https://example.com/source.png" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("still requires a source image for fal edit models", async () => {
    await expect(imageAdapter.buildBody(QWEN_EDIT, { prompt: "x" })).rejects.toThrow(/requires a source image/i);
    await expect(imageAdapter.buildBody(KONTEXT, { prompt: "x" })).rejects.toThrow(/requires a source image/i);
  });
});

describe("HuggingFace fal parseResponse — no fetch of images[].url", () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => {
      throw new Error("adapter must not fetch");
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("decodes data-URI images locally to b64_json", async () => {
    const parsed = await imageAdapter.parseResponse(
      jsonResponse({ images: [{ url: "data:image/png;base64,QUJD" }, { url: "data:image/jpeg;base64,REVG" }] })
    );

    expect(parsed.data).toEqual([{ b64_json: "QUJD" }, { b64_json: "REVG" }]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("accepts the singular fal `image` shape", async () => {
    const parsed = await imageAdapter.parseResponse(jsonResponse({ image: { url: "data:image/png;base64,QUJD" } }));

    expect(parsed.data).toEqual([{ b64_json: "QUJD" }]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("forwards an https image URL as `url` instead of fetching it", async () => {
    const parsed = await imageAdapter.parseResponse(
      jsonResponse({ images: [{ url: "https://v3.fal.media/files/x.png" }] })
    );

    expect(parsed.data).toEqual([{ url: "https://v3.fal.media/files/x.png" }]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("throws when fal answers JSON without any usable image", async () => {
    await expect(imageAdapter.parseResponse(jsonResponse({ images: [] }))).rejects.toThrow(/no image/i);
    await expect(imageAdapter.parseResponse(jsonResponse({ images: [{ url: "ftp://x/y.png" }] }))).rejects.toThrow(
      /no image/i
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("keeps the raw-bytes reply for non-JSON (self-hosted) responses", async () => {
    const parsed = await imageAdapter.parseResponse(binaryResponse(Buffer.from([1, 2, 3])));

    expect(parsed.data).toEqual([{ b64_json: Buffer.from([1, 2, 3]).toString("base64") }]);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe("HuggingFace self-hosted legacy path", () => {
  beforeEach(() => {
    global.fetch = vi.fn(async () => {
      throw new Error("adapter must not fetch");
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("marks the body in buildUrl so a fal-mapped model keeps the legacy payload on a custom endpoint", async () => {
    const body = { prompt: "x" };
    const url = imageAdapter.buildUrl(SCHNELL, SELF_HOSTED, body);

    expect(url).toBe("https://tgi.internal/black-forest-labs/FLUX.1-schnell");
    expect(await imageAdapter.buildBody(SCHNELL, body)).toEqual({ inputs: "x" });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("keeps the legacy image-to-image shape (inputs + parameters.prompt) for data-URI sources", async () => {
    const body = { prompt: "make it snow", image: "data:image/png;base64,AAAA" };
    imageAdapter.buildUrl(QWEN_EDIT, SELF_HOSTED, body);

    expect(await imageAdapter.buildBody(QWEN_EDIT, body)).toEqual({
      inputs: "AAAA",
      parameters: { prompt: "make it snow" },
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects a remote source image on the legacy path instead of fetching it", async () => {
    const body = { prompt: "make it snow", image: "https://169.254.169.254/latest/meta-data" };
    imageAdapter.buildUrl(QWEN_EDIT, SELF_HOSTED, body);

    await expect(imageAdapter.buildBody(QWEN_EDIT, body)).rejects.toThrow(/not fetched/i);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
