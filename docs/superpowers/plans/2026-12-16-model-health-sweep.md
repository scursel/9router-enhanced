# Model Health Sweep Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
> Executors: Muse Code and Cursor. You have no access to the conversation that produced this plan — the spec is the source of truth. Read `CLAUDE.md` and `open-sse/AGENTS.md` before starting. Revision 3 (after two Codex plan audits).

**Goal:** A per-provider "Test and clean models" button and an opt-in daily routine that probe every model slowly, remove discontinued models, disable not-in-plan models, never act on account/quota/transient errors, and fix the auto-import bugs found in the audit.

**Architecture:** An in-process service `src/lib/modelHealth/` probes each model on **each eligible account directly** through `handleChatCore` / `handleEmbeddingsCore`, without the account-selection loop, inside an AsyncLocalStorage **probe context** that every side-effecting site checks (usage, request logs, reactive catalog sync, executor caches/strikes, retries) and that captures the raw upstream status/code/message in memory for classification. Pure modules classify each failure and combine per-account results; actions are applied once, at the end, in a single synchronous DB transaction guarded by a provider lease. The button uses an admin-only dashboard route; the daily routine runs from the existing auto-import scheduler tick.

**Tech Stack:** Next.js App Router route handlers, plain ESM JavaScript, SQLite via `src/lib/db/driver.js` (`await getAdapter()`, then sync `db.transaction(fn)` — the callback must not `await`), vitest in `tests/`.

**Spec:** `docs/superpowers/specs/2026-12-16-model-health-sweep-design.md` — read it fully first.

## Global Constraints

- Branch `feat/model-health-sweep` off `main`. Conventional Commits. `node scripts/check-no-secrets.mjs` before each commit (pre-commit hook does it).
- Plain JS ESM. New code imports DB from `@/lib/db/index.js`. No hardcoded strings that exist in `open-sse/config/` or `open-sse/translator/schema/`.
- **No HTTP header, cookie or query parameter may put any request into probe mode.** Probe mode exists only via `runInProbeContext` called in-process.
- **Never persist, log or return raw upstream error text.** Persist/log/return only `reasonCode` (allowlist, Task 3) + numeric `status`. Raw text lives only inside the probe context for classification.
- Constants (`src/lib/modelHealth/constants.js`): `PROBE_DELAY_MS = 3000`; `CONFIRM_MIN_GAP_MS = 60000` measured from the **end** of pass 1; `ACCOUNT_STREAK_ABORT = 3`; `SUSPICIOUS_RATIO = 0.8`; `SUSPICIOUS_MIN_TESTED = 5`; `PROBE_TIMEOUT_MS = 15000`; `PROBE_SEMAPHORE_WAIT_MS = 5000`; `LEASE_TTL_MS = 10 * 60_000`.
- v1 probes kinds `llm` and `embedding` only; other kinds → `untestable_kind`, no upstream call.
- One upstream inference dispatch per (model, account) probe: no upstream retry, no URL fallback, no reactive refresh-and-retry, no redispatch.
- UI strings in English via `translate()`.
- Tests: `cd tests && TZ=UTC npx vitest run <file>`. Final gate: full suite + `node __baseline__/verify-no-regression.mjs` + every `tests/__baseline__/verify-*.mjs`.

## Deviations from the spec (planner's calls)

- **Usage/side-effect suppression via one AsyncLocalStorage probe context** instead of threading a flag through every handler and executor signature.
- **401/403 during a probe is not refreshed-and-retried** (one dispatch rule); the proactive `checkAndRefreshToken` before the call still runs and persists. A 401/403 after that is `account` → veto.
- **The old `POST /api/providers/[id]/test-models` route is deleted** (no UI caller; parallel routed probes).
- **Profile UI is a separate `AutoModelHealthCard`** right after `AutoModelImportCard`.
- **SSRF hardening of live discovery keeps admin-configured private endpoints working** by passing the connection's own configured origin as `trustedOrigins` to `fetchPublic` (`src/shared/utils/ssrfGuard.js:307`); every redirect out of it is still validated.

## Review Focus

1. **Only account is out of quota** → every model `none (quota)`, sweep `aborted`, nothing changed. (Task 9.)
2. **OAuth account with rotating refresh token** → proactive refresh persists the new token; a second sweep still authenticates. (Task 5.)
3. **Model is the only member of a combo** → combo untouched, listed in `combosSkipped`; the model is still actioned. (Task 8.)
4. **User re-imports a model the sweep removed** → tombstone cleared; next auto-import treats it as existing. (Task 13.)
5. **Button pressed while the daily routine sweeps the same provider** → 409 before any streaming; no double apply. (Task 10.)

---

### Task 0: Branch

- [ ] Work on the branch of the worktree you were given (rename it to `feat/model-health-sweep` with `git branch -m` if it has another name); root `npm install`; `cd tests && npm install`; `TZ=UTC npx vitest run` → record baseline counts.

---

### Task 1: Probe context and side-effect isolation

