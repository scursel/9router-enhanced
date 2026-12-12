// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, beforeAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import { transformWithOxc } from "vite";
import { cleanup, render, screen, fireEvent, act } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { hydrateRoot } from "react-dom/client";

// Behavior regression guard for UsageTable expanded-group persistence.
//
// The component used to load `expanded` from localStorage in a mount effect
// (react-hooks/set-state-in-effect: cascading render) and re-save it from a
// second effect that also fired on mount, transiently overwriting the saved
// preference before the load landed. The fix reads the preference through an
// external store (same pattern LanguageSwitcher uses for the saved locale):
// the server snapshot renders every group collapsed so SSR and the first
// client render match (no hydration mismatch), the client snapshot lazily
// restores the saved groups, and writes happen in the toggle handler.
//
// Real-component note: UsageTable lives under src/app/(...)/, outside the
// vitest oxc JSX transform (vitest.config.js only covers
// src/shared/components/*.js and tests/*.test.js — intentionally untouched
// by this change). ui-usagestats.behavior.test.js works around that by
// replacing UsageTable with a capturing mock double; this file instead
// exercises the production component: the source is precompiled with the
// project's own Vite JSX pipeline plus the repo-root resolver, so JSX,
// @/ aliases, and ESM syntax keep working after refactor — while the test
// file itself stays plain JSX covered by the default transform.
//
// Harness note: inside the precompiled code every import is rewritten to a
// require() resolved from the repo root (react, react-dom, @/, prop-types
// all resolve from root node_modules, exactly as Next does). A bare eval
// would leak module-scope "use client" and ESM syntax; instead the compiled
// CJS is loaded through a data: URL import, which is async — hence the import
// in beforeAll and the `UsageTable` binding assigned before the tests run.
//
// Store note: the external store is keyed by storageKey module-wide (in
// production each table owns its key), so every case uses a fresh key instead
// of relying on cross-test resets.
//
// Coverage: restore-on-mount, mount never clobbers the saved preference,
// toggle persistence, unmount/remount round-trip, keyboard toggle,
// storageKey change, SSR collapsed output, mismatch-free hydration restoring
// the saved groups, and fail-open load/save errors.

const requireRoot = createRequire(`${process.cwd()}/dummy-dep-scan.cjs`);

async function loadRealUsageTable() {
  // Tests always run from tests/ (see tests/vitest.config.js + CLAUDE.md),
  // so the repo root is the parent directory of the working directory.
  const root = `${process.cwd()}/..`;
  const srcPath = `${root}/src/app/(dashboard)/dashboard/usage/components/UsageTable.js`;
  const src = readFileSync(srcPath, "utf8");
  const compiled = await transformWithOxc(src, `UsageTable-behavior-harness.jsx`, {
    jsx: { runtime: "automatic", importSource: "react" },
  });
  if (!compiled?.code) throw new Error("UsageTable JSX transform produced no output");
  let code = compiled.code;
  // The compiled source gets a cache-busting filename, so also verify the
  // transform actually expanded JSX (no leftover element syntax).
  const leftoverJsx = code.split("\n").findIndex((line) => /<[A-Za-z][\w]*[\s/>]/.test(line));
  if (leftoverJsx >= 0) {
    throw new Error(`UsageTable transform left JSX behind (line ${leftoverJsx}): ${code.split("\n")[leftoverJsx]}`);
  }
  // Compiled ESM -> CJS: import X from "spec" / import { a, b } / export default / export { }.
  const requireCall = (spec) => {
    if (spec === "@" || spec.startsWith("@/")) {
      spec = `${root}/src/${spec === "@" ? "" : spec.slice(2)}`;
      if (!/\.[a-z]+$/i.test(spec)) spec += ".js";
    }
    return `require(${JSON.stringify(requireRoot.resolve(spec))})`;
  };
  // Compiled ESM -> CJS: the oxc JSX pass keeps ESM import/export lines, so
  // rewrite them into require()/module.exports. Covered shapes (all the
  // component uses): default + named imports, including the aliased
  // `jsx as _jsx` form the JSX transform itself emits.
  code = code
    .replace(
      /^import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([^}]+)\}\s+from\s+["']([^"']+)["'];?/gm,
      (_, defName, names, spec) => `const ${defName} = ${requireCall(spec)}.default ?? ${requireCall(spec)};\nconst {${names}} = ${requireCall(spec)};`
    )
    .replace(
      /^import\s+([A-Za-z_$][\w$]*)\s+from\s+("[^"]+"|'[^']+');?/gm,
      (_, name, quoted) => `const ${name} = ${requireCall(JSON.parse(quoted))}.default ?? ${requireCall(JSON.parse(quoted))};`
    )
    .replace(
      /^import\s*\{([^}]+)\}\s*from\s+("[^"]+"|'[^']+');?/gm,
      (_, names, quoted) => {
        const decls = names
          .split(",")
          .map((part) => part.trim())
          .filter(Boolean)
          .map((part) => {
            const alias = part.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
            return alias ? `${alias[1]}: ${alias[2]}` : part;
          })
          .join(", ");
        return `const {${decls}} = ${requireCall(JSON.parse(quoted))};`;
      }
    )
  let defaultFunctionName = null;
  code = code
    .replace(/^export\s+default\s+function\s+([A-Za-z_$][\w$]*)/gm, (_, name) => {
      defaultFunctionName = name;
      return `function ${name}`;
    })
    .replace(/^export\s+default\s+/gm, "module.exports.default = ")
    .replace(/^export\s*\{([^}]*)\};?/gm, "Object.assign(module.exports, {$1});");
  // A named `export default function` became a plain declaration above:
  // bind it to module.exports.default (an anonymous assignment would not
  // create the `UsageTable` binding the propTypes assignment below relies on).
  if (defaultFunctionName) {
    code += `\nmodule.exports.default = ${defaultFunctionName};`;
  }
  const harnessModule = { exports: {} };
  // Presentational boundaries: Card is a plain wrapper div and Badge is not
  // rendered by UsageTable at all. Stubbing them keeps the harness focused
  // on the real component's persistence logic (the seams the ui-* behavior
  // tests mock elsewhere) instead of pulling Card's own JSX chain in.
  const CardStub = ({ children, className }) => <div className={className}>{children}</div>;
  const BadgeStub = () => null;
  const requireShim = (spec) => {
    if (spec.endsWith("/components/Card.js")) return { default: CardStub };
    if (spec.endsWith("/components/Badge.js")) return { default: BadgeStub };
    return requireRoot(spec);
  };
  try {
    // node:vm parses outside the jsdom realm (the jsdom global eval/Function
    // rejects some host-realm compiled output with a bare
    // "Unexpected token '<'"), and the compiled code is plain JS by now.
    const wrapped = `(function(require, module, exports) {\n${code}\n})`;
    const factory = new vm.Script(wrapped, { filename: "UsageTable-behavior-harness.cjs" }).runInThisContext();
    factory(requireShim, harnessModule, harnessModule.exports);
  } catch (compileError) {
    throw new Error(`UsageTable harness load failed: ${compileError.message}`);
  }
  return harnessModule.exports.default;
}

