// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor } from "@testing-library/react";

// Isolated behavior test for UsageStats (src/shared/components — inside the
// vitest oxc transform, unlike UsageTable under src/app). Everything with a
// real service or a JSX file outside the transform is mocked at the module
// boundary:
//   - fetch/EventSource: stubbed globals serving a fixed in-memory payload
//     (no server, no credentials, no network).
//   - UsageTable: replaced by a capturing double that records the props
//     UsageStats hands it and renders the callback cells verbatim inside a
//     plain <table>, so the cell contract (padding, title, labels) is
//     behavior, not string-matching. The real UsageTable layout/a11y is
//     guarded by ui-usagetable.source.test.js.
//   - OverviewCards / next/dynamic charts / useComboStats: null doubles.
//   - next/navigation: in-memory params + router spy.
//
// jsdom has no layout engine, so a true 360px overflow measurement is not
// attempted here; width fitting is proven by the table-fixed/colgroup source
// guard plus the title-on-truncated-cell contract asserted below.
const captured = vi.hoisted(() => ({ props: null }));

vi.mock("@/app/(dashboard)/dashboard/usage/components/UsageTable", async () => {
  const { jsx } = await import("react/jsx-runtime");
  function MockUsageTable(props) {
    captured.props = props;
    const group = props.groupedData?.[0];
    return jsx("table", {
      "data-testid": "usage-table",
      children: [
        jsx("thead", {
          children: jsx("tr", {
            children: props.columns.map((c) => jsx("th", { children: c.label }, c.field)),
          }),
        }),
        jsx("tbody", {
          children: group
            ? [
                jsx("tr", { children: [props.renderSummaryCells(group), jsx("td", { children: "summary-values" })] }, "summary"),
                ...group.items.map((item) =>
                  jsx("tr", { key: item.key, children: [props.renderDetailCells(item), jsx("td", { children: "detail-values" })] })
                ),
              ]
            : jsx("tr", { children: jsx("td", { colSpan: 99, children: props.emptyMessage }) }),
        }),
      ],
    });
  }
  return {
    default: MockUsageTable,
    fmt: (n) => String(n || 0),
    fmtTime: (iso) => (iso ? "2d ago" : "Never"),
  };
});

vi.mock("@/app/(dashboard)/dashboard/usage/components/OverviewCards", () => ({
  default: () => null,
}));

vi.mock("@/app/(dashboard)/dashboard/combos/components/useComboStats.js", () => ({
  useComboStats: () => ({ data: null }),
}));

vi.mock("next/dynamic", () => ({
  default: () => () => null,
}));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn() }),
}));

import UsageStats from "@/shared/components/UsageStats.js";

const LONG_MODEL = "very-long-model-name-for-truncation-check-2026-xl";
const LONG_ACCOUNT = "account-with-a-very-long-name-for-truncation@example.com";
const LONG_COMBO = "long-combo-name-for-truncation-check";
const LONG_ENDPOINT = "/v1/chat/completions/very/long/endpoint/path/for/truncation";
const MASKED_KEY = "test-masked-key-value-1234567890abcd";

const FAKE_STATS = {
  byModel: {
    k1: {
      rawModel: LONG_MODEL, provider: "prov", requests: 5,
      promptTokens: 100, completionTokens: 50, cachedTokens: 10,
      totalTokens: 150, cost: 1.2, lastUsed: "2026-12-01T00:00:00.000Z",
    },
  },
  byAccount: {
    a1: {
      accountName: LONG_ACCOUNT, connectionId: "abcd1234efgh",
      rawModel: LONG_MODEL, provider: "prov", requests: 3,
      promptTokens: 60, completionTokens: 30, cachedTokens: 0,
      totalTokens: 90, cost: 0.7, lastUsed: "2026-12-01T00:00:00.000Z",
    },
  },
  byApiKey: {
    key1: {
      keyName: "My Key", apiKeyMasked: MASKED_KEY,
      rawModel: LONG_MODEL, provider: "prov", requests: 2,
      promptTokens: 40, completionTokens: 20, cachedTokens: 0,
      totalTokens: 60, cost: 0.4, lastUsed: "2026-12-01T00:00:00.000Z",
    },
  },
  byEndpoint: {
    e1: {
      endpoint: LONG_ENDPOINT,
      rawModel: LONG_MODEL, provider: "prov", requests: 4,
      promptTokens: 80, completionTokens: 40, cachedTokens: 5,
      totalTokens: 120, cost: 0.9, lastUsed: "2026-12-01T00:00:00.000Z",
    },
  },
  pending: { byModel: {}, byAccount: {} },
  activeRequests: [],
  recentRequests: [],
  errorProvider: "",
};

