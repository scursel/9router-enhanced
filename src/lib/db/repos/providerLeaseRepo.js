import { getAdapter } from "../driver.js";
import { kvGetTx, kvSetTx, kvDeleteTx } from "../helpers/kvStore.js";

const SCOPE = "providerLeases";

// Persisted per-provider lease shared by manual import, auto import, the
// health button and the daily sweep. Value: { owner, expiresAt (ISO) }.
// Owners are unique per run: `${workflow}:${randomUUID()}`.

function readLease(db, providerId) {
  const row = kvGetTx(db, SCOPE, providerId, null);
  return row && typeof row === "object" ? row : null;
}

function isUnexpired(lease, now = Date.now()) {
  if (!lease?.expiresAt) return false;
  const exp = new Date(lease.expiresAt).getTime();
  return Number.isFinite(exp) && exp > now;
}

export function isLeaseHeldTx(db, providerId, owner) {
  const lease = readLease(db, providerId);
  return !!lease && lease.owner === owner && isUnexpired(lease);
}

export async function acquireProviderLease(providerId, owner, ttlMs) {
  const db = await getAdapter();
  let acquired = false;
  db.transaction(() => {
    const lease = readLease(db, providerId);
    if (lease && lease.owner !== owner && isUnexpired(lease)) return;
    kvSetTx(db, SCOPE, providerId, { owner, expiresAt: new Date(Date.now() + ttlMs).toISOString() });
    acquired = true;
  });
  return acquired;
}

export async function renewProviderLease(providerId, owner, ttlMs) {
  const db = await getAdapter();
  let renewed = false;
  db.transaction(() => {
    if (!isLeaseHeldTx(db, providerId, owner)) return;
    kvSetTx(db, SCOPE, providerId, { owner, expiresAt: new Date(Date.now() + ttlMs).toISOString() });
    renewed = true;
  });
  return renewed;
}

export async function releaseProviderLease(providerId, owner) {
  const db = await getAdapter();
  db.transaction(() => {
    const lease = readLease(db, providerId);
    if (lease && lease.owner === owner) kvDeleteTx(db, SCOPE, providerId);
  });
}