let UsageTable;

beforeAll(async () => {
  UsageTable = await loadRealUsageTable();
});

const GROUPED = [
  {
    groupKey: "group-a",
    summary: { pending: 0, promptTokens: 10, cachedTokens: 1, completionTokens: 5, totalTokens: 16 },
    items: [
      { key: "a1", detail: "DETAIL-A1", promptTokens: 10, cachedTokens: 1, completionTokens: 5, totalTokens: 16 },
    ],
  },
  {
    groupKey: "group-b",
    summary: { pending: 0, promptTokens: 20, cachedTokens: 0, completionTokens: 7, totalTokens: 27 },
    items: [
      { key: "b1", detail: "DETAIL-B1", promptTokens: 20, cachedTokens: 0, completionTokens: 7, totalTokens: 27 },
    ],
  },
];

function makeElement(storageKey, overrides = {}) {
  return (
    <UsageTable
      title="Usage"
      columns={[{ field: "model", label: "Model" }]}
      groupedData={GROUPED}
      tableType="model"
      sortBy="requests"
      sortOrder="desc"
      onToggleSort={() => {}}
      viewMode="tokens"
      storageKey={storageKey}
      renderDetailCells={(item) => <td>{item.detail}</td>}
      renderSummaryCells={() => <td>summary-extra</td>}
      emptyMessage="No usage"
      {...overrides}
    />
  );
}