**Files:**
- Create: `open-sse/utils/probeContext.js`
- Modify (each site checks `isProbeContext()`):
  - `src/lib/db/repos/usageRepo.js` — `saveRequestUsage`, `trackPendingRequest` (~:208): no-op (async ones return a resolved promise).
  - `src/lib/db/repos/requestDetailsRepo.js:222` `saveRequestDetail`: resolved no-op.
  - `open-sse/utils/requestLogger.js:113` `createRequestLogger`: return the existing no-op logger shape; `logError` (~:230): no-op.
  - `open-sse/handlers/chatCore.js` ~:779 — skip `triggerReactiveModelSync`; ~:675-734 — skip the reactive 401/403 refresh-and-retry block; the `log.errorLine` raw-message lines (~:646-668, ~:760-763) print status only.
  - `open-sse/handlers/embeddingsCore.js` ~:96-123 — skip the auth retry.
  - `open-sse/utils/error.js` `parseUpstreamError` (~:60-89) — before formatting, `recordProbeUpstreamError({ status: response.status, code, message })` where `code = json.error?.code ?? json.code ?? json.error?.type ?? null` (strings only) and `message` = the unformatted upstream message; also when `executor.parseError` handles it (record `parsed.code ?? null`).
  - `open-sse/executors/base.js` ~:125 and ~:206 — in probe context behave as `skipUpstreamRetry: true` and do not try fallback URLs.
  - `open-sse/executors/commandcode.js` ~:133-135, `open-sse/executors/kiro.js` ~:458-460 and ~:579, `open-sse/executors/codex.js` ~:444-480, `open-sse/executors/antigravity.js` ~:325-341 — no retry/redispatch in probe context.
  - `open-sse/handlers/chatCore/nonStreamingHandler.js` ~:264-268 — in probe context do not print parser errors / raw bodies.
  - `open-sse/services/projectId.js` ~:128-143 — in probe context do not mutate the shared project-discovery cache (the probe calls `getProjectIdForConnection` inside the context, Task 5).
  - **Raw evidence capture must happen before executor parsing:** in `parseUpstreamError` read `bodyText`, extract `{ code, message }` from JSON first and call `recordProbeUpstreamError` **before** the `executor.parseError` early return (~:68-74), so executor overrides (`open-sse/executors/base.js` ~:104-106, `open-sse/executors/commandcode.js` ~:146-159) cannot drop the code. Errors produced locally (no upstream response: thrown fetch errors, local validation) record `{ status, code: null, message, local: true }`; the classifier never returns `discontinued`/`not_in_plan` for `local: true`.
  - State writes to skip in probe context: `open-sse/executors/antigravity.js` ~:331, ~:346; `open-sse/services/antigravity429Guard.js` ~:94-105; `open-sse/executors/deepseek-web.js` ~:897-902; `open-sse/executors/grok-cli.js` ~:109-110; `open-sse/executors/opencode.js` ~:199-207; `open-sse/executors/perplexity-web.js` ~:66. Before editing, grep all of `open-sse/executors/` and `open-sse/services/` for further writes (`updateProviderConnection`, `updateProviderCredentials` outside refresh, module-level `Map`/cache `set`, "strike") and add them to this list in the PR description.
- Test: `tests/unit/model-health-probe-context.test.js`

**Interfaces:**
- Produces (`open-sse/utils/probeContext.js`):
  - `runInProbeContext(fn: () => Promise<T>) → Promise<{ value: T, upstreamError: { status, code, message } | null }>`
  - `isProbeContext() → boolean`
  - `recordProbeUpstreamError({ status, code, message }) → void` (no-op outside a probe context; last write wins)

- [ ] **Step 1: Failing tests:** inside `runInProbeContext`: `saveRequestUsage`/`saveRequestDetail`/`trackPendingRequest` write nothing (temp `DATA_DIR` like `tests/unit/f8-export-import-disabledmodels.test.js`); `createRequestLogger` writes no file; `parseUpstreamError` on `{"error":{"code":"model_not_found","message":"m"}}` records `code:"model_not_found"`, `message:"m"`; context survives `await`; a concurrent call outside the context still writes. Real `handleChatCore` with a mocked transport returning 404 → `triggerReactiveModelSync` spy not called and **exactly one** upstream fetch; same with 401 → one fetch, no refresh attempt; `BaseExecutor` with a fallback URL list → one fetch; codex and antigravity executors on a retryable error → one fetch; real `BaseExecutor` and `CommandCode` `parseError` paths on `{"error":{"code":"model_not_found","message":"x"}}` → recorded `code:"model_not_found"`; malformed upstream JSON containing the sentinel `SENTINEL_SECRET_123` → the sentinel never reaches `console.*` (spy) nor any returned value.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS; full suite → no regression vs baseline (normal requests must be unaffected).
- [ ] **Step 5:** Commit `feat(model-health): add in-process probe context and isolate side effects`.

---

### Task 2: Extract account eligibility and credentials builder from `auth.js`

Pure refactor of `selectProviderCredentials` (`src/sse/services/auth.js:78-…`). Routing behavior must not change.

**Files:**
- Modify: `src/sse/services/auth.js`
- Test: `tests/unit/model-health-eligibility.test.js`

**Interfaces (exported from `src/sse/services/auth.js`):**
- `evaluateConnectionEligibility(connection, ctx) → { eligible: true } | { eligible: false, kind: "structural" | "blocked", reasonCode }` where `ctx = { providerId, model, requestedModel, excludeSet, antigravityQuotaCache, azurePoolOwnsModel, localBalanceLiveRate }`.
  - Evaluated in this order: `excludeSet` → structural (`excluded`); **structural first**: Azure deployment/pool not owning the model, Codex `enabledModels` not containing `requestedModel` (keep the requested-vs-resolved id distinction exactly as today); **then blocked**: `isModelLockActive` → `cooldown`; Antigravity quota exhausted → `quota`; local balance exhausted → `billing` (still push to `budgetBlocked` with its `summary` so the existing all-blocked response is unchanged); breaker open → `cooldown`.
