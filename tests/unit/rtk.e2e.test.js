// End-to-end integration test: hit live local proxy and verify [RTK] behavior.
// Run with: RUN_E2E=1 RTK_E2E_PORT=... RTK_E2E_KEY=... RTK_E2E_LOG=<absolute path to server stdout file> npm test rtk.e2e.test.js
// Requires: dev server running, rtkEnabled=true, API key present.
import { describe, it, expect } from "vitest";
import fs from "node:fs";

const PORT = process.env.RTK_E2E_PORT || "20128";
const BASE = `http://localhost:${PORT}`;
const API_KEY = process.env.RTK_E2E_KEY || "";
const LOG_FILE = process.env.RTK_E2E_LOG || "";

const RUN = process.env.RUN_E2E === "1";
const maybe = RUN ? describe : describe.skip;

function readLogTail(bytes = 8192) {
  if (!LOG_FILE || !fs.existsSync(LOG_FILE)) return "";
  const stat = fs.statSync(LOG_FILE);
  const start = Math.max(0, stat.size - bytes);
  const fd = fs.openSync(LOG_FILE, "r");
  const buf = Buffer.alloc(stat.size - start);
  fs.readSync(fd, buf, 0, buf.length, start);
  fs.closeSync(fd);
  return buf.toString("utf8");
}

// Read new bytes appended to log since `offset`. Returns text + new offset.
function readLogSince(offset) {
  if (!LOG_FILE || !fs.existsSync(LOG_FILE)) return { text: "", next: offset };
  const stat = fs.statSync(LOG_FILE);
  if (stat.size <= offset) return { text: "", next: stat.size };
  const fd = fs.openSync(LOG_FILE, "r");
  const buf = Buffer.alloc(stat.size - offset);
  fs.readSync(fd, buf, 0, buf.length, offset);
  fs.closeSync(fd);
  return { text: buf.toString("utf8"), next: stat.size };
}

function logOffset() {
  if (!LOG_FILE || !fs.existsSync(LOG_FILE)) return 0;
  return fs.statSync(LOG_FILE).size;
}

async function sendChat(body) {
  return fetch(`${BASE}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "authorization": `Bearer ${API_KEY}` },
    body: JSON.stringify(body)
  });
}

// Payloads use filters that are enabled by design. git-diff and grep are in
// DISABLED_FILTERS (open-sse/rtk/constants.js — lossy filters that can silently
// drop diff context / error lines), so a git-diff or grep-shaped tool_result
// compresses to zero hits and can never emit an [RTK] line. These generators
// instead produce shapes the enabled `find` and `dedup-log` filters collapse.
function makeFindListing(fileCount = 200) {
  const out = [];
  for (let i = 0; i < fileCount; i++) out.push(`src/lib/component${i}.js`);
  return out.join("\n");
}

function makeDedupLog(lineCount = 200) {
  const out = [];
  for (let i = 0; i < lineCount; i++) out.push("2026-01-01 12:00:00 INFO worker heartbeat ok");
  return out.join("\n");
}

// Poll the server log (from an offset captured BEFORE the request) until a
// matching [RTK] line appears or the deadline passes.
async function waitForRtkLine(offset, { minBytes, filterName, timeoutMs = 5000 }) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { text } = readLogSince(offset);
    const matches = [...text.matchAll(/\[RTK\] saved (\d+)B \/ (\d+)B \([\d.]+%\) via \[([\w,-]+)\] hits=(\d+)/g)];
    const mine = matches.find(m => Number(m[2]) >= minBytes && m[3].includes(filterName));
    if (mine) return mine;
    await new Promise(r => setTimeout(r, 200));
  }
  return null;
}

maybe("RTK end-to-end", () => {
  it("server is reachable", async () => {
    const res = await fetch(`${BASE}/api/health`);
    expect(res.ok).toBe(true);
  });

  it("rtkEnabled flag is true (user must enable via dashboard)", async () => {
    const res = await fetch(`${BASE}/api/settings`);
    const data = await res.json();
    expect(data.rtkEnabled).toBe(true);
  });

  it("compresses find listing tool_result and writes [RTK] savings to log", async () => {
    const listing = makeFindListing();
    expect(listing.length).toBeGreaterThan(500);

    const offset = logOffset();
    const res = await sendChat({
      model: "cc/claude-opus-5-5",
      stream: false,
      max_tokens: 64,
      messages: [
        { role: "user", content: "run find" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "find src -name '*.js'" }) } }] },
        { role: "tool", tool_call_id: "call_1", content: listing },
        { role: "user", content: "summarize in 10 words" }
      ]
    });
    expect([200, 400, 401, 402, 500]).toContain(res.status);

    if (!LOG_FILE) return;
    const mine = await waitForRtkLine(offset, { minBytes: listing.length, filterName: "find" });
    expect(mine, `no matching [RTK] line for our request (listing=${listing.length}B)`).toBeTruthy();
    expect(Number(mine[1])).toBeGreaterThan(500);
    expect(mine[3]).toContain("find");
    expect(Number(mine[4])).toBeGreaterThanOrEqual(1);
  });

  it("compresses dedup-log tool_result", async () => {
    const log = makeDedupLog();
    expect(log.length).toBeGreaterThan(500);

    const offset = logOffset();
    const res = await sendChat({
      model: "cc/claude-opus-5-5",
      stream: false,
      max_tokens: 32,
      messages: [
        { role: "user", content: "tail log" },
        { role: "assistant", content: null, tool_calls: [{ id: "c3", type: "function", function: { name: "Bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c3", content: log },
        { role: "user", content: "ok" }
      ]
    });
    expect([200, 400, 401, 402, 500]).toContain(res.status);

    if (!LOG_FILE) return;
    const mine = await waitForRtkLine(offset, { minBytes: log.length, filterName: "dedup-log" });
    expect(mine, `no matching [RTK] line for dedup-log payload`).toBeTruthy();
    expect(Number(mine[1])).toBeGreaterThan(500);
    expect(mine[3]).toContain("dedup-log");
    expect(Number(mine[4])).toBeGreaterThanOrEqual(1);
  });
});
