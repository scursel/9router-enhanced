import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Anchored on this module, not process.cwd(): the canonical suite runs from tests/
// (CLAUDE.md), where a cwd-relative src/ path breaks when vitest is started from
// the repo root instead.
const buttonSource = readFileSync(
  fileURLToPath(new URL("../../src/shared/components/Button.js", import.meta.url)),
  "utf8"
);
const globalCss = readFileSync(
  fileURLToPath(new URL("../../src/app/globals.css", import.meta.url)),
  "utf8"
);

// These are source-level tripwires, not behavior tests: Button.js renders JSX, which
// this node-environment suite cannot import (no jsdom/JSX loader configured here).
describe("Button source invariants", () => {
  it("exports a React default export function from Button.js", () => {
    expect(buttonSource).toContain("export default function Button");
  });

  it("leaves the keyboard focus ring to the global chrome rule", () => {
    // v0.6.1 moved the ring out of the component into one globals.css rule for
    // every interactive element; an outline-none utility here would win by
    // specificity and cancel it, so the component must not carry one.
    expect(buttonSource).toContain("lg-btn");
    expect(buttonSource).not.toContain("focus-visible:outline-none");
    expect(globalCss).toContain(':where(a, button, [role="button"], select):focus-visible');
    expect(globalCss).toContain("outline: 2px solid");
  });

  it("marks the async loading state with aria-busy", () => {
    expect(buttonSource).toContain("aria-busy={loading || undefined}");
  });

  it("hides decorative icons from screen readers only when a text label exists", () => {
    expect(buttonSource).toContain('aria-hidden={children ? "true" : undefined}');
  });
});
