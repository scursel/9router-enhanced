// Regression guards for the audit of everything OUTSIDE src/ + open-sse/
// (CI, Docker, scripts, root/CLI config). Each case pins a confirmed defect
// found vs upstream 17427458: vulnerable dependency ranges, a hardcoded
// gateway key in a live-test script, an unvalidated --port interpolated
// into a remote bash script, a crashing secret-guard on missing paths,
// the Tests workflow not pinning TZ=UTC, build-context patterns that let
// machine state slip through silently, and a .gitignore exception that
// would expose local-only docs/orchestration notes as committable.
import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../../scripts/deploy-remote.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

describe("deploy-remote --port validation", () => {
  it("accepts a normal port and normalizes it", () => {
    expect(parseArgs(["host", "--port", "20128"], {}).port).toBe("20128");
    expect(parseArgs(["host"], { NINE_ROUTER_PORT: "8080" }).port).toBe("8080");
  });

  it("rejects ports that would corrupt/inject the remote bash script", () => {
    for (const bad of ["20128; id", "20128$(id)", "abc", "0", "65536", "-1", ""]) {
      expect(() => parseArgs(["host", "--port", bad], {})).toThrow(/invalid port/);
    }
    expect(() => parseArgs(["host"], { NINE_ROUTER_PORT: "x; rm -rf /" })).toThrow(/invalid port/);
  });
});

describe("check-no-secrets missing path", () => {
  it("exits 2 with a clean message instead of a stack trace", () => {
    let err = null;
    try {
      execFileSync("node", ["scripts/check-no-secrets.mjs", "definitely-not-a-real-path-xyz"], {
        // fileURLToPath, not .pathname: a checkout path with a space would stay
        // percent-encoded ("projetos%20coding") and execFileSync would fail with ENOENT.
        cwd: fileURLToPath(new URL("../..", import.meta.url)),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err.status).toBe(2);
    expect(String(err.stderr)).toContain("path not found");
    expect(String(err.stderr)).not.toMatch(/\n\s+at\s/);
  });
});

describe("no hardcoded gateway key in scripts", () => {
  it("test-combo-autoswitch requires API_KEY from the environment", () => {
    const src = read("scripts/test-combo-autoswitch.mjs");
    expect(src).not.toMatch(/\bsk-[A-Za-z0-9-]{16,}/);
    expect(src).toContain("process.env.API_KEY");
  });
});

describe("patched dependency ranges (upstream 63fffba8 CVE set)", () => {
  it("root package.json carries the fixed versions/overrides", () => {
    const pkg = JSON.parse(read("package.json"));
    // Upstream 0e31eea27 moved the patched floor to ^1.4.5; the guard tracks
    // the upstream patched range.
    expect(pkg.dependencies["node-forge"]).toBe("^1.4.5");
    expect(pkg.optionalDependencies.ws).toBe("^8.23.2");
    expect(pkg.devDependencies["wreq-js"]).toBe("^3.3.0");
    expect(pkg.overrides["dompurify"]).toBe("^3.5.1");
    expect(pkg.overrides["cross-spawn"]).toBe("^7.1.2");
    expect(pkg.overrides["@typescript-eslint/typescript-estree"].minimatch).toBe("^11.0.12");
  });

  it("cli/package.json carries the fixed versions", () => {
    const pkg = JSON.parse(read("cli/package.json"));
    expect(pkg.dependencies["node-forge"]).toBe("^1.4.5");
    expect(pkg.overrides.minimatch).toBe("^11.0.12");
    // Fork guard preserved: still publishes under the official name only
    // through scripts/publish-guard.mjs.
    expect(pkg.scripts.prepublishOnly).toContain("publish-guard");
  });
});

describe("CI workflows", () => {
  it("Tests workflow pins TZ=UTC and current actions", () => {
    const yml = read(".github/workflows/tests.yml");
    expect(yml).toMatch(/TZ:\s*UTC/);
    expect(yml).toContain("actions/checkout@v7");
    expect(yml).toContain("actions/setup-node@v7");
    expect(yml).not.toContain("actions/checkout@v4");
  });

  it("secret-scan and tray workflows use current actions + .nvmrc", () => {
    for (const wf of [".github/workflows/secret-scan.yml", ".github/workflows/tray-binaries.yml"]) {
      const yml = read(wf);
      expect(yml).toContain("actions/checkout@v7");
      expect(yml).toContain("actions/setup-node@v7");
      expect(yml).toContain("node-version-file: .nvmrc");
    }
  });
});

describe("ignore files keep machine state out and tracked docs in", () => {
  it(".dockerignore excludes pack/state artifacts from the build context", () => {
    const ignore = read(".dockerignore");
    for (const pat of [".commandcode", "*.tgz", "**/jwt-secret", "**/*.sqlite", "cli/.build-home"]) {
      expect(ignore).toContain(pat);
    }
  });

  it(".gitignore keeps local orchestration docs ignored (no un-ignore exceptions)", () => {
    const ignore = read(".gitignore");
    // docs/* stays ignored and orchestration notes remain local-only files:
    // an un-ignore exception would surface them as committable (and the
    // secret guard would then scan/tag them). Tracked docs under
    // docs/orchestration/ are unaffected — gitignore never untracks.
    expect(ignore).toContain("docs/*");
    expect(ignore).not.toContain("!docs/orchestration/");
    expect(ignore).not.toContain("!docs/orchestration/*.md");
    expect(ignore).toContain("!docs/images/*.png");
    expect(ignore).toContain("!docs/CODEX_STT.md");
  });
});

describe("docker-compose image override", () => {
  it("defaults to the official image but allows NINEROUTER_IMAGE", () => {
    const compose = read("docker-compose.yml");
    expect(compose).toContain("${NINEROUTER_IMAGE:-decolua/9router:latest}");
  });
});