function stubNetwork() {
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const u = String(url);
    if (u.includes("/api/usage/stats")) return { ok: true, json: async () => FAKE_STATS };
    if (u.includes("/api/combos")) {
      return { ok: true, json: async () => [{ name: LONG_COMBO, models: [`prov/${LONG_MODEL}`] }] };
    }
    if (u.includes("/api/providers")) return { ok: true, json: async () => ({ connections: [] }) };
    if (u.includes("/api/provider-nodes")) return { ok: true, json: async () => ({ nodes: [] }) };
    return { ok: false, json: async () => null };
  }));
  vi.stubGlobal("EventSource", class {
    addEventListener() {}
    close() {}
  });
}

async function renderStats(props = {}) {
  const setPeriod = vi.fn();
  const utils = render(<UsageStats period="today" setPeriod={setPeriod} {...props} />);
  await screen.findByTestId("usage-table");
  return { ...utils, setPeriod };
}

function columnLabels() {
  return captured.props.columns.map((c) => c.label);
}

function switchView(value) {
  const select = screen.getByLabelText("Usage table grouping");
  fireEvent.change(select, { target: { value } });
  return select;
}

beforeEach(() => {
  captured.props = null;
  stubNetwork();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UsageStats table contract (behavior, isolated)", () => {
  it("hands UsageTable the short 'Last' label and compact cells; long model names keep a title", async () => {
    await renderStats();

    expect(columnLabels()).toContain("Last");
    expect(columnLabels()).not.toContain("Last Used");

    // Summary and detail request cells both render "5": every match must use
    // the compact padding from 2e06cddc, not the old px-6 py-3.
    const requestCells = screen.getAllByText("5");
    expect(requestCells.length).toBeGreaterThan(0);
    for (const cell of requestCells) {
      expect(cell.className).toContain("px-3");
      expect(cell.className).toContain("py-2.5");
      expect(cell.className).not.toContain("px-6");
    }

    // Detail cell: under UsageTable's table-fixed + [&_td]:truncate this text
    // may be clipped at 360px, so the full value must ride along as title.
    const modelCell = screen.getByText(LONG_MODEL);
    expect(modelCell.tagName).toBe("TD");
    expect(modelCell.getAttribute("title")).toBe(LONG_MODEL);
    expect(modelCell.className).toContain("px-3");
    expect(modelCell.className).not.toContain("px-6");
  });

  it("account view: account and model cells both carry titles", async () => {
    await renderStats();
    switchView("account");

    await waitFor(() => expect(screen.getByText(LONG_ACCOUNT)).toBeTruthy());
    const accountCell = screen.getByText(LONG_ACCOUNT);
    expect(accountCell.getAttribute("title")).toBe(LONG_ACCOUNT);
    expect(accountCell.className).toContain("px-3");
    expect(screen.getByText(LONG_MODEL).getAttribute("title")).toBe(LONG_MODEL);
    expect(columnLabels()).toContain("Last");
    expect(columnLabels()).not.toContain("Last Used");
  });

  it("apiKey view: masked key and model cells both carry titles", async () => {
    await renderStats();
    switchView("apiKey");

    await waitFor(() => expect(screen.getByText(MASKED_KEY)).toBeTruthy());
    expect(screen.getByText(MASKED_KEY).getAttribute("title")).toBe(MASKED_KEY);
    expect(screen.getByText(LONG_MODEL).getAttribute("title")).toBe(LONG_MODEL);
  });

  it("endpoint view: endpoint and model cells both carry titles", async () => {
    await renderStats();
    switchView("endpoint");

    await waitFor(() => expect(screen.getByText(LONG_ENDPOINT)).toBeTruthy());
    expect(screen.getByText(LONG_ENDPOINT).getAttribute("title")).toBe(LONG_ENDPOINT);
    expect(screen.getByText(LONG_MODEL).getAttribute("title")).toBe(LONG_MODEL);
  });

  it("preserves the fork-only provider view with titled model cells", async () => {
    await renderStats();
    switchView("provider");

    await waitFor(() => expect(screen.getByText(LONG_MODEL)).toBeTruthy());
    expect(screen.getByText(LONG_MODEL).getAttribute("title")).toBe(LONG_MODEL);
    expect(columnLabels()).toEqual(["Provider", "Model", "Requests", "Last"]);
  });

  it("preserves the fork-only combo view: combo/model titles and the Success % cell", async () => {
    await renderStats();
    switchView("combo");

    await waitFor(() => expect(screen.getByText(LONG_COMBO)).toBeTruthy());
    const comboCell = screen.getByText(LONG_COMBO);
    expect(comboCell.tagName).toBe("TD");
    expect(comboCell.getAttribute("title")).toBe(LONG_COMBO);
    expect(comboCell.className).toContain("px-3");
    expect(comboCell.className).not.toContain("px-6");
    expect(screen.getByText(LONG_MODEL).getAttribute("title")).toBe(LONG_MODEL);
    expect(columnLabels()).toContain("Success %");
    expect(columnLabels()).toContain("Last");

    // Detail success cell stays an honest em dash (no fabricated rate) and
    // keeps its explanatory title with the compact padding.
    const successDetail = screen.getByTitle("Success rate is shown on the combo row");
    expect(successDetail.textContent).toBe("—");
    expect(successDetail.getAttribute("title")).toContain("Success rate is shown on the combo row");
    expect(successDetail.className).toContain("px-3");
    expect(successDetail.className).not.toContain("px-6");
  });
});