- `buildCredentialsFromConnection(connection, { availableAccountCount }) → Promise<credentials>` — exactly today's return object (~:307-335), including resolved proxy fields, retry metadata and `availableAccountCount`.
- `listProbeAccounts(providerId, model, { requestedModel }) → Promise<{ accounts: Array<{ connection, credentials }>, vetoes: Array<{ connectionId, reasonCode }>, noAuth: boolean }>`
  - Active connections (respect `authType` filtering only if the caller passes it — probes don't); structural-ineligible ones are dropped; blocked ones become vetoes; a connection with no `apiKey`, `accessToken` nor `refreshToken` becomes a veto `auth`.
  - `FREE_PROVIDERS[providerId]?.noAuth` → one synthetic account built like today's noAuth branch **but using `override.proxyPoolId` directly, never calling `pickProxyPoolId`** (must not advance rotation).
  - No selection mutex, no sticky writes, no `recoverRateLimitLocks`, no preferred-connection logic.
- `hasUsableAccount(providerId) → Promise<boolean>` — noAuth provider or ≥1 active connection.
- `selectProviderCredentials` keeps `authType`, `excludeSet`, preferred pinning, Azure semantics, budget summaries, retry metadata and `availableAccountCount`, now calling the two extracted functions.

- [ ] **Step 1: Failing tests:** every eligibility branch and its order (structural beats blocked); `listProbeAccounts` for noAuth (spy: `pickProxyPoolId` not called), 2 active + 1 inactive, a credential-less connection → veto `auth`; no call to `updateProviderConnection`.
- [ ] **Step 2–4:** FAIL → implement → PASS; full suite → no regression (pay attention to every test touching `auth`, `account`, `fallback`, `sticky`, `azure`, `codex`, `antigravity`, `budget`).
- [ ] **Step 5:** Commit `refactor(auth): extract connection eligibility and credentials builder`.

---

### Task 3: Error classifier

**Files:**
- Create: `src/lib/modelHealth/constants.js` (Global Constraints numbers + `REASON_CODES`), `src/lib/modelHealth/patterns.js` (all patterns, structured codes, `PROVIDER_RULES`; the capability regex moves here from `src/app/api/models/test/ping.js`, which re-imports it), `src/lib/modelHealth/classify.js`
- Test: `tests/unit/model-health-classify.test.js`

**Interfaces:**
- `REASON_CODES` (frozen): `model_not_found, model_deprecated, not_in_plan, quota, rate_limited, billing, auth, permission, upstream_5xx, timeout, network, capability, gateway_no_credentials, cooldown, capacity, refresh_failed, untestable_kind, unknown, lease_lost`.
- `classifyProbeFailure({ providerId, modelId, status, code, message, local }) → { category: "discontinued"|"not_in_plan"|"account"|"transient"|"capability"|"inconclusive", reasonCode }`
- Rules, first match wins:
  1. **account** — status 401 → `auth`; 402 → `billing`; 429 → `rate_limited`; message mentions quota / insufficient balance / credits / billing / rate limit / api key / unauthorized / suspended / banned → that code; 403 not matched by rule 4 → `permission`.
  2. **transient** — status ≥ 500; status 0 or timeout/abort/ECONNRESET/ENOTFOUND/overloaded → `upstream_5xx` / `timeout` / `network`.
  3. **capability** — status 405 or the capability regex → `capability`.
  4. **not_in_plan** — `code` ∈ `STRUCTURED_PLAN_CODES` (e.g. `model_not_available_on_plan`, `plan_not_supported`), **or** the message is an explicit entitlement denial (`ENTITLEMENT_DENIAL_PATTERNS`, e.g. "not available on your (current) plan", "your plan does not include", "requires a (paid|pro|higher) plan", "not included in your subscription", "you do not have access to (the )?model") **and** mentions the model by exact token. Plan vocabulary alone ("upgrade", "tier") is not enough.
  5. **discontinued** — `code` ∈ `STRUCTURED_DISCONTINUED_CODES` (`model_not_found` → `model_not_found`; `model_deprecated`, `model_decommissioned` → `model_deprecated`), **or** the message mentions the model by exact token **and** a retirement phrase (does not exist / not found / deprecated / decommissioned / retired / no longer available).
  6. else **inconclusive** / `unknown`.
- **Exact token:** `modelId` matched with boundaries that exclude `[A-Za-z0-9._-]` on both sides, case-insensitive — `gpt-4` must not match inside `gpt-4o`. Structured evidence comes **only** from the `code` field, never from substrings of `message`.
- `PROVIDER_RULES = { commandcode: { structuredOnly: true }, codex: { structuredOnly: true } }` — for these, rules 4–5 accept only `code`.
- Status alone never yields `discontinued` / `not_in_plan`. `local: true` never yields them either (→ `inconclusive`/`unknown` unless rules 1–3 match).

- [ ] **Step 1: Failing `it.each` table** (`modelId = "gpt-x-1"` unless noted):
  - `404, null, "The model `gpt-x-1` does not exist"` → discontinued/model_not_found
  - `404, null, "Not Found"` → inconclusive/unknown
  - `400, "model_not_found", "whatever"` → discontinued/model_not_found
  - `400, null, "error code model_not_found"` (code only in text) → inconclusive/unknown
  - `400, null, "gpt-x-1 has been deprecated"` → discontinued/model_deprecated
  - `403, null, "gpt-x-1 is not available on your current plan"` → not_in_plan
  - `403, null, "Upgrade your tier to continue"` → account/permission
  - `403, null, "Forbidden"` → account/permission
  - `429, null, "quota exceeded for model gpt-x-1"` → account/rate_limited
  - `400, null, "You exceeded your current quota; gpt-x-1 does not exist on free tier"` → account/quota
  - `402, null, "Payment required"` → account/billing
  - `401, null, "invalid api key"` → account/auth
  - `503, null, "model gpt-x-1 not found upstream"` → transient/upstream_5xx
  - `400, null, "This model does not support chat completions"` → capability
  - modelId `gpt-4`, `404, null, "The model gpt-4o does not exist"` → inconclusive/unknown
  - provider `commandcode`, `404, null, "gpt-x-1 not found"` → inconclusive/unknown
  - provider `commandcode`, `400, "model_not_found", "x"` → discontinued/model_not_found
  - `0, null, "The operation was aborted due to timeout"` → transient/timeout
  - plus ≥ 5 real messages found in `open-sse/executors/*` or existing tests (Anthropic, Gemini, OpenRouter).
- [ ] **Step 2–4:** FAIL → implement → PASS; `unit/ping-reasoning-models-3010.test.js` PASS.
- [ ] **Step 5:** Commit `feat(model-health): add probe error classifier`.

---

### Task 4: Multi-account verdict

**Files:** Create `src/lib/modelHealth/verdict.js`; Test `tests/unit/model-health-verdict.test.js`

**Interfaces:**
- `combineAccountResults({ results: Array<{ connectionId, ok, category?, reasonCode?, status }>, vetoes: Array<{ connectionId, reasonCode }> }) → { verdict: "ok"|"remove"|"disable"|"none", reasonCode, status, vetoedBy?: "account"|"transient"|"capability"|"inconclusive"|"blocked"|"no_accounts", accounts: Array<{ connectionId, ok, reasonCode?, status }> }` — `status` is the deciding account's numeric status (null for vetoes/no_accounts); `accounts` passes every per-account status + reasonCode through to events, `SweepResult` and the UI.
  - any `ok` → `ok`; any veto → `none`/`blocked` (veto's reasonCode); no results → `none`/`no_accounts`; any `account`/`transient`/`capability`/`inconclusive` → `none` with that `vetoedBy` and reasonCode; all `discontinued` → `remove`; otherwise → `disable`.

- [ ] **Step 1: Failing tests:** `[quota, discontinued]` → none/account; `[discontinued] + veto cooldown` → none/blocked; `[discontinued, discontinued]` → remove; `[discontinued, not_in_plan]` → disable; `[not_in_plan]` → disable; `[ok, discontinued]` → ok; `[]` → none/no_accounts.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(model-health): combine per-account probe results`.

---

### Task 5: Read-only per-account probe

**Files:** Create `src/lib/modelHealth/probe.js`; Test `tests/unit/model-health-probe.test.js`

**Interfaces:**
- Consumes: Tasks 1–4; `getModelInfo` (same call as `src/sse/handlers/chat.js:353`, `{ resolveUpstreamId: true }`); `checkAndRefreshToken`, `updateProviderCredentials` (`src/sse/services/tokenRefresh.js`); `getProjectIdForConnection` (`open-sse/services/projectId.js:104`); `resolveAccountSemaphoreKey`, `resolveAccountSemaphoreMaxConcurrency`, `acquire`, `isSemaphoreCapacityError` (same imports `chat.js` uses ~:579-594); `handleChatCore` (`open-sse/handlers/chatCore.js:151`); `handleEmbeddingsCore` (`open-sse/handlers/embeddingsCore.js:26`); `FORMATS` from `open-sse/translator/`.
- Produces:
  - `probeModelOnAccount({ providerId, modelId, kind, account, signal }) → Promise<{ connectionId, ok, category?, reasonCode?, status }>`
  - `probeModelAllAccounts({ providerId, modelId, kind, signal }) → Promise<{ verdict, reasonCode, status, vetoedBy?, accounts: Array<{ connectionId, ok, category?, reasonCode?, status }> }>` — resolves `modelInfo` **once** (`getModelInfo(\`${providerId}/${modelId}\`, { resolveUpstreamId: true })`; provider mismatch via `resolveProviderId` → `none`/`unknown`), then `listProbeAccounts(modelInfo.provider, modelInfo.model, { requestedModel: modelId })`, then accounts **sequentially** passing `modelInfo` down, then `combineAccountResults`.
- `probeModelOnAccount({ ..., modelInfo })` steps:
  1. Uses the `modelInfo` resolved by the caller (never re-resolves).
  2. `credentials = await checkAndRefreshToken(provider, account.credentials)`. Throw, `refreshPersistFailed`, or still-expired unchanged credentials (`expiresAt` in the past and same `accessToken`) → `refresh_failed`. Antigravity/gemini-cli projectId exactly like `chat.js:524-530`.
  3. Acquire the account semaphore exactly like `chat.js:579-594`: `acquire(semaphoreKey, { maxConcurrency, timeoutMs: PROBE_SEMAPHORE_WAIT_MS, signal })` (`open-sse/services/accountSemaphore.js`). A rejection returns no release function — on capacity error → `{ category:"account", reasonCode:"capacity" }` and release **nothing**; after a successful acquire, release exactly once in `finally`.
  4. `signal = AbortSignal.any([callerSignal, AbortSignal.timeout(PROBE_TIMEOUT_MS)].filter(Boolean))` (callers such as `runImport` may pass `null`). Aborts map to `transient`/`timeout`.
  4b. `handleEmbeddingsCore` gains an optional `clientSignal` param (`open-sse/handlers/embeddingsCore.js:26-33`) propagated to its upstream fetch (~:82-89); normal callers unchanged.
  5. Steps 2–6 all run inside one `runInProbeContext` (so token refresh, projectId discovery and the core call are all covered). llm → `handleChatCore({ body: { model: \`${provider}/${model}\`, stream: false, max_tokens: 1024, messages: [{ role: "user", content: "hi" }] }, modelInfo, credentials, log: <silent logger>, connectionId, sourceFormatOverride: FORMATS.OPENAI, skipUpstreamRetry: true, clientSignal: signal, onCredentialsRefreshed: <persist like chat.js:699-705> })`; embedding → `handleEmbeddingsCore({ body: { model, input: "test" }, modelInfo, credentials, log, onCredentialsRefreshed })`. No `onRequestSuccess`.
  6. Success: `result.success` and `await result.response.json()` has ≥1 choice (or the reasoning-only soft-pass of `ping.js`), or `data[0].embedding` is an array. Failure: `classifyProbeFailure({ providerId, modelId, status: upstreamError?.status ?? result.status, code: upstreamError?.code ?? null, message: upstreamError?.message ?? result.error })`.
  7. Returned objects never include free text.
- Kinds other than llm/embedding → `{ verdict:"none", reasonCode:"untestable_kind" }`, no call.

- [ ] **Step 1: Failing tests** (cores mocked via `vi.mock`; also one test with the real `handleChatCore` + mocked transport):
  - success → ok; no call to `markAccountUnavailable`, `clearAccountError`, `updateProviderConnection`, breaker `recordSuccess/recordFailure`.
  - **Review Focus #2:** `checkAndRefreshToken` returns rotated `{ accessToken:"a2", refreshToken:"r2" }` → the probe uses `a2`; a second `probeModelOnAccount` with the stored connection reads `r2` (assert via the persistence mock).
  - `refreshPersistFailed` → `refresh_failed`, no upstream call.
  - semaphore capacity error → `capacity`, release called **zero** times; successful acquire → release called exactly once (success, failure and throw paths).
  - embedding probe with an aborted signal → upstream fetch receives the signal; result transient/timeout.
  - `getProjectIdForConnection` (antigravity) runs inside the probe context (spy on `isProbeContext()` from inside the mock → true).
  - caller signal aborted → transient/timeout, one or zero upstream calls.
  - `kind:"image"` → `untestable_kind`, cores never called.
  - 2 accounts: first 429, second model_not_found → verdict `none`.
  - no returned field contains the raw upstream message.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(model-health): add read-only per-account model probe`.

---

### Task 6: KV transaction helpers, tombstones, suspects, leases, rules, backup

**Files:**
- Modify: `src/lib/db/helpers/kvStore.js` — add sync `kvGetTx(db, scope, key)`, `kvSetTx(db, scope, key, value)`, `kvDeleteTx(db, scope, key)`, `kvListTx(db, scope)`; the async `makeKv` methods delegate to them.
- Create: `src/lib/db/repos/removedModelsRepo.js` (scope `removedModels`, key storageAlias, value `Array<{ id, type, reason: "discontinued"|"not_in_plan"|"user", at }>`)
- Create: `src/lib/db/repos/modelHealthSuspectsRepo.js` (scope `modelHealthSuspects`, key storageAlias, value `{ [modelId]: { verdict: "remove"|"disable", reasonCode, firstSeenAt, source: "sweep"|"import" } }`)
- Create: `src/lib/db/repos/providerLeaseRepo.js` (scope `providerLeases`, key providerId, value `{ owner, expiresAt }`)
- Create: `src/lib/modelHealth/rules.js` (settings `autoModelHealthRules = { [providerId]: { enabled, updatedAt } }`, `autoModelHealth = { enabled: false, lastRunAt: null, lastResult: null }`)
- Modify: `src/lib/db/repos/disabledModelsRepo.js`, `src/lib/db/repos/aliasRepo.js`, `src/lib/db/repos/combosRepo.js`, `src/lib/db/index.js` (re-exports; `exportDb`/`importDb` ~:99-131)
- Test: `tests/unit/model-health-repos.test.js`; extend `tests/unit/f8-export-import-disabledmodels.test.js`, `tests/unit/combo-remove-model.test.js`

**Interfaces (all re-exported from `@/lib/db/index.js` except rules):**
- Removed: `getRemovedModels(alias)`, `addRemovedModels(alias, entries)`, `clearRemovedModels(alias, ids | null)` (null = all), sync `addRemovedModelsTx(db, alias, entries)`, `getRemovedModelsTx(db, alias)`.
- Suspects: `getSuspects(alias)`, `setSuspects(alias, map)` (empty map deletes the row).
- Lease: `acquireProviderLease(providerId, owner, ttlMs) → boolean`, `renewProviderLease(providerId, owner, ttlMs) → boolean`, `releaseProviderLease(providerId, owner)`, sync `isLeaseHeldTx(db, providerId, owner) → boolean` (held and unexpired). Owners are unique: `${workflow}:${randomUUID()}` with workflow ∈ `health-manual|health-daily|import-manual|import-auto`.
- **Model generation counter** (kv scope `modelGenerations`, key `${alias}/${id}`, value integer): `getModelGenerationTx(db, alias, id) → number` (0 when absent), `bumpModelGenerationTx(db, alias, id)`. Every mutation of a model's presence/state increments it inside its own write — `addCustomModel` (including an identical same-id re-import, `aliasRepo.js:38-56`), `deleteCustomModel`, `disableModels`, `enableModels`, `addRemovedModels`, `clearRemovedModels`, and the Tx variants below. Wiped (not exported) by `importDb`.
- Tx helpers (async exports become wrappers): `disableModelsTx(db, alias, ids)`, `getDisabledTx(db, alias)`, `getCustomModelTx(db, alias, id, type)`, `deleteCustomModelTx(db, { providerAlias, id, type })`, `getModelAliasesTx(db)`, `deleteModelAliasesTx(db, names)`, `removeModelFromCombosTx(db, candidates, { skipIfEmptied }) → { combos: <today's return shape incl. judgeCleared>, skipped: Array<{ id, name }> }`. `removeModelFromCombos(candidates)` returns exactly today's shape (`combosRepo.js:216-279`, incl. judge clearing).
- Rules (`src/lib/modelHealth/rules.js`, serialized with the same promise-chain lock as `src/lib/modelImport/rules.js`): `getHealthRule(providerId)`, `listHealthRules()`, `saveHealthRule(providerId, { enabled })`, `getHealthSettings()`, `saveHealthSettings(patch)` (only `enabled`, `lastRunAt`, `lastResult`).
- `exportDb`/`importDb`: export + restore `removedModels`; wipe (not export) `modelHealthSuspects` and `providerLeases`.

- [ ] **Step 1: Failing tests:** generation increments on identical re-import, delete, disable, enable, tombstone add/clear; tombstones dedupe by `(id,type)`; suspects replace/delete; lease: second owner blocked, expired lease taken by new owner, old owner's renew then fails, wrong owner can't release; `removeModelFromCombosTx(skipIfEmptied:true)` leaves a single-member combo untouched and reports it; legacy `removeModelFromCombos` output unchanged (existing test green); two concurrent `saveHealthRule` both persist; export→import round-trips `removedModels`.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(db): add kv tx helpers, tombstones, suspects, leases and health rules`.

---

### Task 7: Live model listing with SSRF hardening

**Files:**
- Modify: `src/app/api/providers/[id]/models/route.js` — audit **every** discovery fetch in the file (incl. ~:166-170, ~:620-700, ~:712, ~:788-808): connection-configured URLs go through `fetchPublic(url, init, { trustedOrigins: [new URL(configuredBaseUrl).origin] })`; fixed vendor URLs (Codex/Gemini constants) keep plain `fetch` with `redirect: "error"`. Remove all logging of response bodies and raw exception messages throughout the file (log status + code only). Failures return an allowlisted `warningCode` (`discovery_http_error`, `discovery_network_error`, `discovery_blocked_url`, `discovery_bad_json`) instead of free-text `warning`; migrate `tests/unit/model-import-core.test.js:198-211` and every consumer of `warning` (`src/lib/modelImport/candidates.js`, `ImportModelsModal.js`) to `warningCode`.
- Modify: `src/lib/modelImport/candidates.js` — export `fetchLiveModels(providerId, { fetchImpl }) → Promise<{ models, connectionId, source }>` (the existing connection loop, unchanged behavior) and use it inside `listImportCandidates`.
- Test: `tests/unit/model-health-live-models.test.js`

- [ ] **Step 1: Failing tests:** configured `http://127.0.0.1:1234/v1` endpoint still fetched; a redirect from it to `http://169.254.169.254/` is refused; a failing upstream whose body contains `SENTINEL_SECRET_123` → sentinel absent from every `console.*` call and from the JSON response, which carries `warningCode`; `fetchLiveModels` tries up to `MAX_CONNECTION_ATTEMPTS` connections as today.
- [ ] **Step 2–4:** FAIL → implement → PASS; `unit/model-import-core.test.js`, `unit/model-import-routes.test.js` PASS.
- [ ] **Step 5:** Commit `fix(providers): validate redirects and stop logging bodies in live model discovery`.

---

### Task 8: Apply actions in one transaction

**Files:** Create `src/lib/modelHealth/apply.js`; Test `tests/unit/model-health-apply.test.js`

**Interfaces:**
- Consumes: Task 6 Tx helpers; `modelCandidates` (`src/shared/utils/comboModelLinks.js`); `resetComboRotation` (`open-sse/services/combo.js`); `getProviderAlias` / display alias resolution as the provider page does.
- Produces: `applySweepActions({ providerId, storageAlias, leaseOwner, actions: Array<{ id, type, source: "builtin"|"custom"|"live", action: "remove"|"disable", reasonCode, status, generation: number }>, suspects?: { alias, map } }) → Promise<{ removed, disabled, combosChanged, combosSkipped, aliasesRemoved, revalidationDropped, status: "applied"|"lease_lost" }>` — `generation` is `getModelGenerationTx` snapshotted when the sweep started; `suspects`, when given (daily mode), is written in the **same** transaction.
- Behavior: `const db = await getAdapter()`; everything below in **one** sync `db.transaction`:
  - `isLeaseHeldTx(db, providerId, leaseOwner)` false → write nothing, `status:"lease_lost"`.
  - Revalidate each action: drop (→ `revalidationDropped`) if `getModelGenerationTx(db, alias, id) !== action.generation`.
  - Write `suspects` (if given) via a sync `setSuspectsTx`.
  - `remove` + `custom` → `deleteCustomModelTx` (with `type`); `remove` + `builtin|live` → `disableModelsTx`; `disable` → `disableModelsTx`. Tombstone every applied action: reason `discontinued` for remove, `not_in_plan` for disable.
  - Aliases (only for `remove`): every alias whose value is any `modelCandidates(...)` name of the model → `deleteModelAliasesTx`.
  - Combos: one `removeModelFromCombosTx(db, allCandidates, { skipIfEmptied: true })`.
  - After commit: `resetComboRotation(name)` per changed combo.

- [ ] **Step 1: Failing tests** (temp DATA_DIR): custom remove → record (right `type`) deleted, tombstone, alias deleted; builtin remove → disabled + tombstone; disable → disabled + tombstone `not_in_plan`; **Review Focus #3**; lease not held → nothing written (suspects included); identical same-id re-import after the snapshot → dropped; a throw inside the transaction (inject) → DB unchanged. Run the rollback test under the default adapter and, if `driver.js` lets tests force one, under `sql.js` as well.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(model-health): apply sweep actions atomically under lease`.

---

### Task 9: Sweep orchestrator

**Files:** Create `src/lib/modelHealth/models.js`, `src/lib/modelHealth/sweep.js`; Test `tests/unit/model-health-sweep.test.js`

**Interfaces:**
- `listModelsToTest(providerId) → Promise<{ storageAlias, models: Array<{ id, type, kind, source: "builtin"|"custom"|"live" }> }>` — built-ins (`getModelsByProviderId`) + custom (`providerAlias === storageAlias`) + for `LIVE_CATALOG_PROVIDERS` and compatible providers the `fetchLiveModels` list (Task 7); minus disabled; deduped by id (custom wins over live, builtin wins over live).
- `runModelHealthSweep({ providerId, mode: "manual"|"daily", leaseOwner, signal, onEvent, deps }) → Promise<SweepResult>`
  - `SweepResult = { providerId, storageAlias, status: "applied"|"aborted"|"suspicious"|"cancelled"|"busy"|"no_accounts"|"lease_lost", abortReason?, ok: string[], removed, disabled, suspects: Array<{ id, verdict, reasonCode }>, inconclusive: Array<{ id, reasonCode }>, untestable: string[], combosChanged, combosSkipped, aliasesRemoved }`
  - Events: `start{total}`, `testing{id,pass}`, `tested{id,pass,verdict,reasonCode}`, `aborted{reasonCode}`, `applying`, `done{result}`; listener errors swallowed.
- Algorithm:
  1. The caller passes a `leaseOwner` it already acquired (routes/daily acquire **before** anything else) and **releases it in its own `finally`**. If absent, the sweep acquires one itself (failure → `busy`) and releases it in its `finally`.
  2. `hasUsableAccount` false → `no_accounts`.
  3. Snapshot each model's `generation`. Renew the lease after every model in **both** passes and every 30 s while waiting. Pass 1: sequential, `PROBE_DELAY_MS` between models; after each model `renewProviderLease` — false → `lease_lost`, stop, nothing applied. Warm-up (first model) `none` with `vetoedBy` ∈ {account, transient, blocked} → `aborted`. `ACCOUNT_STREAK_ABORT` consecutive `vetoedBy:"account"` → `aborted`. `signal.aborted` → `cancelled`.
  4. Candidates = `remove`/`disable`. `candidates/tested > SUSPICIOUS_RATIO` and `tested >= SUSPICIOUS_MIN_TESTED` → `suspicious`, nothing applied.
  5. **manual:** wait until `CONFIRM_MIN_GAP_MS` after pass 1 **ended** (renewing the lease while waiting), re-probe candidates; keep identical verdicts.
     **daily:** load suspects. A candidate whose suspect entry has the same verdict **and `firstSeenAt` on an earlier local calendar day** → confirmed. New candidate → add suspect (`source:"sweep"`). Suspect not a candidate today (ok or none) → delete. The new suspects map is **not** written here.
  6. `applySweepActions({ ..., leaseOwner, suspects })` (daily passes the new map; it is committed with the actions under the lease check even when there are zero actions); propagate `lease_lost`. When the sweep ends early (aborted/suspicious/cancelled) no suspects are written.

- [ ] **Step 1: Failing tests** (fake `sleep`/`now`):
  - **Review Focus #1:** every probe `none/account/quota` → `aborted`, apply never called.
  - events and `SweepResult` entries carry `status` and per-account `{ connectionId, status, reasonCode }`.
  - warm-up transient → aborted; 3-streak → aborted; 6 models / 5 candidates → suspicious.
  - manual: pass 2 starts ≥ 60 000 ms after pass 1 ends; confirmed → applied; ok in pass 2 → not applied.
  - daily: day 1 → suspect only; day 1 "run now" again same day → still not applied; day 2 same verdict → applied + suspect removed; day 2 ok → suspect removed.
  - renew returns false mid-run → `lease_lost`, nothing applied.
  - `signal` aborted → cancelled. Untestable kinds never probed.
  - `listModelsToTest`: live-only model gets `source:"live"`; disabled excluded.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(model-health): add sequential sweep with confirmation, breakers and lease`.

---

### Task 10: Admin-only routes (button backend) and removal of the old route

**Files:**
- Create: `src/lib/auth/requireDashboardAdmin.js`
- Create: `src/app/api/models/health/[providerId]/route.js`, `src/app/api/models/health/[providerId]/rule/route.js`
- Modify (require `requireDashboardAdmin`, 403 otherwise): `src/app/api/models/import/[providerId]/route.js` POST; `src/app/api/models/import/auto/route.js` POST (signature becomes `POST(request)`); `src/app/api/models/import/[providerId]/rule/route.js` PUT and DELETE; `src/app/api/models/custom/route.js` POST/PUT/DELETE; `src/app/api/models/disabled/route.js` POST/DELETE. Update the existing fixtures that call these handlers to send a valid dashboard cookie (`tests/unit/model-import-routes.test.js` ~:179-184, ~:375 and any other test that calls them — grep `models/custom/route`, `models/disabled/route`, `import/auto/route`, `rule/route`).
- Modify: `src/dashboardGuard.js` — export `hasTrustedPeerHeaders`.
- Delete: `src/app/api/providers/[id]/test-models/route.js`, `tests/unit/provider-test-models-routing.test.js`, `tests/unit/f1-test-models-selffetch.test.js`. Update stale references in `src/app/api/v1/audio/voices/route.js:9` and `tests/unit/f10-v1-voices-info.test.js:17`.
- Test: `tests/unit/model-health-route.test.js`

**Interfaces:**
- `requireDashboardAdmin(request) → Promise<boolean>`: true iff
  - the `auth_token` cookie passes `verifyDashboardAuthToken` (`src/lib/auth/dashboardSession.js:48`), **or**
  - settings `requireLogin === false` **and** `hasTrustedPeerHeaders(request)` **and** `isLocalRequest(request)` (`src/dashboardGuard.js:170`) — in **every** environment, so the development Host fallback (`dashboardGuard.js:158-165`) never grants admin — **and** `extractClientKey(request)` (`src/shared/utils/clientKey.js:29`) is null **and** no `Authorization` header **and** no `x-9r-cli-token` header.
- `POST /api/models/health/[providerId]`: `isKnownProvider` → 404; not admin → 403; `acquireProviderLease(providerId, "health-manual:"+uuid, LEASE_TTL_MS)` false → JSON 409 `{ error: "already_running" }` **before** creating the stream; then stream NDJSON from `runModelHealthSweep({ mode:"manual", leaseOwner, signal: request.signal })`; release the lease in the stream's `finally`.
- `GET /api/models/health/[providerId]` (admin): `{ rule, removed, suspects: Object.keys(...) with verdict/reasonCode }`.
- `PUT /api/models/health/[providerId]/rule` (admin) body `{ enabled: boolean }` → `saveHealthRule`.

- [ ] **Step 1: Failing tests:** API key via Bearer, `x-api-key`, `x-goog-api-key`, `?key=` → 403; `x-9r-cli-token` only → 403; `requireLogin:false` + `x-9r-via-proxy` → 403; `requireLogin:false` + remote peer → 403; spoofed `Host: localhost` from a non-loopback peer in production mode → 403; `NODE_ENV=development` + `requireLogin:false` + `Host: localhost` without trusted peer headers → 403; custom/disabled/rule mutations without admin → 403; valid cookie → 200 NDJSON ending with `done`; unknown provider → 404; **Review Focus #5:** lease held → 409 and the sweep is never called; import POST without admin → 403.
- [ ] **Step 2–4:** FAIL → implement → PASS. `grep -rn "test-models" src tests open-sse cli --include=*.js | grep -v ".next-cli-build"` → empty.
- [ ] **Step 5:** Commit `feat(model-health): add admin-only sweep routes; drop parallel test-models route`.

---

### Task 11: Provider page UI

**Files:** Create `src/app/(dashboard)/dashboard/providers/[id]/ModelHealthSection.js`; Modify `src/app/(dashboard)/dashboard/providers/[id]/page.js` (mount next to the models list; after a sweep call the existing `fetchCustomModels`, `fetchDisabledModels`, `fetchCombos`, `fetchAliases`).

- Button "Test and clean models" → confirm dialog with exactly: "Each model is tested one at a time. Discontinued models are removed, models outside your plan are disabled. Quota, account and connection errors never change anything." → progress (model, pass 1/2, counters) → summary grouped as removed / disabled / inconclusive / untestable / combos changed / combos skipped (would be emptied) / aliases removed, with `reasonCode` + status. Closing aborts the fetch. 409 → "A sweep or import is already running for this provider". Toggle "Test daily" → rule PUT. Show current suspects ("will be confirmed on the next daily run").
- [ ] **Step 1:** `npx eslint` on the touched files → clean.
- [ ] **Step 2:** Manual check with `PORT=20128 npm run dev`: run a sweep on a provider with a test account; verify progress, summary, list refresh, toggle persistence.
- [ ] **Step 3:** Commit `feat(dashboard): add model health button and daily toggle`.

---

### Task 12: Daily routine and Profile card

**Files:**
- Create: `src/lib/modelImport/dailyDue.js`, `src/lib/modelHealth/daily.js`, `src/app/api/models/health/auto/route.js`, `src/app/(dashboard)/dashboard/profile/AutoModelHealthCard.js`
- Modify: `src/lib/modelImport/autoImport.js` (`isAutoImportDue` delegates to `isDailyRunDue`), `src/lib/modelImport/scheduler.js`, the profile page (render the card after `AutoModelImportCard`), `src/app/api/settings/route.js` (~:64-149: strip `autoModelHealth` and `autoModelHealthRules` from PATCH bodies)
- Test: extend `tests/unit/model-import-scheduler.test.js`; create `tests/unit/model-health-daily.test.js`

**Interfaces:**
- `isDailyRunDue({ enabled, lastRunAt }, hour, now) → boolean` — today's `isAutoImportDue` logic; existing tests unchanged and green.
- `runAllHealthSweeps(deps) → Promise<{ busy: true } | { at, providers: Array<{ providerId, status, abortReason?, removed: number, disabled: number, suspects: string[], inconclusive: number }> }>` — module single-flight; per enabled rule, sequentially: acquire lease `health-daily:<uuid>` (busy → `status:"busy"`), `runModelHealthSweep({ mode:"daily", leaseOwner })`, release the lease in a `finally`, each provider in its own try/catch (`status:"error"`, `abortReason:"sweep_failed"`); persist `lastResult` (codes/counts/ids only) via `saveHealthSettings`; leave `lastRunAt` unchanged if every provider is `aborted`/`no_accounts`/`busy`/`error`.
- Scheduler `tick()`: module `ticking` guard; run auto-import if due, **then** health if `isDailyRunDue(autoModelHealth, autoModelImport.hour ?? 4, now)` — independent of `autoModelImport.enabled`.
- `GET /api/models/health/auto` (admin) → settings + rules; `PUT` (admin) body `{ enabled }` → `saveHealthSettings`; `POST` (admin) → run now (409 when busy).
- Card: global toggle, enabled providers, last run per provider (codes, counts), suspect ids per provider, "Run now".

- [ ] **Step 1: Failing tests:** tick order import→health; overlapping ticks run once; health runs with import disabled; all-aborted keeps `lastRunAt`; one provider throwing doesn't stop the next; persisted `lastResult` has no free-text fields; settings PATCH with `autoModelHealth` doesn't change it.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(model-health): add opt-in daily sweep and profile card`.

---

### Task 13: Auto-import audit fixes

**Files:** `src/shared/utils/importProviderModels.js`, `src/lib/modelImport/candidates.js`, `src/lib/modelImport/autoImport.js`, `src/lib/modelImport/runImport.js`, `src/lib/modelImport/internal.js`, `src/app/api/models/import/[providerId]/route.js`, `src/app/api/models/import/auto/route.js`, `src/app/api/models/custom/route.js`, `src/app/api/models/disabled/route.js`, `src/app/(dashboard)/dashboard/providers/[id]/ImportModelsModal.js`, `src/app/(dashboard)/dashboard/profile/AutoModelImportCard.js`
**Tests:** extend `unit/model-import-core.test.js`, `unit/model-import-routes.test.js`, `unit/model-import-scheduler.test.js`, `unit/import-provider-models.test.js`

Each item: failing test first.
1. **Removed model comes back (bug #1):** `buildImportCandidates({ ..., removedIds: Set })` marks `removed: true`; `applyImportFilters` with `onlyNew` excludes `removed`; `listImportCandidates` passes `getRemovedModels(storageAlias)` ids. Fix the misleading comment in `autoImport.js`.
2. **Tombstone maintenance:** `DELETE /api/models/custom` → `addRemovedModels(alias, [{ id, type, reason:"user" }])`; `POST /api/models/custom` → `clearRemovedModels(alias, [id])`; `DELETE /api/models/disabled` → `clearRemovedModels(alias, id ? [id] : null)`; manual import POST clears tombstones for each imported id. **Review Focus #4.**
3. **Modal:** `removed` candidates show a "Removed" badge, are selectable, excluded by "only new".
4. **No usable account (bug #2):** `runAutoImportForProvider` → `{ providerId, skipped: "no_accounts" }` when `hasUsableAccount` is false.
5. **Test-first uses the probe (bug #3):** `runImport({ providerId, storageAlias, ... })` — both callers pass `providerId`; `testFirst` calls `probeModelAllAccounts({ providerId, modelId, kind, signal })`; `failed` entries become `{ id, verdict, reasonCode, accounts: [{ connectionId, status, reasonCode }] }`; events carry `reasonCode` + `status` (migrate `ImportModelsModal.js` ~:197, ~:201 from `event.error` to `reasonCode`/`status`, and the mocked-ping tests in `unit/model-import-core.test.js` to the probe mock). `runAutoImportForProvider` keeps these sanitized per-model failures (`failures: [{ id, verdict, reasonCode, accounts }]`) instead of only counts (`autoImport.js:67-69`), and they are persisted in `lastResult`. Auto-import uses `concurrency: 1`; manual keeps `IMPORT_TEST_CONCURRENCY`. Auto-import stores `remove`/`disable` verdicts as suspects (`source:"import"`); a later-local-day identical verdict → `addRemovedModels` and suspect cleared; an intervening `ok` or `none` clears the suspect. Apply the suspicious-ratio guard per provider before writing any import tombstone. All suspect/tombstone writes from auto-import go through one transaction that first checks `isLeaseHeldTx` for its `import-auto` lease.
6. **Codes, not raw errors:** `runAutoImportForProvider`/`runAllAutoImports` persist and log `errorCode` (`candidates_failed` | `import_failed` | `sweep_failed`); `allProvidersErrored` uses `errorCode`; `src/app/api/models/import/auto/route.js:28-29` returns `errorCode`; `AutoModelImportCard` renders codes.
7. **Lease:** manual import POST acquires `import-manual:<uuid>` before streaming (409 when busy) and releases in `finally`; each auto-import provider run acquires `import-auto:<uuid>` (`skipped:"busy"`), renewing after each model.
8. **`internal.js`:** stop sending `Authorization: Bearer <first api key>`; keep `x-9r-cli-token`; test asserts no `Authorization` header and that candidate listing still works.

- [ ] **Step 1:** Write all failing tests. **Step 2:** FAIL. **Step 3:** Implement 1–8. **Step 4:** the four import test files PASS.
- [ ] **Step 5:** Commit `fix(model-import): tombstones, account check, read-only test-first, leases, no raw errors`.

---

### Task 14: Release hygiene and full verification

- [ ] **Step 1:** `CHANGELOG.md` entry under the next unreleased root version: features, fixes (auto-import #1–#3, raw error persistence, discovery redirects/logging), removal (`test-models` route), security notes (admin-only routes, no probe header, no raw upstream text persisted, import routes now admin-only).
- [ ] **Step 2:** `npx eslint .` → no new errors.
- [ ] **Step 3:** `cd tests && TZ=UTC npx vitest run && node __baseline__/verify-no-regression.mjs` → no regression; every `tests/__baseline__/verify-*.mjs` → PASS.
- [ ] **Step 4:** `npm run build` → succeeds.
- [ ] **Step 5:** `node scripts/check-no-secrets.mjs --range main..HEAD` → clean.
- [ ] **Step 6:** Commit `docs(changelog): model health sweep`. Do **not** push or open a PR unless the user asks.
- [ ] **Step 7:** PR description (when asked): executor side-effect audit (Task 1), security notes, and the spec's "decisão minha" items plus this plan's deviations.
