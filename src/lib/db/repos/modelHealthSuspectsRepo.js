import { getAdapter } from "../driver.js";
import { kvGetTx, kvSetTx, kvDeleteTx } from "../helpers/kvStore.js";

const SCOPE = "modelHealthSuspects";

// First-seen candidate verdicts awaiting confirmation on a later local day.
// Value per alias: { [modelId]: { verdict: "remove"|"disable", reasonCode, firstSeenAt, source: "sweep"|"import" } }

export function getSuspectsTx(db, alias) {
  const map = kvGetTx(db, SCOPE, alias, {});
  return map && typeof map === "object" && !Array.isArray(map) ? map : {};
}

export function setSuspectsTx(db, alias, map) {
  if (!map || typeof map !== "object" || Object.keys(map).length === 0) {
    kvDeleteTx(db, SCOPE, alias);
    return {};
  }
  kvSetTx(db, SCOPE, alias, map);
  return map;
}

export async function getSuspects(alias) {
  const db = await getAdapter();
  return getSuspectsTx(db, alias);
}

export async function setSuspects(alias, map) {
  const db = await getAdapter();
  let out = {};
  db.transaction(() => { out = setSuspectsTx(db, alias, map); });
  return out;
}
