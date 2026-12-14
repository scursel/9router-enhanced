/**
 * CB3 — combo-stats aggregation reads (docs/orchestration/DECISIONS.md D13).
 *
 * Why a dedicated SQL aggregate instead of `getUsageHistory({ includeFailures:
 * true })`: that API imposes NO row cap at all — its LIMIT question answers
 * "unbounded" — but it materializes EVERY row of the window (parsed tokens
 * JSON, meta JSON, masked apiKey) just so a caller can count them. Over 30d on
 * a busy gateway that is the same memory-pressure class CB2 was chasing when
 * it found the combo-recursion OOM. COUNT/SUM/GROUP BY do the counting inside
 * SQLite; only the grouped numbers cross the boundary. The window scan rides
 * the existing `idx_uh_ts` (timestamp DESC) index, same as the other bounded
 * reads in usageRepo.js.
 *
 * Contracts this module keeps:
 *  • Attribution is ONLY `meta.combo` (CB2). A row without it is never guessed
 *    into a combo — that is what the old name heuristic got wrong (RC1 Q1).
 *  • "Legacy" (the ONLY thing that may downgrade coverage to "partial") is an
 *    unattributed winner that PREDATES the attribution epoch — the first
 *    record in the whole DB whose meta carries a combo (REV-D NIT-1). An
 *    unattributed winner after that instant is legitimate direct traffic and
 *    says nothing about coverage.
 *  • A combo that lists ANOTHER COMBO as a member only ever sees the traffic
 *    its own direct members produce (nested wins are attributed to the inner
 *    combo) — REV-D NIT-2. The payload flags those combos by NAME
 *    (sources.nestedCombos + entry.nestedSubCombos) so the card can explain
 *    the shadowing; no number is ever fabricated for the outer combo.
 *  • Failure status rule = the SQL twin of `isFailureUsageStatus`
 *    (usageRepo.js, D13/CB2): `status LIKE 'error%'`. Success = everything
 *    else (NULL-safe: legacy "ok"/"success"/NULL all count as non-failure).
 *    The JS twin re-checks every failure line before it is reported as a
 *    member's last error, so a line the JS side would call success never
 *    surfaces as an error in the payload.
 *  • `attempts === 0` ⇒ rate is `null`, never a fabricated 0%/100%.
 *  • json_extract is guarded by json_valid() so a malformed legacy meta blob
 *    can never throw the whole window query.
 *  • Member identity has ONE shape per combo: legacy success rows stored the
 *    RESOLVED `${provider}/${model}` while failure lines stored the CONFIGURED
 *    member string. The aggregate folds each resolved form back onto its
 *    configured member (precomputed `resolvedMemberAliases`, fail-open) so one
 *    model never splits into two rows. Rows written after the writer fix
 *    already carry the configured string and fold to themselves.
 *  • Capacity-adapter attempts belong to that feature, not the combo
 *    (Option C): rows with an effective adapter — explicit `meta.adapter`,
 *    or legacy-inferred (a current pool model that is not a configured
 *    member) — are excluded from members, every combo rate, request counts
 *    and the latest-error map, and are reported apart as
 *    `entry.adapterAttempts` for a future capacity-adapter screen. A
 *    request answered by an adapter model counts for the combo only
 *    through its configured members' lines for the same requestId; if
 *    only adapter lines exist, the request does not count for the combo.
 *  • Request-level rate: `meta.requestId` ties every attempt of one client
 *    request together. `requestsSucceeded` = distinct requestIds with at
 *    least one non-failure line — so a 499 client-abort failure followed by a
 *    win on a later member still counts the request answered, while a
 *    request whose ONLY lines are 499 counts as failed (visible, honest).
 *    Rows without a requestId are `legacyAttempts`, reported apart.
 */
import { getAdapter } from "@/lib/db/driver.js";
import { isFailureUsageStatus } from "@/lib/db/repos/usageRepo.js";
import { getAllCircuitBreakerStatuses } from "open-sse/utils/circuitBreaker.js";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getCombos } from "@/lib/db/repos/combosRepo.js";
import { getProviderNodes } from "@/lib/db/repos/nodesRepo.js";
import { getSettings } from "@/lib/db/repos/settingsRepo.js";
import { resolveProviderAlias } from "open-sse/services/model.js";
import { getCapacityAdapterConfig, CAPABILITY_KEYS } from "open-sse/services/capacityAdapter.js";

