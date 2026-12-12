"use client";

import { useCallback, useMemo, Fragment, useSyncExternalStore } from "react";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import Badge from "@/shared/components/Badge";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);
const fmtCost = (n) => `$${(n || 0).toFixed(2)}`;

function fmtTime(iso) {
  if (!iso) return "Never";
  const diffMins = Math.floor((Date.now() - new Date(iso)) / 60000);
  if (diffMins < 1) return "Just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffMins < 1440) return `${Math.floor(diffMins / 60)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function SortIcon({ field, currentSort, currentOrder }) {
  if (currentSort !== field) return <span aria-hidden="true" className="ml-0.5 shrink-0 text-[10px] opacity-25">↕</span>;
  return <span aria-hidden="true" className="ml-0.5 shrink-0 text-[10px]">{currentOrder === "asc" ? "↑" : "↓"}</span>;
}

SortIcon.propTypes = {
  field: PropTypes.string.isRequired,
  currentSort: PropTypes.string.isRequired,
  currentOrder: PropTypes.string.isRequired,
};

const CELL = "px-3 py-2.5";
const FIXED_COL_WIDTHS = { provider: 12, requests: 9, lastUsed: 10 };
const VALUE_COL_WIDTH = 10;

// Expanded-group persistence (localStorage) as an external store — the same
// pattern LanguageSwitcher uses for the saved locale. Reading through
// useSyncExternalStore avoids the mount-effect setState
// (react-hooks/set-state-in-effect, cascading render): the server snapshot
// is the empty set, so SSR and the first client render both show every group
// collapsed and match exactly, while the client snapshot restores the saved
// groups without a hydration mismatch. Writes happen in the toggle handler
// (not a save effect), so mounting never rewrites the saved preference.
const EMPTY_EXPANDED = new Set();
const EXPANDED_CHANGE_EVENT = "9router-usage-expanded-change";

// Parsed snapshot cache: useSyncExternalStore requires getSnapshot to return
// a referentially stable value between calls while storage is unchanged.
const expandedSnapshotCache = new Map();

function readExpandedSnapshot(storageKey) {
  let raw = null;
  try {
    raw = localStorage.getItem(storageKey);
  } catch (e) {
    console.error(`Failed to load ${storageKey}:`, e);
    // Storage fully blocked (getItem throws SecurityError): keep the
    // in-memory snapshot so expand/collapse still works for the session.
    return expandedSnapshotCache.get(storageKey)?.expanded ?? EMPTY_EXPANDED;
  }
  const cached = expandedSnapshotCache.get(storageKey);
  // `observedRaw` is what storage held when the snapshot was produced. It
  // stays valid even when a write failed (quota/private mode): the in-memory
  // snapshot is ahead of storage until some other writer changes storage,
  // at which point neither raw matches and the new value is re-parsed.
  if (cached && (raw === cached.raw || raw === cached.observedRaw)) return cached.expanded;
  let expanded = EMPTY_EXPANDED;
  if (raw) {
    try {
      expanded = new Set(JSON.parse(raw));
    } catch (e) {
      console.error(`Failed to load ${storageKey}:`, e);
    }
  }
  expandedSnapshotCache.set(storageKey, { raw, observedRaw: raw, expanded });
  return expanded;
}

function getServerExpandedSnapshot() {
  return EMPTY_EXPANDED;
}

function subscribeExpandedGroups(onStoreChange) {
  window.addEventListener("storage", onStoreChange);
  window.addEventListener(EXPANDED_CHANGE_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", onStoreChange);
    window.removeEventListener(EXPANDED_CHANGE_EVENT, onStoreChange);
  };
}

function persistExpandedGroups(storageKey, expanded) {
  const serialized = JSON.stringify([...expanded]);
  let observedRaw = null;
  try {
    observedRaw = localStorage.getItem(storageKey);
  } catch {
    observedRaw = expandedSnapshotCache.get(storageKey)?.observedRaw ?? null;
  }
  // Cache before touching storage: even if the write throws (quota, private
  // mode), the external store has already moved on, so the toggle still
  // applies and the next read returns this snapshot (its observedRaw still
  // matches storage) instead of re-reading the stale persisted value.
  expandedSnapshotCache.set(storageKey, { raw: serialized, observedRaw, expanded });
  try {
    localStorage.setItem(storageKey, serialized);
    expandedSnapshotCache.set(storageKey, { raw: serialized, observedRaw: serialized, expanded });
  } catch (e) {
    console.error(`Failed to save ${storageKey}:`, e);
  }
  window.dispatchEvent(new Event(EXPANDED_CHANGE_EVENT));
}

/**
 * Render 3 token or cost cells based on viewMode
 */
