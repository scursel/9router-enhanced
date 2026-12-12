// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { cleanup, render, screen, act } from "@testing-library/react";
import LanguageSwitcher from "@/shared/components/LanguageSwitcher.js";

const STORAGE_KEY = "9router.locale";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

// The trigger label must reflect the stored locale (read through the
// useSyncExternalStore snapshot, not a mount-effect setState), and a later
// store change must re-render without remounting.
describe("LanguageSwitcher external-store locale", () => {
  it("shows the stored locale on the trigger", () => {
    window.localStorage.setItem(STORAGE_KEY, "pt-BR");
    render(<LanguageSwitcher />);
    expect(screen.getByText("Português (Brasil)")).toBeTruthy();
    expect(screen.getByText("🇧🇷")).toBeTruthy();
  });

  it("falls back to English when nothing is stored", () => {
    render(<LanguageSwitcher />);
    expect(screen.getByText("English")).toBeTruthy();
  });

  it("updates when the stored locale changes and the store notifies", async () => {
    render(<LanguageSwitcher />);
    expect(screen.getByText("English")).toBeTruthy();

    window.localStorage.setItem(STORAGE_KEY, "ja");
    await act(async () => {
      window.dispatchEvent(new Event("9router-locale-change"));
    });

    expect(screen.getByText("日本語")).toBeTruthy();
  });
});
