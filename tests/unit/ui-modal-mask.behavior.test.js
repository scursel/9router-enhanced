// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createPortal } from "react-dom";
import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import Modal from "@/shared/components/Modal.js";
import Drawer from "@/shared/components/Drawer.js";
import { maskApiKey } from "@/shared/utils/maskApiKey.js";

afterEach(() => {
  cleanup();
  document.body.style.overflow = "";
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("maskApiKey (upstream ea51fca8 masking)", () => {
  it("returns empty for missing keys", () => {
    expect(maskApiKey("")).toBe("");
    expect(maskApiKey(null)).toBe("");
    expect(maskApiKey(undefined)).toBe("");
  });

  it("fully hides short keys (<= 12 chars)", () => {
    expect(maskApiKey("sk-123456789")).toBe("••••");
    expect(maskApiKey("sk-12345678")).toBe("••••");
  });

  it("shows only the first 6 and last 4 of long keys, never the middle", () => {
    const key = "sk-secret-middle-part-1234";
    const masked = maskApiKey(key);
    expect(masked).toBe("sk-sec…1234");
    expect(masked).not.toContain("secret");
    expect(masked).not.toContain("middle");
  });
});

describe("Modal dialog behavior (focus trap / restore / Escape / scroll lock)", () => {
  it("renders an accessible dialog and locks body scroll while open", async () => {
    render(
      <Modal isOpen onClose={() => {}} title="Settings">
        <p>Body</p>
      </Modal>,
    );
    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.body.style.overflow).toBe("hidden");
  });

  it("moves focus into the panel on open and restores it on close", async () => {
    render(<button type="button">outside</button>);
    const outside = screen.getByRole("button", { name: "outside" });
    outside.focus();
    expect(document.activeElement).toBe(outside);

    const { unmount } = render(
      <Modal isOpen onClose={() => {}} title="Settings">
        <p>Body</p>
      </Modal>,
    );
    await tick();
    // jsdom reports no client rects, so the trap falls back to the panel itself.
    expect(document.activeElement).toBe(screen.getByRole("dialog"));

    unmount();
    expect(document.activeElement).toBe(outside);
    expect(document.body.style.overflow).toBe("");
  });

  it("closes on Escape via useDialogBehavior", async () => {
    const onClose = vi.fn();
    render(
      <Modal isOpen onClose={onClose} title="Settings">
        <p>Body</p>
      </Modal>,
    );
    await tick();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not close or lock scroll when closed", () => {
    const onClose = vi.fn();
    render(
      <Modal isOpen={false} onClose={onClose} title="Settings">
        <p>Body</p>
      </Modal>,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.style.overflow).not.toBe("hidden");
  });
});

describe("stacked dialogs (shared scroll lock, topmost-only Escape)", () => {
  function Stack({ outerOpen = true, innerOpen = true, onOuter = () => {}, onInner = () => {} }) {
    return (
      <Modal isOpen={outerOpen} onClose={onOuter} title="Outer">
        <p>outer</p>
        <Modal isOpen={innerOpen} onClose={onInner} title="Inner">
          <p>inner</p>
        </Modal>
      </Modal>
    );
  }

  it("Escape closes only the topmost dialog", async () => {
    const onOuter = vi.fn();
    const onInner = vi.fn();
    render(<Stack onOuter={onOuter} onInner={onInner} />);
    await tick();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onInner).toHaveBeenCalledTimes(1);
    expect(onOuter).not.toHaveBeenCalled();
  });

  it("closing the inner dialog keeps scroll locked until the outer closes", async () => {
    const { rerender } = render(<Stack />);
    await tick();
    expect(document.body.style.overflow).toBe("hidden");
    rerender(<Stack innerOpen={false} />);
    expect(document.body.style.overflow).toBe("hidden");
    rerender(<Stack innerOpen={false} outerOpen={false} />);
    expect(document.body.style.overflow).toBe("");
  });

  it("restores scroll when stacked dialogs close together", async () => {
    const { rerender } = render(<Stack />);
    await tick();
    rerender(<Stack innerOpen={false} outerOpen={false} />);
    expect(document.body.style.overflow).toBe("");
  });

  it("portaled sibling stacked modals: Escape closes only the later sibling in document order", async () => {
    const onFirst = vi.fn();
    const onSecond = vi.fn();
    render(
      <>
        {createPortal(
          <Modal isOpen onClose={onFirst} title="First">
            <p>first</p>
          </Modal>,
          document.body,
        )}
        {createPortal(
          <Modal isOpen onClose={onSecond} title="Second">
            <p>second</p>
          </Modal>,
          document.body,
        )}
      </>,
    );
    await tick();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onSecond).toHaveBeenCalledTimes(1);
    expect(onFirst).not.toHaveBeenCalled();
  });

  it("inert modal ignores Escape", async () => {
    const onClose = vi.fn();
    render(
      <Modal isOpen inert onClose={onClose} title="Inert">
        <p>inert</p>
      </Modal>,
    );
    await tick();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("maskApiKey tolerates non-string values", () => {
    expect(maskApiKey(42)).toBe("");
    expect(maskApiKey({})).toBe("");
  });
});

describe("Drawer dialog behavior", () => {
  it("renders role=dialog and closes on Escape", async () => {
    const onClose = vi.fn();
    render(
      <Drawer isOpen onClose={onClose} title="Panel">
        <p>Content</p>
      </Drawer>,
    );
    expect(screen.getByRole("dialog", { name: "Panel" })).toBeTruthy();
    await tick();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
