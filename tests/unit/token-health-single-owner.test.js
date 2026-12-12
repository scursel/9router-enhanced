/**
 * Single-owner guard for proactive OAuth token renewal.
 *
 * Release decision: the tokenHealth sweep armed by src/instrumentation.js is
 * the ONLY proactive refresh scheduler in production. instrumentation's
 * register() is Next's server-boot hook — it runs for a gateway-only process
 * (only /v1/* served, dashboard layout never loaded), unlike initializeApp,
 * which is reachable only via src/app/layout.js → bootstrap. Starting the
 * background sweep from custom-server.js or initializeApp as well duplicated
 * refresh POSTs (rotating refresh tokens, force:true bypassing the in-lock
 * freshness recheck) and, from custom-server, depended on a raw-source import
 * that does not exist inside the standalone package and would have been a
 * second module instance with its own refresh lock.
 *
 * The background module itself is left in place (its own unit tests still
 * cover selection/tick); this file only pins the production wiring: exactly
 * one start call across the production entry files, owned by
 * instrumentation, plus the scheduler's idempotency / kill-switch contract
 * that makes a repeated boot harmless.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => readFileSync(join(repoRoot, rel), "utf8");
const count = (src, re) => (src.match(re) || []).length;

// Every production entry that could plausibly arm a proactive refresh sweep.
const ENTRY_FILES = [
  "src/instrumentation.js",
  "custom-server.js",
  "src/shared/services/initializeApp.js",
];

describe("proactive token refresh — single scheduler owner", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("arms tokenHealth exactly once, from instrumentation register() at server boot", () => {
    // src/instrumentation.js is the file Next auto-discovers as the boot hook.
    expect(existsSync(join(repoRoot, "src/instrumentation.js"))).toBe(true);
    const instrumentation = read("src/instrumentation.js");

    expect(instrumentation).toMatch(/export async function register\(\)/);
    expect(instrumentation).toMatch(/NEXT_RUNTIME === "nodejs"/);
    expect(instrumentation).toMatch(
      /import\(["']@\/lib\/tokenHealth\/scheduler\.js["']\)/,
    );
    expect(count(instrumentation, /startTokenHealth\s*\(/g)).toBe(1);

    // The start call lives inside register() (boot), not behind any
    // dashboard-only path: it appears after the register() opening.
    const registerAt = instrumentation.indexOf("export async function register()");
    const startAt = instrumentation.indexOf("startTokenHealth()");
    expect(registerAt).toBeGreaterThan(-1);
    expect(startAt).toBeGreaterThan(registerAt);
  });

  it("gateway coverage does not depend on the dashboard layout / initializeApp chain", () => {
    // initializeApp only runs when the dashboard layout mounts (bootstrap).
    expect(read("src/app/layout.js")).toContain("bootstrap");
    expect(read("src/shared/services/bootstrap.js")).toContain("initializeApp");

    // instrumentation must not import initializeApp (only mention it in a
    // comment): the boot hook stands alone for gateway-only processes.
    const instrumentation = read("src/instrumentation.js");
    expect(instrumentation).not.toMatch(
      /(?:import\([^)]*initializeApp|from\s+["'][^"']*initializeApp)/,
    );

    // ...and initializeApp must not arm either scheduler: it never runs in a
    // gateway-only process, so owning renewal there would leave it uncovered.
    const initializeApp = read("src/shared/services/initializeApp.js");
    expect(initializeApp).not.toMatch(/startTokenHealth\s*\(/);
    expect(initializeApp).not.toMatch(/tokenHealth\/scheduler/);
  });

  it("no production entry starts (or even imports) the background sweep", () => {
    for (const rel of ENTRY_FILES) {
      const src = read(rel);
      expect(src, rel).not.toMatch(/startBackgroundTokenRefresh/);
      expect(src, rel).not.toMatch(/runBackgroundTokenRefreshTick\s*\(/);
      expect(src, rel).not.toMatch(/backgroundTokenRefresh\.js/);
    }

    // The custom-server starter also relied on a raw-source file URL that is
    // absent from the standalone package — that machinery must stay gone.
    const customServer = read("custom-server.js");
    expect(customServer).not.toMatch(/pathToFileURL/);
    expect(customServer).not.toMatch(/["']sse["']\s*,\s*["']services["']/);
  });

  it("exactly one proactive-refresh start call exists across production entries", () => {
    const total = ENTRY_FILES.reduce(
      (n, rel) => n + count(read(rel), /(?:startTokenHealth|startBackgroundTokenRefresh)\s*\(/g),
      0,
    );
    expect(total).toBe(1);
  });

  it("custom-server peer proof is preserved", () => {
    const customServer = read("custom-server.js");
    expect(customServer).toMatch(/crypto\.randomBytes\(24\)/);
    expect(customServer).toMatch(/process\.env\.NINEROUTER_PEER_TOKEN\s*=\s*PEER_TOKEN/);
    expect(customServer).toMatch(/delete req\.headers\["x-9r-peer-token"\]/);
    expect(customServer).toMatch(/req\.headers\["x-9r-peer-token"\]\s*=\s*PEER_TOKEN/);
  });

  it("startTokenHealth is idempotent: a repeated boot cannot double-arm timers", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const mod = await import("../../src/lib/tokenHealth/scheduler.js");

    expect(mod.startTokenHealth()).toBe(true);
    const timers = vi.getTimerCount();
    expect(timers).toBe(2); // startup timeout + 60s interval, both unref'd

    expect(mod.startTokenHealth()).toBe(false);
    expect(vi.getTimerCount()).toBe(timers);

    mod.stopTokenHealth();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("TOKEN_HEALTH=off still disables the sole scheduler (production guarantee preserved)", async () => {
    vi.useFakeTimers();
    vi.stubEnv("TOKEN_HEALTH", "off");
    vi.resetModules();
    const mod = await import("../../src/lib/tokenHealth/scheduler.js");

    expect(mod.startTokenHealth()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
