import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Tripwires for the interface dependency + lint audit:
// - dompurify is imported by ChangelogModal, so it must be a DIRECT
//   dependency (it previously arrived only transitively via monaco-editor,
//   pinned by the overrides entry). Same resolved version, no alien upgrade.
// - the lint fixes in the altered UI files must stay in their safe shapes:
//   loading derived instead of synchronous effect setState, external-store
//   reads for window/localStorage values, and no eslint-disable anywhere.
describe("dompurify direct dependency (source)", () => {
  const root = new URL("../../", import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));

  it("declares dompurify directly at the already-resolved range", () => {
    expect(pkg.dependencies.dompurify).toBe("^3.5.1");
    expect(pkg.overrides.dompurify).toBe("^3.5.1");
    // Lockfiles are not versioned, so a fresh install may resolve any release
    // inside the declared caret range; require same major and >= minimum.
    const declared = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(pkg.dependencies.dompurify);
    const installed = /^(\d+)\.(\d+)\.(\d+)/.exec(lock.packages["node_modules/dompurify"].version);
    expect(installed, "installed dompurify version must be valid semver").not.toBeNull();
    const have = installed.slice(1).map(Number);
    const need = declared.slice(1).map(Number);
    expect(have[0]).toBe(need[0]);
    const cmp = have.findIndex((v, i) => v !== need[i]);
    expect(cmp === -1 ? 0 : have[cmp] - need[cmp]).toBeGreaterThanOrEqual(0);
  });

  it("keeps the lockfile root in sync with package.json (no drift)", () => {
    expect(lock.packages[""].dependencies).toMatchObject(pkg.dependencies);
    expect(lock.packages[""].devDependencies).toMatchObject(pkg.devDependencies);
    expect(lock.packages[""].optionalDependencies).toMatchObject(pkg.optionalDependencies);
  });

  it("sanitizes remote changelog HTML before injecting it", () => {
    const modal = read("src/shared/components/ChangelogModal.js");
    expect(modal).toContain('import("dompurify")');
    expect(modal).toContain("DOMPurify.sanitize(marked.parse(md))");
    expect(modal.indexOf("DOMPurify.sanitize")).toBeLessThan(modal.indexOf("dangerouslySetInnerHTML"));
  });
});

describe("altered UI lint-fix shapes (source)", () => {
  const root = new URL("../../", import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), "utf8");

  it("derives loading instead of setState synchronously in fetch effects", () => {
    for (const rel of [
      "src/shared/components/ChangelogModal.js",
      "src/shared/components/DonateModal.js",
      "src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js",
    ]) {
      const src = read(rel);
      expect(src, rel).not.toContain("set-state-in-effect");
      expect(src, rel).not.toContain("eslint-disable");
    }
    for (const rel of ["src/shared/components/ChangelogModal.js", "src/shared/components/DonateModal.js"]) {
      const src = read(rel);
      expect(src, rel).toContain("const loading = isOpen &&");
      expect(src, rel).not.toContain("setLoading(");
      expect(src, rel).not.toContain('setError("");\n    fetch');
    }
  });

  it("reads the preferred locale through useSyncExternalStore", () => {
    const src = read("src/shared/components/LanguageSwitcher.js");
    expect(src).toContain("useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getServerLocaleSnapshot)");
    expect(src).not.toContain("setLocale(getPreferredLocale())");
    expect(src).toContain("window.dispatchEvent(new Event(LOCALE_CHANGE_EVENT))");
  });

  it("reads location-derived endpoint values through useSyncExternalStore", () => {
    const src = read("src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js");
    expect(src).toContain("useSyncExternalStore(emptySubscribe, getIsRemoteHost, getServerIsRemoteHost)");
    expect(src).toContain("useSyncExternalStore(emptySubscribe, getBaseUrl, getServerBaseUrl)");
    expect(src).not.toContain("setIsRemoteHost(");
    expect(src).not.toContain("setBaseUrl(");
  });

  it("keeps PricingModal fetch inside promise callbacks with a reopen reset", () => {
    const src = read("src/shared/components/PricingModal.js");
    expect(src).toContain("const [prevIsOpen, setPrevIsOpen] = useState(isOpen);");
    expect(src).toContain('fetch("/api/pricing")');
    expect(src).not.toContain("loadPricing()");
    expect(src).not.toContain("setLoading(true);\n    try");
  });

  it("keeps Antigravity expand loads after their declarations", () => {
    const src = read("src/app/(dashboard)/dashboard/cli-tools/components/AntigravityToolCard.js");
    expect(src).toContain("const fetchStatus = useCallback(async () => {");
    expect(src).toContain("if (!statusRef.current) fetchStatus();");
    expect(src.indexOf("const fetchStatus = useCallback")).toBeLessThan(
      src.indexOf("if (!statusRef.current) fetchStatus();"),
    );
  });

  it("uses no eslint-disable in any altered interface file", () => {
    const files = [
      "src/shared/components/ChangelogModal.js",
      "src/shared/components/DonateModal.js",
      "src/shared/components/Drawer.js",
      "src/shared/components/Input.js",
      "src/shared/components/LanguageSwitcher.js",
      "src/shared/components/Modal.js",
      "src/shared/components/NineRemotePromoModal.js",
      "src/shared/components/PricingModal.js",
      "src/shared/components/layouts/DashboardLayout.js",
      "src/shared/utils/bulkAdd.js",
      "src/shared/utils/maskApiKey.js",
      "src/app/(dashboard)/dashboard/cli-tools/components/AntigravityToolCard.js",
      "src/app/(dashboard)/dashboard/cli-tools/components/ApiKeySelect.js",
      "src/app/(dashboard)/dashboard/cli-tools/components/MitmServerCard.js",
      "src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js",
      "src/app/(dashboard)/dashboard/providers/[id]/AddApiKeyModal.js",
      "src/app/(dashboard)/dashboard/usage/components/ProviderLimits/index.js",
    ];
    for (const rel of files) {
      expect(read(rel), rel).not.toContain("eslint-disable");
    }
  });
});
