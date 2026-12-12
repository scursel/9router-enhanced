// E2E test: verify RTK compression runs for every configured provider/route.
// Each test covers a different source→target translator path.
// Run with: RUN_E2E=1 RTK_E2E_PORT=... RTK_E2E_KEY=... RTK_E2E_LOG=<server stdout file> npm test rtk.multi-provider.e2e.test.js
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const PORT = process.env.RTK_E2E_PORT || "20128";
const BASE = `http://localhost:${PORT}`;
const API_KEY = process.env.RTK_E2E_KEY || "";
const LOG_FILE = process.env.RTK_E2E_LOG || "";

const RUN = process.env.RUN_E2E === "1";
const maybe = RUN ? describe : describe.skip;

function logOffset() {
  if (!LOG_FILE || !fs.existsSync(LOG_FILE)) return 0;
  return fs.statSync(LOG_FILE).size;
}

function readLogSince(offset) {
  if (!LOG_FILE || !fs.existsSync(LOG_FILE)) return "";
  const stat = fs.statSync(LOG_FILE);
  if (stat.size <= offset) return "";
  const fd = fs.openSync(LOG_FILE, "r");
  const buf = Buffer.alloc(stat.size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  return buf.toString("utf8");
}

// Payload uses the enabled `find` filter: git-diff is in DISABLED_FILTERS
// (open-sse/rtk/constants.js) and produces zero hits by design, so it can
// never emit the [RTK] line these cases assert.
function makeFindListing(fileCount = 200) {
  const out = [];
  for (let i = 0; i < fileCount; i++) out.push(`src/lib/component${i}.js`);
  return out.join("\n");
}

async function sendChat(body) {
  return fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": `Bearer ${API_KEY}` },
    body: JSON.stringify(body)
  });
}

// Wait for server to emit a matching [RTK] log line (race-safe against concurrent traffic).
// `offset` MUST be captured before the request is sent: the server logs the
// [RTK] line before dispatch, so sampling the offset after the POST returns
// would start reading at EOF and miss the line forever.
async function waitForRtkLine({ offset, minBytes, filterName, timeoutMs = 5000 }) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const text = readLogSince(offset);
    const matches = [...text.matchAll(/\[RTK\] saved (\d+)B \/ (\d+)B \(([\d.]+)%\) via \[([\w,-]+)\] hits=(\d+)/g)];
    const mine = matches.find(m => Number(m[2]) >= minBytes && m[4].includes(filterName));
    if (mine) {
      return {
        saved: Number(mine[1]),
        total: Number(mine[2]),
        pct: Number(mine[3]),
        filters: mine[4],
        hits: Number(mine[5])
      };
    }
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

// Build a chat request with OpenAI-style tool_result carrying large content.
function chatBodyWithListing(model, listing) {
  return {
    model,
    stream: false,
    max_tokens: 16,
    messages: [
      { role: "user", content: "run find" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "find src -name '*.js'" }) } }]
      },
      { role: "tool", tool_call_id: "call_1", content: listing },
      { role: "user", content: "ok" }
    ]
  };
}

// Matrix of routes to cover — one entry per translator target format.
// Models are the current registry ids (isValidModel-checked): the previous
// cc/claude-opus-4-7, cx/gpt-5.4 and ag/gemini-3-flash were removed upstream.
const ROUTES = [
  { name: "claude (cc/* → openai→claude)",        model: "cc/claude-opus-5-5" },
  { name: "codex (cx/* → openai→openai-responses)", model: "cx/gpt-6.2-sol" },
  { name: "antigravity (ag/* → openai→antigravity)", model: "ag/gemini-3.8-flash" },
  { name: "cursor (cu/* → openai→cursor)",         model: "cu/claude-4.5-sonnet" },
  { name: "kiro (kr/* → openai→kiro)",             model: "kr/claude-sonnet-4.5" },
  { name: "gemini (gemini/* → openai→gemini)",     model: "gemini/gemini-2.5-flash" },
  { name: "deepseek (deepseek/* → openai, passthrough)", model: "deepseek/deepseek-chat" },
  { name: "ollama (ollama/* → openai→ollama)",     model: "ollama/gpt-oss:120b" },
];

maybe("RTK multi-provider E2E", () => {
  it("server reachable and rtkEnabled=true", async () => {
    const health = await fetch(`${BASE}/api/health`);
    expect(health.ok).toBe(true);
    const settings = await fetch(`${BASE}/api/settings`).then(r => r.json());
    expect(settings.rtkEnabled).toBe(true);
  });

  for (const route of ROUTES) {
    it(`compresses find listing for ${route.name}`, async () => {
      const listing = makeFindListing();
      expect(listing.length).toBeGreaterThan(500);

      const offset = logOffset();
      const res = await sendChat(chatBodyWithListing(route.model, listing));
      // Provider may respond with 200/400/401/402/404/429/500 depending on account state.
      // The important thing: proxy must NOT crash (we just need status code).
      expect(res.status).toBeGreaterThanOrEqual(200);
      expect(res.status).toBeLessThan(600);

      if (!LOG_FILE) return;
      const hit = await waitForRtkLine({ offset, minBytes: listing.length, filterName: "find" });
      expect(hit, `[RTK] find log line not found for ${route.name}`).toBeTruthy();
      expect(hit.saved).toBeGreaterThan(500);
      expect(hit.filters).toContain("find");

      // Log actual savings for visibility
      console.log(`  ✓ ${route.name}: saved ${hit.saved}B / ${hit.total}B (${hit.pct}%) filters=${hit.filters}`);
    }, 20000);
  }
});