function ValueCells({ item, viewMode, isSummary = false }) {
  if (viewMode === "tokens") {
    return (
      <>
        <td className={`${CELL} text-right text-text-muted`}>
          {isSummary && item.promptTokens === undefined ? "—" : fmt(item.promptTokens)}
        </td>
        <td className={`${CELL} text-right text-text-muted`}>
          {item.cachedTokens ? fmt(item.cachedTokens) : "—"}
        </td>
        <td className={`${CELL} text-right text-text-muted`}>
          {isSummary && item.completionTokens === undefined ? "—" : fmt(item.completionTokens)}
        </td>
        <td className={`${CELL} text-right font-semibold`}>
          {fmt(item.totalTokens)}
        </td>
      </>
    );
  }
  return (
    <>
      <td className={`${CELL} text-right text-text-muted`}>
        {isSummary && item.inputCost === undefined ? "—" : fmtCost(item.inputCost)}
      </td>
      <td className={`${CELL} text-right text-text-muted`}>
        {item.cachedCost ? fmtCost(item.cachedCost) : "—"}
      </td>
      <td className={`${CELL} text-right text-text-muted`}>
        {isSummary && item.outputCost === undefined ? "—" : fmtCost(item.outputCost)}
      </td>
      <td className={`${CELL} text-right`}>
        <span className="inline-flex items-center rounded-full border border-primary/15 bg-primary/10 px-2.5 py-0.5 text-[13px] font-semibold text-primary">
          {fmtCost(item.totalCost || item.cost)}
        </span>
      </td>
    </>
  );
}

ValueCells.propTypes = {
  item: PropTypes.object.isRequired,
  viewMode: PropTypes.string.isRequired,
  isSummary: PropTypes.bool,
};

/**
 * Reusable sortable usage table with expandable group rows.
 *
 * @param {object} props
 * @param {string} props.title - Table title
 * @param {Array} props.columns - Column definitions [{field, label}]
 * @param {Array} props.groupedData - Grouped data from groupDataByKey
 * @param {string} props.tableType - Table type key for sort URL params
 * @param {string} props.sortBy - Current sort field
 * @param {string} props.sortOrder - Current sort order
 * @param {function} props.onToggleSort - Sort toggle handler
 * @param {string} props.viewMode - "tokens" or "costs"
 * @param {string} props.storageKey - localStorage key for expanded state
 * @param {function} props.renderGroupLabel - Render group summary first cell content
 * @param {function} props.renderDetailCells - Render detail row custom cells (before value cells)
 * @param {function} props.renderSummaryCells - Render summary row cells after group label (placeholder cols)
 * @param {string} props.emptyMessage - Empty state message
 */