/** Accepted `?range=` values → window length. `24h` is the route default. */
export const RANGE_MS = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 604_800_000,
  "30d": 2_592_000_000,
};

/**
 * `n/d` as a 4-decimal fraction, or null when there is no denominator.
 * null is the honest "—" the UI (CB4) must render — 0 from an empty window is
 * the fabricated number D13 forbids.
 */
export function rateOrNull(numerator, denominator) {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  return Math.round((numerator / denominator) * 10_000) / 10_000;
}

/** ISO-bounded window for a range key. Callers must validate the key first. */
export function resolveWindow(range, now = Date.now()) {
  const ms = RANGE_MS[range];
  if (!ms) return null;
  return {
    range,
    from: new Date(now - ms).toISOString(),
    to: new Date(now).toISOString(),
  };
}

/**
 * Combo-level totals entry. successRate is null exactly when attempts is 0;
 * requestSuccessRate is null exactly when no requestId-bearing rows exist
 * (legacy-only window) — the attempt rate stays the headline there.
 */
export function comboAggregate({ combo, window: win, attempts, successes, failures, requests = 0, requestsSucceeded = 0, legacyAttempts = 0 }) {
  return {
    combo,
    window: win,
    attempts,
    successes,
    failures,
    successRate: rateOrNull(successes, attempts),
    requests: requests || 0,
    requestsSucceeded: requestsSucceeded || 0,
    legacyAttempts: legacyAttempts || 0,
    requestSuccessRate: rateOrNull(requestsSucceeded, requests),
  };
}

// ── SQL twins (kept next to each other on purpose) ──────────────────────────
const FAILURE_SQL = `(status LIKE 'error%')`;
const NOT_FAILURE_SQL = `(status IS NULL OR status NOT LIKE 'error%')`;
// lazy CASE branches: json_extract only ever runs on valid JSON
const META_FIELD = (field) => `(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.${field}') END)`;

/**
 * One grouped pass over the window. Only lines whose meta carries a combo
 * contribute; per member we also keep the distinct connectionIds the attempts
 * actually ran on (live-state merge below resolves them).
 */
function fetchGroups(db, window, adapterClause = "adapter IS NULL") {
  return db.all(
    `SELECT combo, member, adapter, provider, model,
            COUNT(*) AS attempts,
            SUM(is_error) AS failures,
            COUNT(*) - SUM(is_error) AS successes,
            GROUP_CONCAT(connectionId, ',') AS connIds
     FROM (
       SELECT provider, model, connectionId,
              CASE WHEN ${FAILURE_SQL} THEN 1 ELSE 0 END AS is_error,
              ${META_FIELD("combo")} AS combo,
              ${META_FIELD("member")} AS member,
              ${META_FIELD("adapter")} AS adapter
       FROM usageHistory
       WHERE timestamp >= ? AND timestamp <= ?
     )
     WHERE combo IS NOT NULL AND ${adapterClause}
     GROUP BY combo, member, adapter, provider, model`,
    [window.from, window.to],
  );
}

/**
 * Per-combo request-level counts, computed inside SQLite (no row
 * materialization): distinct requestIds overall, distinct requestIds with at
 * least one non-failure line (answered), and rows with no requestId at all
 * (legacyAttempts). A 499-only request lands in `requests` but never in
 * `requestsSucceeded` — counted failed and left visible on purpose.
 */
function fetchRequestStats(db, window) {
  return db.all(
    `SELECT combo,
            COUNT(DISTINCT CASE WHEN rid IS NOT NULL AND rid <> '' THEN rid END) AS requests,
            COUNT(DISTINCT CASE WHEN rid IS NOT NULL AND rid <> '' AND is_error = 0 THEN rid END) AS requestsSucceeded,
            SUM(CASE WHEN rid IS NULL OR rid = '' THEN 1 ELSE 0 END) AS legacyAttempts
     FROM (
       SELECT CASE WHEN ${FAILURE_SQL} THEN 1 ELSE 0 END AS is_error,
              ${META_FIELD("combo")} AS combo,
              ${META_FIELD("requestId")} AS rid,
              ${META_FIELD("adapter")} AS adapter
       FROM usageHistory
       WHERE timestamp >= ? AND timestamp <= ?
     )
     WHERE combo IS NOT NULL AND adapter IS NULL
     GROUP BY combo`,
    [window.from, window.to],
  );
}