function summaryRow(groupKey) {
  return screen.getByText(groupKey).closest("tr");
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("UsageTable expanded persistence (behavior)", () => {
  it("restores the groups saved in localStorage on mount without rewriting them", () => {
    const key = "test-usage-expanded-restore";
    window.localStorage.setItem(key, JSON.stringify(["group-a"]));

    render(makeElement(key));

    expect(screen.getByText("DETAIL-A1")).toBeTruthy();
    expect(screen.queryByText("DETAIL-B1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("true");
    expect(summaryRow("group-b").getAttribute("aria-expanded")).toBe("false");
    // Mount must not clobber the saved preference (the old save effect fired
    // on mount with the initial empty set before the load effect landed).
    expect(window.localStorage.getItem(key)).toBe(JSON.stringify(["group-a"]));
  });

  it("starts collapsed when nothing is saved and persists every toggle", () => {
    const key = "test-usage-expanded-toggle";
    render(makeElement(key));

    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(summaryRow("group-a"));
    expect(screen.getByText("DETAIL-A1")).toBeTruthy();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("true");
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(["group-a"]);

    fireEvent.click(summaryRow("group-a"));
    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("false");
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual([]);
  });

  it("keeps the expanded choice across unmount/remount (write + read round-trip)", () => {
    const key = "test-usage-expanded-roundtrip";
    const first = render(makeElement(key));
    fireEvent.click(summaryRow("group-b"));
    expect(screen.getByText("DETAIL-B1")).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(["group-b"]);

    first.unmount();
    render(makeElement(key));

    expect(screen.getByText("DETAIL-B1")).toBeTruthy();
    expect(summaryRow("group-b").getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("DETAIL-A1")).toBeNull();
  });

  it("toggles from the keyboard and persists the change", () => {
    const key = "test-usage-expanded-keyboard";
    render(makeElement(key));
    const row = summaryRow("group-a");
    row.focus();
    expect(document.activeElement).toBe(row);

    fireEvent.keyDown(row, { key: "Enter" });

    expect(screen.getByText("DETAIL-A1")).toBeTruthy();
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(["group-a"]);
  });

  it("loads the new key's saved groups when storageKey changes", () => {
    const key = "test-usage-expanded-key-a";
    const key2 = "test-usage-expanded-key-b";
    window.localStorage.setItem(key, JSON.stringify(["group-a"]));
    window.localStorage.setItem(key2, JSON.stringify(["group-b"]));

    const { rerender } = render(makeElement(key));
    expect(screen.getByText("DETAIL-A1")).toBeTruthy();

    rerender(makeElement(key2));

    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(screen.getByText("DETAIL-B1")).toBeTruthy();
    expect(summaryRow("group-b").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("UsageTable SSR + hydration (behavior)", () => {
  it("server-renders collapsed, does not touch storage, and hydrates mismatch-free into the saved state", () => {
    const key = "test-usage-expanded-ssr";
    window.localStorage.setItem(key, JSON.stringify(["group-a"]));
    const element = makeElement(key);

    // SSR: the server snapshot must render the collapsed table (the only
    // markup hydration can match) and must not read/write localStorage.
    const html = renderToString(element);
    expect(html).not.toContain("DETAIL-A1");
    expect(html).toContain('aria-expanded="false"');
    expect(window.localStorage.getItem(key)).toBe(JSON.stringify(["group-a"]));

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);

    const recoverable = [];
    const consoleErrors = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      consoleErrors.push(args.map(String).join(" "));
    });

    let root;
    act(() => {
      root = hydrateRoot(container, element, {
        onRecoverableError: (error) => recoverable.push(error),
      });
    });

    try {
      const hydrationErrors = [
        ...recoverable.map((error) => String(error?.message ?? error)),
        ...consoleErrors,
      ].filter((message) => /hydrat|did not match/i.test(message));
      expect(hydrationErrors).toEqual([]);

      // After hydration the saved preference is restored.
      expect(screen.getByText("DETAIL-A1")).toBeTruthy();
      expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("true");
      expect(screen.queryByText("DETAIL-B1")).toBeNull();
    } finally {
      errorSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
    }
  });
});

describe("UsageTable persistence failure handling (behavior)", () => {
  it("fails open on malformed saved JSON: renders collapsed and logs the load error", () => {
    const key = "test-usage-expanded-malformed";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    window.localStorage.setItem(key, "not-json{");

    render(makeElement(key));

    expect(screen.getByTitle("group-a")).toBeTruthy();
    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("false");
    expect(errorSpy).toHaveBeenCalledWith(`Failed to load ${key}:`, expect.any(Error));
  });

  it("fails open when saving throws: the toggle still applies and the save error is logged", () => {
    const key = "test-usage-expanded-save-error";
    render(makeElement(key));
    expect(screen.queryByText("DETAIL-A1")).toBeNull();

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });

    fireEvent.click(summaryRow("group-a"));

    expect(screen.getByText("DETAIL-A1")).toBeTruthy();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("true");
    expect(errorSpy).toHaveBeenCalledWith(`Failed to save ${key}:`, expect.any(Error));
  });

  it("toggles expand and collapse from memory when storage is fully blocked (getItem + setItem throw)", () => {
    const key = "test-usage-expanded-storage-denied";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const denied = () => {
      throw new Error("SecurityError: storage denied");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);

    render(makeElement(key));
    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(summaryRow("group-a"));
    expect(screen.getByText("DETAIL-A1")).toBeTruthy();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(summaryRow("group-a"));
    expect(screen.queryByText("DETAIL-A1")).toBeNull();
    expect(summaryRow("group-a").getAttribute("aria-expanded")).toBe("false");
    expect(errorSpy).toHaveBeenCalledWith(`Failed to save ${key}:`, expect.any(Error));
  });
});
