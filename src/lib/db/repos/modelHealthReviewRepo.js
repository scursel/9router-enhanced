import { getAdapter } from "../driver.js";
import { kvGetTx, kvSetTx, kvDeleteTx } from "../helpers/kvStore.js";
import { parseJson } from "../helpers/jsonCol.js";

const SCOPE = "modelHealthReview";

// Models flagged "probably discontinued / probably not in plan" by a sweep.
// The sweep never acts on its own; the user decides per model (Remove /
// Disable / Dismiss on the provider page). Value per alias:
// Array<{ id, type, reasonCode: "possibly_discontinued"|"possibly_not_in_plan", status: number|null, at: ISO, generation: number|null }>
// `generation` is the model generation snapshotted before the sweep probed
// it; a decision is revalidated against it so a model replaced since the
// test is never removed through an old suggestion.
// Codes/ids/status/time only — never raw upstream text. Identity is
// (id, type): an entry (or action) for one type never suppresses the other.

function normalizeEntry(e) {
  if (!e || typeof e !== "object" || !e.id) return null;
  return {
    id: String(e.id),
    type: e.type || "llm",
    reasonCode: e.reasonCode === "possibly_not_in_plan" ? "possibly_not_in_plan" : "possibly_discontinued",
    status: Number.isFinite(e.status) ? e.status : null,
    // Stable fallback: a fresh timestamp per read would make a legacy
    // entry impossible to decide (decisions pin `at`).
    at: typeof e.at === "string" && e.at !== "" ? e.at : "unknown",
    generation: Number.isInteger(e.generation) ? e.generation : null,
  };
}

export function getReviewEntriesTx(db, alias) {
  const rows = kvGetTx(db, SCOPE, alias, []);
  if (!Array.isArray(rows)) return [];
  return rows.map(normalizeEntry).filter(Boolean);
}

export function setReviewEntriesTx(db, alias, entries) {
  const next = (Array.isArray(entries) ? entries : []).map(normalizeEntry).filter(Boolean);
  if (next.length === 0) {
    kvDeleteTx(db, SCOPE, alias);
    return [];
  }
  kvSetTx(db, SCOPE, alias, next);
  return next;
}

export async function getReviewEntries(alias) {
  const db = await getAdapter();
  return getReviewEntriesTx(db, alias);
}

// Every pending entry across ALL aliases (including providers with no
// saved daily rule — manual sweeps create entries too). Used for the
// profile-card pending count.
export async function getAllReviewEntries() {
  const db = await getAdapter();
  const rows = db.all(`SELECT value FROM kv WHERE scope = '${SCOPE}'`);
  const out = [];
  for (const row of rows || []) {
    const parsed = parseJson(row?.value, []);
    if (!Array.isArray(parsed)) continue;
    for (const e of parsed) {
      const normalized = normalizeEntry(e);
      if (normalized) out.push(normalized);
    }
  }
  return out;
}

export async function setReviewEntries(alias, entries) {
  const db = await getAdapter();
  let out = [];
  db.transaction(() => { out = setReviewEntriesTx(db, alias, entries); });
  return out;
}