/**
 * Latest error per combo|member (REV-D NIT-3). The CB3 draft pulled EVERY
 * failure row of the window newest-first just so assemble could keep the
 * first sighting per member — precisely the stream that explodes in an
 * outage across a 30d window. The ranking now runs inside SQLite:
 * ROW_NUMBER picks the newest id per (combo, member) and only those rows
 * cross the boundary. The LIMIT bounds the OUTPUT group count (distinct
 * combo|member pairs with failures — combo configs × members, typically a
 * few dozen); when the bound is reached the fetcher flags `truncated` so
 * the payload says so instead of lying by omission.
 */
const FAILURE_GROUPS_LIMIT = 5000;

function fetchFailureLines(db, window, adapterClause = "adapter IS NULL") {
  const rows = db.all(
    `SELECT combo, member, adapter, status, timestamp
     FROM (
       SELECT id, combo, member, adapter, status, timestamp,
              ROW_NUMBER() OVER (PARTITION BY combo, member, adapter ORDER BY id DESC) AS rn
       FROM (
         SELECT id, status, timestamp,
                ${META_FIELD("combo")} AS combo,
                ${META_FIELD("member")} AS member,
                ${META_FIELD("adapter")} AS adapter
         FROM usageHistory
         WHERE timestamp >= ? AND timestamp <= ? AND ${FAILURE_SQL}
       )
       WHERE combo IS NOT NULL AND ${adapterClause}
     )
     WHERE rn = 1
     ORDER BY timestamp DESC
     LIMIT ?`,
    [window.from, window.to, FAILURE_GROUPS_LIMIT],
  );
  return { lines: rows, truncated: rows.length >= FAILURE_GROUPS_LIMIT };
}

/**
 * Adapter-flagged rows, grouped the same way as fetchGroups but kept APART
 * from the combo entry (Option C: capacity-adapter attempts belong to that
 * feature, not the combo). They surface only as entry.adapterAttempts for a
 * future capacity-adapter screen and never feed any combo rate. Legacy
 * unflagged adapter rows cannot come from here — assembleComboStats infers
 * and separates those itself.
 */
function fetchAdapterGroups(db, window) {
  return fetchGroups(db, window, "adapter IS NOT NULL");
}

function fetchAdapterFailureLines(db, window) {
  return fetchFailureLines(db, window, "adapter IS NOT NULL").lines;
}

/**
 * Attribution epoch (REV-D NIT-1): the timestamp of the FIRST record in the
 * whole DB whose meta carries a combo — when attribution actually started on
 * THIS install, not a hardcoded deploy date. null (nothing attributed yet)
 * means there is no "pre-attribution" era to report. Rides idx_uh_ts
 * ascending and stops at the first match; USAGE_RETENTION_DAYS bounds the
 * walk on old installs.
 */
function fetchAttributionEpoch(db) {
  const row = db.get(
    `SELECT timestamp FROM usageHistory
     WHERE json_valid(meta) AND ${META_FIELD("combo")} IS NOT NULL
     ORDER BY timestamp ASC LIMIT 1`,
  );
  return row?.timestamp ?? null;
}

/**
 * REV-D NIT-2, pure half: outer combos whose member list references another
 * combo by NAME. Traffic through that member is attributed to the INNER combo
 * (CB2 nesting rule), so the outer card undercounts — the names are the
 * signal the card needs to explain it. Detection is config-only (no numbers).
 */
export function findNestedCombos(combos = []) {
  const names = new Set(combos.map((c) => (typeof c?.name === "string" && c.name ? c.name : null)).filter(Boolean));
  const out = [];
  for (const c of combos) {
    if (!c?.name || !Array.isArray(c.models)) continue;
    const subCombos = c.models.filter((m) => typeof m === "string" && names.has(m) && m !== c.name);
    if (subCombos.length > 0) out.push({ combo: c.name, subCombos });
  }
  return out;
}

/**
 * Current capacity-adapter pool as `{ modelString: capability }` (first
 * capability wins). Pure + fail-open: any settings shape problem yields {}.
 * Used ONLY to label legacy unflagged rows best-effort; explicitly flagged
 * rows never consult it.
 */
