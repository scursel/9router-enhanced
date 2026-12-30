import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("../../cli/hooks/sqliteRuntime.js", import.meta.url));
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function runEnsure(nodeMajor, sqlJsValid) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "9router-sqlite-node-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const log = path.join(root, "npm-calls.log");
  const npm = path.join(bin, process.platform === "win32" ? "npm.cmd" : "npm");
  fs.writeFileSync(npm, process.platform === "win32"
    ? `@echo off\r\necho %* >> "${log}"\r\nexit /b 1\r\n`
    : `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 1\n`);
  fs.chmodSync(npm, 0o755);

  // Isolate DATA_DIR/PATH from Vitest workers: deleting this tree must never
  // invalidate a DB path imported by another test file in the same worker.
  const output = execFileSync(process.execPath, ["-e", `
    const { ensureSqliteRuntime } = require(process.argv[1]);
    const calls = [];
    const result = ensureSqliteRuntime({ silent: true }, {
      nodeMajor: Number(process.argv[2]),
      isSqlJsWasmValid: () => process.argv[3] === "true",
      npmInstall: (pkgs) => { calls.push(pkgs); return false; },
    });
    process.stdout.write(JSON.stringify({ calls, result }));
  `, installer, String(nodeMajor), String(sqlJsValid)], {
    env: {
      ...process.env,
      DATA_DIR: path.join(root, "data"),
      PATH: `${bin}${path.delimiter}${process.env.PATH || ""}`,
    },
    encoding: "utf8",
    timeout: 20000,
  });
  return JSON.parse(output);
}

describe("ensureSqliteRuntime Node major guard", () => {
  it("validates sql.js but never installs better-sqlite3 on Node 24+", () => {
    expect(runEnsure(24, false)).toEqual({
      calls: [["sql.js@1.14.1"]],
      result: { betterSqlite: false, sqlJs: false },
    });
  });

  it("keeps the pinned better-sqlite3 install on Node 22", () => {
    expect(runEnsure(22, true)).toEqual({
      calls: [["better-sqlite3@13.0.3"]],
      result: { betterSqlite: false, sqlJs: true },
    });
  });
});
