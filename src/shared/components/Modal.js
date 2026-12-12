"use client";

import { useEffect, useRef } from "react";
import { cn } from "@/shared/utils/cn";
import Button from "./Button";
import Tooltip from "./Tooltip";

// Shared dialog behavior: Escape, focus trap/restore and scroll lock.
// Ported from upstream ea51fca8; visual chrome stays fork-specific.
// Stacked dialogs (e.g. a confirm over a form modal) share one scroll lock,
// and only the topmost dialog handles Escape/Tab.
const dialogStack = [];
let savedScrollLock = null;

export function useDialogBehavior({ isOpen, onClose, panelRef }) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const panel = panelRef.current;
    const entry = { panel };
    dialogStack.push(entry);
    const previouslyFocused = document.activeElement;

    if (dialogStack.length === 1) {
      const scrollRegion = document.querySelector(".lg-scroll-region, [data-dashboard-scroll-region]");
      savedScrollLock = {
        bodyOverflow: document.body.style.overflow,
        region: scrollRegion,
        regionOverflow: scrollRegion?.style.overflow || "",
      };
      document.body.style.overflow = "hidden";
      document.documentElement.classList.add("lg-scroll-locked");
      if (scrollRegion) scrollRegion.style.overflow = "hidden";
    }

    // Registration order is not stacking order (child effects run first), so
    // derive "above" from the panels: a descendant panel sits above its
    // ancestor; otherwise the later panel in document order paints on top.
    const isAbove = (a, b) => {
      if (!a.panel || !b.panel) return false;
      if (b.panel.contains(a.panel)) return true;
      if (a.panel.contains(b.panel)) return false;
      return !!(a.panel.compareDocumentPosition(b.panel) & 4); // DOCUMENT_POSITION_PRECEDING
    };
    const isTopmost = () => !dialogStack.some((other) => other !== entry && isAbove(other, entry));

    const selector = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const getFocusable = () => Array.from(panel?.querySelectorAll(selector) || [])
      .filter((el) => el.getClientRects().length > 0);

    const focusFirst = () => {
      if (!isTopmost()) return;
      const first = getFocusable()[0];
      if (first) first.focus();
      else panel?.focus();
    };
    const timer = window.setTimeout(focusFirst, 0);

    const handleKeyDown = (event) => {
      if (!isTopmost()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== "Tab") return;

      const items = getFocusable();
      if (!items.length) {
        event.preventDefault();
        panel?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (!panel?.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", handleKeyDown);
      const idx = dialogStack.indexOf(entry);
      if (idx !== -1) dialogStack.splice(idx, 1);
      if (dialogStack.length === 0 && savedScrollLock) {
        document.body.style.overflow = savedScrollLock.bodyOverflow;
        document.documentElement.classList.remove("lg-scroll-locked");
        if (savedScrollLock.region) savedScrollLock.region.style.overflow = savedScrollLock.regionOverflow;
        savedScrollLock = null;
      }
      if (previouslyFocused instanceof HTMLElement) previouslyFocused.focus();
    };
  }, [isOpen, panelRef]);
}

export default function Modal({
  isOpen,
  onClose,
  title,
  children,
  footer,
  size = "md",
  closeOnOverlay = true,
  showTrafficLights = true,
  className,
}) {
  const sizes = {
    sm: "max-w-sm",
    md: "max-w-md",
    lg: "max-w-lg",
    xl: "max-w-xl",
    full: "max-w-4xl",
  };

  const panelRef = useRef(null);
  useDialogBehavior({ isOpen, onClose, panelRef });

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Overlay */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-[2px] fade-in"
        onClick={closeOnOverlay ? onClose : undefined}
      />

      {/* Modal content */}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title || "Dialog"}
        tabIndex={-1}
        className={cn(
          "relative w-full bg-surface",
          "border border-border-subtle",
          "rounded-[14px] shadow-[var(--shadow-elev)]",
          "fade-in",
          sizes[size],
          className
        )}
      >
        {/* Header */}
        {(title || showTrafficLights) && (
          <div className="flex items-center justify-between p-2 border-b border-border-subtle">
            <div className="flex items-center">
              {/* Traffic lights — desktop only */}
              {showTrafficLights && (
                <div className="hidden md:flex items-center gap-2 mr-4 ml-2">
                  <Tooltip text="Close" position="top" color="#FF5F56">
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="Close"
                      title="Close"
                      className="w-4 h-4 rounded-full bg-[#FF5F56] hover:brightness-90 transition-all cursor-pointer flex items-center justify-center group/dot"
                    >
                      <span className="text-[9px] font-bold text-white opacity-0 group-hover/dot:opacity-100 transition-opacity leading-none">✕</span>
                    </button>
                  </Tooltip>
                  <div className="w-4 h-4 rounded-full bg-[#3a3a3a]/20 dark:bg-white/15 cursor-not-allowed" />
                  <div className="w-4 h-4 rounded-full bg-[#3a3a3a]/20 dark:bg-white/15 cursor-not-allowed" />
                </div>
              )}
              {title && (
                <h2 className="text-lg font-semibold text-text-main">{title}</h2>
              )}
            </div>
            {/* X button — mobile only */}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="md:hidden p-1.5 rounded-[10px] text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors"
            >
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
          </div>
        )}

        {/* Body */}
        <div className="p-6 max-h-[calc(85vh-100px)] overflow-y-auto custom-scrollbar">{children}</div>

        {/* Footer */}
        {footer && (
          <div className="flex items-center justify-end gap-3 p-6 border-t border-border-subtle">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title = "Confirm",
  message,
  confirmText = "Confirm",
  cancelText = "Cancel",
  variant = "danger",
  loading = false,
}) {
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {cancelText}
          </Button>
          <Button variant={variant} onClick={onConfirm} loading={loading}>
            {confirmText}
          </Button>
        </>
      }
    >
      <p className="text-text-muted">{message}</p>
    </Modal>
  );
}