export function buildAdapterPoolByModel(settings) {
  const pool = {};
  try {
    for (const cap of CAPABILITY_KEYS) {
      const cfg = getCapacityAdapterConfig(cap, settings) || {};
      if (!cfg.enabled) continue;
      for (const m of cfg.models || []) {
        if (typeof m === "string" && m && !(m in pool)) pool[m] = cap;
      }
    }
  } catch {
    return {};
  }
  return pool;
}

/**
 * Precompute, per combo, `{ resolvedMember: configuredMember }` folds for
 * legacy rows: built-in provider aliases (`oc/...` → `opencode/...` via
 * resolveProviderAlias) and custom provider-node prefixes (`MS/...` →
 * `<nodeId>/...` via providerNodes prefix → id, mirroring getModelInfo).
 * Adapter pool models fold combo-independently (they are prepended to any
 * combo), so a resolved adapter success lands on the pool string and can be
 * labelled by the pool map. Pure data in, pure data out — the caller does
 * the I/O and this builder can throw only on truly broken input shapes,
 * which callers treat fail-open ({} = leave every row as written).
 */
export function buildResolvedMemberAliases(combos = [], providerNodes = [], adapterPool = {}) {
  const nodeIdByPrefix = new Map();
  for (const n of providerNodes || []) {
    if (n?.prefix && n?.id && !nodeIdByPrefix.has(n.prefix)) nodeIdByPrefix.set(n.prefix, n.id);
  }
  const formsOf = (member) => {
    const forms = new Set();
    if (typeof member !== "string") return forms;
    const slash = member.indexOf("/");
    if (slash <= 0) return forms; // nested combo name / bare alias: no resolved form
    const prefix = member.slice(0, slash);
    const model = member.slice(slash + 1);
    const alias = resolveProviderAlias(prefix);
    if (alias) forms.add(`${alias}/${model}`);
    const nodeId = nodeIdByPrefix.get(prefix);
    if (nodeId) forms.add(`${nodeId}/${model}`);
    return forms;
  };
  const out = {};
  for (const c of combos || []) {
    if (!c?.name) continue;
    const map = {};
    const addFolds = (targets) => {
      for (const t of targets || []) {
        for (const f of formsOf(t)) {
          if (f !== t && !(f in map)) map[f] = t;
        }
      }
    };
    addFolds(Array.isArray(c.models) ? c.models : []);
    addFolds(Object.keys(adapterPool || {}));
    if (Object.keys(map).length > 0) out[c.name] = map;
  }
  return out;
}

/**
 * Winning lines in the window that carry NO combo attribution AND predate the
 * attribution epoch (REV-D NIT-1): the only honest "history we cannot count"
 * signal. Post-epoch unattributed winners are legit direct traffic and never
 * flip coverage; with no epoch in the DB there is no pre-attribution era at
 * all, so the fallback is 0 — never a guess.
 */
function countUnattributedWins(db, window, epoch) {
  if (!epoch) return 0;
  const row = db.get(
    `SELECT COUNT(*) AS n FROM usageHistory
     WHERE timestamp >= ? AND timestamp <= ?
       AND timestamp < ?
       AND ${NOT_FAILURE_SQL}
       AND (meta IS NULL OR json_valid(meta) = 0 OR ${META_FIELD("combo")} IS NULL)`,
    [window.from, window.to, epoch],
  );
  return row?.n ?? 0;
}

// ── live-state merge ─────────────────────────────────────────────────────────
// F24c's segment-boundary rule (open-sse/utils/circuitBreaker.js and the
// mirror in api/health/providers/route.js): breaker keys are
// `provider:connectionId:model` and only the FIRST two ":" are structural — a
// model id may itself contain one (`gemini-2.5-flash:free`). A member may run
// on several accounts, so every model-specific key for provider+model counts;
// the worst state wins (F24d's rule, as in the health matrix).
const BREAKER_SEVERITY = { CLOSED: 0, DEGRADED: 1, HALF_OPEN: 2, OPEN: 3 };

function breakerMatchesMember(name, provider, model) {
  if (typeof name !== "string" || !name) return false;
  const first = name.indexOf(":");
  if (first === -1) return false;
  if (name.slice(0, first) !== provider) return false;
  const second = name.indexOf(":", first + 1);
  if (second === -1) return false; // account-wide key: no model in it
  return name.slice(second + 1) === model;
}