export default function UsageTable({
  title,
  columns,
  groupedData,
  tableType,
  sortBy,
  sortOrder,
  onToggleSort,
  viewMode,
  storageKey,
  renderDetailCells,
  renderSummaryCells,
  emptyMessage,
}) {
  const expanded = useSyncExternalStore(
    subscribeExpandedGroups,
    () => readExpandedSnapshot(storageKey),
    getServerExpandedSnapshot
  );

  const toggleGroup = useCallback(
    (groupKey) => {
      const next = new Set(expanded);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      persistExpandedGroups(storageKey, next);
    },
    [expanded, storageKey]
  );

  const valueColumns = useMemo(() => {
    if (viewMode === "tokens") {
      return [
        { field: "promptTokens", label: "Input" },
        { field: "cachedTokens", label: "Cached" },
        { field: "completionTokens", label: "Output" },
        { field: "totalTokens", label: "Total" },
      ];
    }
    return [
      { field: "promptTokens", label: "Input" },
      { field: "cachedCost", label: "Cached" },
      { field: "completionTokens", label: "Output" },
      { field: "cost", label: "Total" },
    ];
  }, [viewMode]);

  const totalColSpan = columns.length + valueColumns.length;

  // Percentage widths keep the table inside its frame at any viewport width.
  const colWidths = useMemo(() => {
    const fixedTotal = columns.reduce((sum, col) => sum + (FIXED_COL_WIDTHS[col.field] ?? 0), 0);
    const flexible = columns.filter((col) => FIXED_COL_WIDTHS[col.field] === undefined);
    const share = flexible.length ? (100 - fixedTotal - VALUE_COL_WIDTH * valueColumns.length) / flexible.length : 0;
    return [
      ...columns.map((col) => FIXED_COL_WIDTHS[col.field] ?? share),
      ...valueColumns.map(() => VALUE_COL_WIDTH),
    ];
  }, [columns, valueColumns]);

  return (
    <Card className="overflow-hidden">
      {title ? (
        <div className="border-b border-border-subtle bg-surface-2/30 px-4 py-3 backdrop-blur-md">
          <h3 className="font-semibold">{title}</h3>
        </div>
      ) : null}
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-left text-sm tabular-nums [&_td]:truncate [&_th]:overflow-hidden">
          <colgroup>
            {colWidths.map((width, index) => (
              <col key={index} style={{ width: `${width}%` }} />
            ))}
          </colgroup>
          <thead className="bg-[var(--lg-pane-tint)] text-[11px] uppercase tracking-wide text-text-muted backdrop-blur-md">
            <tr>
              {columns.map((col) => (
                <th
                  key={col.field}
                  aria-sort={sortBy === col.field ? (sortOrder === "asc" ? "ascending" : "descending") : "none"}
                  className={`whitespace-nowrap border-b border-border-subtle px-3 py-2 font-medium ${col.align === "right" ? "text-right" : ""}`}
                >
                  <button
                    type="button"
                    onClick={() => onToggleSort(tableType, col.field)}
                    className={`inline-flex w-full items-center gap-1 whitespace-nowrap rounded-md px-1 py-0.5 transition-colors hover:bg-black/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 dark:hover:bg-white/[0.06] ${col.align === "right" ? "justify-end" : "justify-start"}`}
                  >
                    {col.label}
                    <SortIcon field={col.field} currentSort={sortBy} currentOrder={sortOrder} />
                  </button>
                </th>
              ))}
              {valueColumns.map((col) => (
                <th
                  key={col.field}
                  aria-sort={sortBy === col.field ? (sortOrder === "asc" ? "ascending" : "descending") : "none"}
                  className="whitespace-nowrap border-b border-border-subtle px-3 py-2 text-right font-medium"
                >
                  <button
                    type="button"
                    onClick={() => onToggleSort(tableType, col.field)}
                    className="inline-flex w-full items-center justify-end gap-1 whitespace-nowrap rounded-md px-1 py-0.5 transition-colors hover:bg-black/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 dark:hover:bg-white/[0.06]"
                  >
                    {col.label}
                    <SortIcon field={col.field} currentSort={sortBy} currentOrder={sortOrder} />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border-subtle">
            {groupedData.map((group) => (
              <Fragment key={group.groupKey}>
                {/* Group summary row */}
                <tr
                  className="group-summary cursor-pointer transition-colors hover:bg-white/40 dark:hover:bg-white/[0.04] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  tabIndex={0}
                  aria-expanded={expanded.has(group.groupKey)}
                  onClick={() => toggleGroup(group.groupKey)}
                  onKeyDown={(event) => {
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      toggleGroup(group.groupKey);
                    }
                  }}
                >
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full lg-inset transition-transform ${expanded.has(group.groupKey) ? "rotate-90" : ""}`}>
                        <span aria-hidden="true" className="material-symbols-outlined text-[15px] leading-none text-text-muted">
                          chevron_right
                        </span>
                      </span>
                      <span
                        title={group.groupKey}
                        className={`min-w-0 whitespace-normal break-all font-medium transition-colors sm:break-normal ${group.summary.pending > 0 ? "text-primary" : ""}`}
                      >
                        {group.groupKey}
                      </span>
                    </div>
                  </td>
                  {renderSummaryCells(group)}
                  <ValueCells item={group.summary} viewMode={viewMode} isSummary />
                </tr>
                {/* Detail rows */}
                {expanded.has(group.groupKey) && group.items.map((item) => (
                  <tr
                    key={`detail-${item.key}`}
                    className="group-detail transition-colors hover:bg-white/25 dark:hover:bg-white/[0.03] [&>td:first-child]:pl-11"
                  >
                    {renderDetailCells(item)}
                    <ValueCells item={item} viewMode={viewMode} />
                  </tr>
                ))}
              </Fragment>
            ))}
            {groupedData.length === 0 && (
              <tr>
                <td colSpan={totalColSpan} className="px-3 py-8 text-center text-text-muted">
                  {emptyMessage}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

UsageTable.propTypes = {
  title: PropTypes.string.isRequired,
  columns: PropTypes.arrayOf(PropTypes.shape({
    field: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
    align: PropTypes.string,
  })).isRequired,
  groupedData: PropTypes.array.isRequired,
  tableType: PropTypes.string.isRequired,
  sortBy: PropTypes.string.isRequired,
  sortOrder: PropTypes.string.isRequired,
  onToggleSort: PropTypes.func.isRequired,
  viewMode: PropTypes.string.isRequired,
  storageKey: PropTypes.string.isRequired,
  renderDetailCells: PropTypes.func.isRequired,
  renderSummaryCells: PropTypes.func.isRequired,
  emptyMessage: PropTypes.string.isRequired,
};

// Re-export utilities for use in UsageStats orchestrator
export { fmt, fmtCost, fmtTime };
