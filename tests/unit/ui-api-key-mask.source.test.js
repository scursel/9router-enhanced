import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

// Source tripwires for the dashboard picker (JSX under src/app is outside the
// vitest oxc include list, same convention as api-key-visibility-guidance).
describe("ApiKeySelect masked picker (source)", () => {
  const root = new URL("../../", import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), "utf8");
  const picker = read("src/app/(dashboard)/dashboard/cli-tools/components/ApiKeySelect.js");

  it("renders masked labels, never the raw key as option text", () => {
    expect(picker).toContain("maskApiKey(key.key)");
    expect(picker).toContain("maskApiKey(preset.key)");
    expect(picker).not.toContain("{key.key}</option>");
    expect(picker).not.toContain("label: k.key");
  });

  it("never renders a saved-preset name that equals the key itself", () => {
    expect(picker).toContain("preset.name !== preset.key");
    expect(picker).toContain("selected.name !== value");
  });

  it("keeps the custom-key field masked by default with a show/hide toggle", () => {
    expect(picker).toContain('type={showDraft ? "text" : "password"}');
    expect(picker).toContain('aria-label={showDraft ? "Hide custom API key" : "Show custom API key"}');
  });

  it("preserves fork behavior: cloud no-keys hint and save-as-preset", () => {
    expect(picker).toContain("No API keys - Create one in Keys page");
    expect(picker).toContain("sk_9router (default)");
    expect(picker).toContain("Save preset");
    expect(picker).toContain("upsertKeyPreset(draft)");
  });

  it("masks the remaining raw-key option labels in cli-tool cards", () => {
    const antigravity = read("src/app/(dashboard)/dashboard/cli-tools/components/AntigravityToolCard.js");
    expect(antigravity).not.toContain("{key.key}</option>");
    expect(antigravity).toContain("maskApiKey(key.key)");
    const mitm = read("src/app/(dashboard)/dashboard/cli-tools/components/MitmServerCard.js");
    expect(mitm).not.toContain("key.name || key.key");
    expect(mitm).toContain("key.name || maskApiKey(key.key)");
  });
});