function worstBreakerFor(breakers, provider, model) {
  let worst = null;
  for (const b of breakers) {
    if (!b || !breakerMatchesMember(b.name, provider, model)) continue;
    if (!worst || (BREAKER_SEVERITY[b.state] ?? 0) > (BREAKER_SEVERITY[worst.state] ?? 0)) worst = b;
  }
  if (!worst) return null;
  return {
    state: worst.state ?? null,
    failureCount: worst.failureCount ?? 0,
    retryAfterMs: worst.retryAfterMs ?? 0,
  };
}

function memberConnections(connIds, connectionsById) {
  const ids = [...new Set(connIds || [])].filter(Boolean).sort();
  return ids.map((id) => {
    const c = connectionsById.get(id);
    return { id, name: c?.name ?? null, testStatus: c?.testStatus ?? null };
  });
}

/**
 * Pure shaping step (exported so the null-rate contract is testable without a
 * DB). Groups come from fetchGroups(), latest errors from fetchFailureLines().
 */
export function assembleComboStats({
  window,
  groups = [],
  failureLines = [],
  failureLinesTruncated = false,
  legacyWinners = 0,
  attributionEpoch = null,
  nestedCombos = [],
  breakers = [],
  connections = [],
  requestStats = [],
  resolvedMemberAliases = {},
  configuredMembers = {},
  adapterPool = {},
  adapterGroups = [],
  adapterFailureLines = [],
}) {
  const connectionsById = new Map();
  for (const c of connections) if (c?.id) connectionsById.set(c.id, c);
  const nestedByName = new Map(nestedCombos.map((n) => [n.combo, n.subCombos]));

  // fetchFailureLines already yields the NEWEST line per combo|member (SQL
  // ROW_NUMBER, NIT-3). The JS twin (isFailureUsageStatus, the CB2 contract)
  // stays the reporting authority: a line the JS side would call success
  // never surfaces as an error. Known conservative edge: if a member's
  // newest SQL-error row is one JS rejects (the theoretical "errorish"
  // split — no writer emits it today), the member shows no last error
  // rather than falling back to an older line. Under-report, never lie.
  // Member folding + adapter labelling, shared by groups and failure lines
  // so both land on the same merged entry. Resolution failure is fail-open:
  // an unmapped member keeps its written form, never throws.
  const canonicalMember = (combo, member) => {
    const mapped = member != null ? resolvedMemberAliases?.[combo]?.[member] : undefined;
    return mapped ?? member ?? null;
  };
  const inferAdapter = (combo, canonical) => {
    if (!canonical) return null;
    const cap = adapterPool?.[canonical];
    if (!cap) return null;
    const configured = configuredMembers?.[combo];
    if (Array.isArray(configured) && configured.includes(canonical)) return null;
    return cap;
  };
  const adapterOf = (combo, canonical, rawAdapter) => rawAdapter || inferAdapter(combo, canonical);

  // Latest error per canonical member, split by effective adapter: combo
  // members read latestError; adapterAttempts entries read adapterError.
  // Legacy unflagged adapter lines arrive in failureLines with a null raw
  // adapter and land in adapterError via inference; explicit adapter lines
  // arrive separately in adapterFailureLines.
  const latestError = new Map();
  const adapterError = new Map();
  const putLatest = (map, key, line) => {
    const prev = map.get(key);
    if (!prev || String(line.timestamp ?? "") > String(prev.timestamp ?? "")) map.set(key, line);
  };
  const routeFailureLine = (line) => {
    if (!line?.combo || !isFailureUsageStatus(line.status)) return;
    const canonical = canonicalMember(line.combo, line.member ?? null);
    const effAdapter = adapterOf(line.combo, canonical, line.adapter ?? null);
    const key = `${line.combo}\u0000${canonical ?? ""}\u0000${effAdapter ?? ""}`;
    putLatest(effAdapter ? adapterError : latestError, key, line);
  };
  for (const line of failureLines) routeFailureLine(line);
  for (const line of adapterFailureLines) routeFailureLine(line);

  const requestByCombo = new Map();
  for (const r of requestStats || []) if (r?.combo) requestByCombo.set(r.combo, r);

  const byCombo = new Map();
  const bucketFor = (combo) => {
    if (!byCombo.has(combo)) {
      byCombo.set(combo, {
        totals: { attempts: 0, successes: 0, failures: 0 },
        memberMap: new Map(),
        adapterMap: new Map(),
        inferredAttempts: 0,
      });
    }
    return byCombo.get(combo);
  };
  const addAdapterGroup = (bucket, canonical, adapter, g) => {
    const akey = `${canonical ?? ""}\u0000${adapter ?? ""}`;
    let entry = bucket.adapterMap.get(akey);
    if (!entry) {
      entry = { adapter, member: canonical, attempts: 0, successes: 0, failures: 0 };
      bucket.adapterMap.set(akey, entry);
    }
    entry.attempts += Number(g.attempts) || 0;
    entry.successes += Number(g.successes) || 0;
    entry.failures += Number(g.failures) || 0;
  };

  for (const g of groups) {
    if (!g?.combo) continue;
    const bucket = bucketFor(g.combo);

    // Fold legacy resolved-form rows onto their configured member. Rows
    // whose EFFECTIVE adapter is set are legacy-inferred only here
    // (explicit rows never reach this loop — SQL filtered them into
    // adapterGroups): they leave the combo entry entirely, counting apart
    // in adapterAttempts. They cannot carry a requestId (requestIds exist
    // only on new rows, which always carry the explicit flag), so the
    // legacyAttempts subtraction in the shaping step stays exact.
    const canonical = canonicalMember(g.combo, g.member ?? null);
    const adapter = adapterOf(g.combo, canonical, g.adapter ?? null);
    if (adapter) {
      bucket.inferredAttempts += Number(g.attempts) || 0;
      addAdapterGroup(bucket, canonical, adapter, g);
      continue;
    }

    bucket.totals.attempts += Number(g.attempts) || 0;
    bucket.totals.successes += Number(g.successes) || 0;
    bucket.totals.failures += Number(g.failures) || 0;

    // Merge by canonical member: attempts/successes/failures sum, the
    // newest last error wins (latestError above), connections union, and
    // the breaker resolves from the RESOLVED provider/model — breaker keys
    // are built from the resolved route, so prefer that form when both
    // exist.
    const mkey = `${g.combo}\u0000${canonical ?? ""}\u0000`;
    let entry = bucket.memberMap.get(mkey);
    if (!entry) {
      entry = {
        member: canonical,
        provider: g.provider ?? null,
        model: g.model ?? null,
        attempts: 0,
        successes: 0,
        failures: 0,
        connIds: new Set(),
      };
      bucket.memberMap.set(mkey, entry);
    }
    entry.attempts += Number(g.attempts) || 0;
    entry.successes += Number(g.successes) || 0;
    entry.failures += Number(g.failures) || 0;
    if (canonical !== (g.member ?? null)) {
      entry.provider = g.provider ?? entry.provider;
      entry.model = g.model ?? entry.model;
    } else {
      if (!entry.provider && g.provider) entry.provider = g.provider;
      if (!entry.model && g.model) entry.model = g.model;
    }
    if (typeof g.connIds === "string" && g.connIds) {
      for (const id of g.connIds.split(",").filter(Boolean)) entry.connIds.add(id);
    }
  }

  // Explicit adapter rows (SQL-fetched apart): same adapterMap, never the
  // combo totals. A combo seen ONLY here still gets an entry (zeroed combo
  // stats + its adapterAttempts) so the data is not silently dropped.
  for (const g of adapterGroups) {
    if (!g?.combo) continue;
    const bucket = bucketFor(g.combo);
    const canonical = canonicalMember(g.combo, g.member ?? null);
    const adapter = adapterOf(g.combo, canonical, g.adapter ?? null);
    if (!adapter) continue;
    addAdapterGroup(bucket, canonical, adapter, g);
  }

  const combos = [...byCombo.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([combo, { totals, memberMap, adapterMap, inferredAttempts }]) => {
      const subCombos = nestedByName.get(combo);
      const req = requestByCombo.get(combo) || {};
      const members = [...memberMap.values()].map((entry) => {
        const err = latestError.get(`${combo}\u0000${entry.member ?? ""}\u0000`);
        return {
          member: entry.member,
          provider: entry.provider,
          model: entry.model,
          attempts: entry.attempts,
          successes: entry.successes,
          failures: entry.failures,
          failureRate: rateOrNull(entry.failures, entry.attempts),
          lastErrorStatus: err ? (err.status ?? null) : null,
          lastErrorAt: err ? (err.timestamp ?? null) : null,
          breaker: worstBreakerFor(breakers, entry.provider, entry.model),
          connections: memberConnections(entry.connIds, connectionsById),
        };
      });
      const adapterAttempts = [...adapterMap.values()]
        .map((entry) => {
          const err = adapterError.get(`${combo}\u0000${entry.member ?? ""}\u0000${entry.adapter ?? ""}`);
          return {
            adapter: entry.adapter,
            member: entry.member,
            attempts: entry.attempts,
            successes: entry.successes,
            failures: entry.failures,
            lastErrorStatus: err ? (err.status ?? null) : null,
            lastErrorAt: err ? (err.timestamp ?? null) : null,
          };
        })
        .sort((x, y) => String(x.adapter).localeCompare(String(y.adapter)) || String(x.member).localeCompare(String(y.member)));
      return {
        ...comboAggregate({
          combo, window: window.range, ...totals,
          requests: Number(req.requests) || 0,
          requestsSucceeded: Number(req.requestsSucceeded) || 0,
          // SQL already excluded explicit adapter rows; subtract the
          // legacy-inferred ones so legacyAttempts matches the members.
          legacyAttempts: Math.max(0, (Number(req.legacyAttempts) || 0) - inferredAttempts),
        }),
        members: members.sort((a, b) => (String(a.member) < String(b.member) ? -1 : 1)),
        adapterAttempts,
        // NIT-2: names only (zero new numbers) — the card explains that
        // traffic routed through a member-combo is counted on THAT card.
        ...(subCombos?.length ? { nestedSubCombos: subCombos } : {}),
      };
    });

  return {
    window,
    coverage: legacyWinners > 0 ? "partial" : "full",
    sources: {
      failuresRecorded: failureLines.length > 0,
      legacyWinnersWithoutCombo: legacyWinners,
      attributedRows: combos.reduce((s, c) => s + c.attempts, 0),
      truncated: Boolean(failureLinesTruncated),
      attributionEpoch: attributionEpoch ?? null,
      nestedCombos,
    },
    combos,
  };
}