describe("UsageStats controls (keyboard focus + activation, isolated)", () => {
  it("grouping select is focusable, labelled, full-width on phones and switches the view", async () => {
    await renderStats();

    const select = screen.getByLabelText("Usage table grouping");
    select.focus();
    expect(document.activeElement).toBe(select);
    // 360px: native select stretches full-width below sm (w-full sm:w-auto).
    expect(select.className).toContain("w-full");

    fireEvent.change(select, { target: { value: "account" } });
    await waitFor(() => expect(captured.props.storageKey).toBe("usage-stats:expanded-accounts"));
  });

  it("period and Costs/Tokens buttons are real buttons: focusable, aria-pressed, activatable", async () => {
    const { setPeriod } = await renderStats();

    const periodBtn = screen.getByRole("button", { name: "7D" });
    expect(periodBtn.getAttribute("aria-pressed")).toBe("false");
    periodBtn.focus();
    expect(document.activeElement).toBe(periodBtn);
    fireEvent.click(periodBtn);
    expect(setPeriod).toHaveBeenCalledWith("7d");

    const todayBtn = screen.getByRole("button", { name: "Today" });
    expect(todayBtn.getAttribute("aria-pressed")).toBe("true");

    const costsBtn = screen.getByRole("button", { name: "Costs" });
    const tokensBtn = screen.getByRole("button", { name: "Tokens" });
    expect(costsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(tokensBtn.getAttribute("aria-pressed")).toBe("false");
    tokensBtn.focus();
    expect(document.activeElement).toBe(tokensBtn);
    fireEvent.click(tokensBtn);
    await waitFor(() => expect(captured.props.viewMode).toBe("tokens"));
    expect(tokensBtn.getAttribute("aria-pressed")).toBe("true");
    expect(costsBtn.getAttribute("aria-pressed")).toBe("false");
  });

  it("root layout can shrink at 360px (min-w-0 flex column, no fixed min-width)", async () => {
    const { container } = await renderStats();
    const root = container.firstElementChild;
    expect(root.className).toContain("min-w-0");
    expect(root.className).not.toContain("min-w-[");
  });
});
