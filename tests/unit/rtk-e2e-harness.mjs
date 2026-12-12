// Reusable harness for the RTK e2e suite (tests/unit/rtk*.e2e.test.js).
//
// What it does, end to end:
//   1. Creates a private run dir (0700) holding: ephemeral CA + proxy certs,
//      throwaway DATA_DIR/HOME, a synthetic db.json seed (gateway API key +
//      one fixture connection per provider under test), and the server log.
//   2. Starts the local mock TLS-terminating proxy (rtk-e2e-mock-proxy.mjs) —
//      every upstream connection is answered 400 locally, none leaves the machine.
//   3. Seeds the server via db.json (legacy import at boot): gateway key,
//      fixture connections, requireLogin=false / requireApiKey=true.
//      Ephemeral JWT/API-key secrets are minted per run; nothing is inherited
//      from the parent environment's secret variables.
//   4. Boots the real production server (custom-server.js → next start) on the
//      requested port, waits for /api/health, and asserts rtkEnabled=true
//      via /api/settings.
//   5. Runs vitest for the two e2e files with RUN_E2E=1 + RTK_E2E_* env pointing
//      at the booted server, then tears the server (and, unless --keep, the
//      whole run dir) down. Programmatic use: bootRtkE2eServer() returns
//      { base, apiKey, logFile, close } for custom drivers/tests.
//
// No real network, no real credentials: the API key and provider fixtures are
// synthetic throwaway values minted per run and never leave the private dir.
// Upstream responses are synthetic 400s; coverage is RTK compress/log behavior,
// not provider answers. Bodies, headers and paths are never read or logged —
// only per-host hit counts are reported in aggregate.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { ensureTestCa, startMockProxy } from "./rtk-e2e-mock-proxy.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

// Fixture connections: one synthetic apikey connection per provider under
// test, so alias->provider resolution hits a local fixture regardless of the
// lookup spelling. Values are synthetic throwaways, never real credentials.
// Kiro and Cursor file under their generic ids here (their registry transport
// uses free/oauth flows, not apikey, so the exact credential path is resolved
// at reproduce time from evidence).
const FIXTURE_CONNECTIONS = [
  "claude", "codex", "antigravity", "cursor",
  "kiro", "gemini", "deepseek", "ollama",
].map((provider) => ({
  provider,
  authType: "apikey",
  name: `rtk-e2e-${provider}`,
  apiKey: `fixture-rtk-e2e-${provider}`,
  priority: 1,
  isActive: true,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
}));

function mkRunDir(prefix = "rtk-e2e") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function writeSeedDb(dataDir, apiKey) {
  const connections = FIXTURE_CONNECTIONS.map((c) => ({
    id: `rtk-e2e-conn-${c.provider}`,
    ...c,
  }));
  const db = {
    settings: { requireLogin: false, requireApiKey: true, rtkEnabled: true },
    providerConnections: connections,
    providerNodes: [],
    proxyPools: [],
    apiKeys: [{
      id: "rtk-e2e-key", key: apiKey, name: "rtk-e2e",
      machineId: "rtk-e2e-machine", isActive: true,
      createdAt: new Date().toISOString(),
    }],
    combos: [],
    usageHistory: [],
    kv: [],
  };
  fs.writeFileSync(path.join(dataDir, "db.json"), JSON.stringify(db), { mode: 0o600 });
}