/**
 * Read path used by GET /api/usage/combo-stats. Breaker/connection merges are
 * best-effort: a stats gap must never turn into a failed response (F12 pattern).
 */
export async function getComboStats(range) {
  const window = resolveWindow(range);
  if (!window) return null;
  const db = await getAdapter();
  const groups = fetchGroups(db, window);
  const { lines: failureLines, truncated } = fetchFailureLines(db, window);
  // NIT-1: "legacy" is defined against THIS install's attribution epoch, never
  // a fixed date — a row only predates attribution if attribution had begun.
  const attributionEpoch = fetchAttributionEpoch(db);
  const legacyWinners = countUnattributedWins(db, window, attributionEpoch);

  const requestStats = fetchRequestStats(db, window);
  const adapterGroups = fetchAdapterGroups(db, window);
  const adapterFailureLines = fetchAdapterFailureLines(db, window);

  let breakers = [];
  try { breakers = getAllCircuitBreakerStatuses() || []; } catch { breakers = []; }
  let connections = [];
  try { connections = await getProviderConnections(); } catch { connections = []; }
  // Folding inputs (combo config + node prefixes + adapter pool) are
  // best-effort: any failure leaves rows unfolded/labelled as written.
  let combosCfg = [];
  try { combosCfg = await getCombos(); } catch { combosCfg = []; }
  let nestedCombos = [];
  try { nestedCombos = findNestedCombos(combosCfg); } catch { nestedCombos = []; }
  let adapterPool = {};
  try { adapterPool = buildAdapterPoolByModel(await getSettings()); } catch { adapterPool = {}; }
  let resolvedMemberAliases = {};
  try {
    const providerNodes = await getProviderNodes().catch(() => []);
    resolvedMemberAliases = buildResolvedMemberAliases(combosCfg, providerNodes, adapterPool);
  } catch { resolvedMemberAliases = {}; }
  const configuredMembers = {};
  for (const c of combosCfg || []) {
    if (c?.name && Array.isArray(c.models)) configuredMembers[c.name] = c.models;
  }

  return assembleComboStats({
    window, groups, failureLines, failureLinesTruncated: truncated,
    legacyWinners, attributionEpoch, nestedCombos, breakers, connections,
    requestStats, resolvedMemberAliases, configuredMembers, adapterPool,
    adapterGroups, adapterFailureLines,
  });
}
