import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  trackPendingRequest,
  getActiveProviders,
  getActiveRequests,
  statsEmitter,
} from "@/lib/db/repos/usageRepo.js";

describe("usageRepo pending request tracking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    global._pendingGroups?.clear();
    if (global._pendingRequests) {
      global._pendingRequests.byModel = {};
      global._pendingRequests.byAccount = {};
    }
    if (global._lastErrorProvider) {
      clearTimeout(global._lastErrorProvider.timer);
      global._lastErrorProvider.provider = "";
      global._lastErrorProvider.ts = 0;
    }
  });

  afterEach(() => {
    global._pendingGroups?.clear();
    vi.useRealTimers();
  });

  it("tracks concurrent handles, emits activity on 0->1 and 1->0, and makes finish idempotent", () => {
    const activityEvents = [];
    const onActivity = () => activityEvents.push(getActiveProviders());
    statsEmitter.on("activity", onActivity);

    try {
      const h1 = trackPendingRequest("gpt-5", "codex", "conn-1", true);
      expect(getActiveProviders()).toEqual(["codex"]);
      expect(activityEvents).toEqual([["codex"]]);

      const h2 = trackPendingRequest("gpt-5", "codex", "conn-1", true);
      expect(getActiveProviders()).toEqual(["codex"]);
      expect(activityEvents).toHaveLength(1);

      h1.finish();
      h1.finish(); // idempotent
      expect(getActiveProviders()).toEqual(["codex"]);
      expect(activityEvents).toHaveLength(1);

      h2.finish();
      expect(getActiveProviders()).toEqual([]);
      expect(activityEvents).toEqual([["codex"], []]);
    } finally {
      statsEmitter.off("activity", onActivity);
    }
  });

  it("refreshes the idle timeout when touch() is called", () => {
    const h = trackPendingRequest("gpt-5", "codex", "conn-2", true);
    vi.advanceTimersByTime(10 * 60 * 1000);
    h.touch();
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(getActiveProviders()).toEqual(["codex"]);

    vi.advanceTimersByTime(5 * 60 * 1000 + 10);
    expect(getActiveProviders()).toEqual([]);
  });

  it("records lastErrorProvider on failed finish and clears it after ERROR_HIGHLIGHT_MS", async () => {
    const h = trackPendingRequest("gpt-5", "Codex", "conn-3", true);
    h.finish(true);

    const immediately = await getActiveRequests();
    expect(immediately.errorProvider).toBe("codex");

    vi.advanceTimersByTime(10 * 1000 + 60);
    const later = await getActiveRequests();
    expect(later.errorProvider).toBe("");
  });
});