async function waitForHealth(base, timeoutMs = 90000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return;
      last = `status ${r.status}`;
    } catch (e) { last = e.message; }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server did not become healthy in time (last: ${last})`);
}

/**
 * Boot the isolated test server.
 * @param {{ port?: number, prefix?: string }} opts
 */
export async function bootRtkE2eServer({ port = 21128, prefix = "rtk-e2e" } = {}) {
  const runDir = mkRunDir(prefix);
  const dataDir = path.join(runDir, "data");
  const homeDir = path.join(runDir, "home");
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(homeDir, ".telemetry"), "NEXT_TELEMETRY_DISABLED=1\n", { mode: 0o600 });

  const ca = ensureTestCa(runDir);
  const proxy = await startMockProxy({ dir: runDir, ca });

  const apiKey = `sk-rtke2e-${randomBytes(16).toString("hex")}`;
  writeSeedDb(dataDir, apiKey);

  const logFile = path.join(runDir, "server.log");
  const logFd = fs.openSync(logFile, "a", 0o600);
  const child = spawn(
    process.execPath,
    ["custom-server.js", "--port", String(port)],
    {
      cwd: REPO,
      stdio: ["ignore", logFd, logFd],
      // Inherit stdio-free env only; PATH is required for next/undici child
      // lookups. NO_PROXY keeps loopback direct; everything else goes through
      // the harness proxy (which answers locally and never forwards).
      // Secret-shaped parent vars are scrubbed so the throwaway DATA_DIR boot
      // cannot inherit real credentials; the run mints its own ephemeral ones.
      env: {
        ...process.env,
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        DATA_DIR: dataDir,
        HOME: homeDir,
        NODE_EXTRA_CA_CERTS: ca.cert,
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
        http_proxy: `http://127.0.0.1:${proxy.port}`,
        https_proxy: `http://127.0.0.1:${proxy.port}`,
        NO_PROXY: "localhost,127.0.0.1,::1",
        no_proxy: "localhost,127.0.0.1,::1",
        JWT_SECRET: `rtk-e2e-jwt-${randomBytes(16).toString("hex")}`,
        API_KEY_SECRET: `rtk-e2e-aks-${randomBytes(16).toString("hex")}`,
        MACHINE_ID_SALT: `rtk-e2e-mid-${randomBytes(16).toString("hex")}`,
        INITIAL_PASSWORD: `rtk-e2e-${randomBytes(8).toString("hex")}`,
        ENCRYPTION_KEY: `rtk-e2e-enc-${randomBytes(16).toString("hex")}`,
        CLOUD_SYNC_TOKEN: "",
        HEADROOM_URL: "",
      },
    },
  );
  const close = async () => {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    await new Promise((res) => {
      const t = setTimeout(res, 5000);
      child.once("exit", () => { clearTimeout(t); res(); });
    });
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    await proxy.close().catch(() => {});
  };
  child.once("error", () => { close().catch(() => {}); });

  const base = `http://localhost:${port}`;
  try {
    await waitForHealth(base);
  } catch (e) {
    await close();
    throw e;
  }

  return {
    runDir, dataDir, logFile, apiKey, base, port,
    proxyCounts: proxy.counts,
    close,
    [Symbol.asyncDispose]: close,
  };
}

/** Remove the entire private run dir (call after close()). */
export function removeRtkE2eRun(handle) {
  if (!handle?.runDir) return;
  fs.rmSync(handle.runDir, { recursive: true, force: true });
}

// CLI: `node tests/unit/rtk-e2e-harness.mjs [--port N] [--keep] [vitest args...]`
// Boots the isolated server, runs vitest for the two RTK e2e files with
// RUN_E2E=1 + RTK_E2E_* pointing at it, then tears everything down.
// `--keep` retains runDir (server log + seed) for inspection. The synthetic
// API key is passed only via the vitest child's env and never printed.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 21128;
  const keep = args.includes("--keep");
  const extra = args.filter((a, i) =>
    a !== "--port" && i !== portIdx + 1 && a !== "--keep");

  const handle = await bootRtkE2eServer({ port });
  let exitCode = 1;
  try {
    const settings = await fetch(`${handle.base}/api/settings`).then((r) => r.json());
    if (settings.rtkEnabled !== true) throw new Error("seeded server reports rtkEnabled !== true");
    console.log(`[rtk-e2e-harness] server up on :${handle.port} (log: ${handle.logFile})`);
    console.log(`[rtk-e2e-harness] proxy upstream hits (hosts only): ${JSON.stringify(Object.fromEntries(handle.proxyCounts))}`);
    const vitestBin = path.join(REPO, "tests/node_modules/.bin/vitest");
    const files = extra.length ? extra : ["unit/rtk.e2e.test.js", "unit/rtk.multi-provider.e2e.test.js"];
    exitCode = await new Promise((resolve) => {
      const child = spawn(vitestBin, ["run", ...files, "--reporter=verbose"], {
        cwd: path.join(REPO, "tests"),
        stdio: "inherit",
        env: {
          ...process.env,
          RUN_E2E: "1",
          RTK_E2E_PORT: String(handle.port),
          RTK_E2E_KEY: handle.apiKey,
          RTK_E2E_LOG: handle.logFile,
          NO_PROXY: "localhost,127.0.0.1,::1",
          no_proxy: "localhost,127.0.0.1,::1",
        },
      });
      child.once("exit", (code) => resolve(code ?? 1));
      child.once("error", () => resolve(1));
    });
    const logText = fs.readFileSync(handle.logFile, "utf8");
    const rtkLines = (logText.match(/\[RTK\] saved /g) || []).length;
    console.log(`[rtk-e2e-harness] vitest exit=${exitCode} [RTK] saved lines in server log=${rtkLines}`);
    console.log(`[rtk-e2e-harness] proxy upstream hits (hosts only): ${JSON.stringify(Object.fromEntries(handle.proxyCounts))}`);
  } finally {
    await handle.close();
    if (keep) console.log(`[rtk-e2e-harness] kept run dir: ${handle.runDir}`);
    else removeRtkE2eRun(handle);
  }
  process.exit(exitCode);
}
