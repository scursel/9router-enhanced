# Confirm combo Workhorse maxOutput regression (read-only audit)

## Placement
Placement: this machine (local), the user named it via /orchestration.

## Role
You are an independent reviewer (Claude Code). Do **not** edit files. Verify or refute the coordinator's conclusions with code evidence and a small reproduction. Report in Portuguese.

## Repo
`/home/botscursel/projetos coding/9router-enhanced` (current worktree). Commits of interest:
- `5d5b9dcd` — `fix(models): preserve Basalt vision routing and output limits` (v0.5.123-enhanced.2)
- `4122d1cb` — `fix(models): publish measured Workhorse context and combo thinking levels` (v0.5.123-enhanced.3)

## Coordinator conclusions to verify

1. Hermes “stops mid-way” on **combo models** is not a broken SSE/combo loop; it is an **advertised (and clamped) output ceiling** problem.
2. The severe regression is mainly combos that include Workhorse/Basalt `qwen38-gguf-mtp` / `-vision`.
3. **enhanced.2** added exact `MODEL_CAPABILITIES` with `maxOutput: 16384` for those ids. Before, the qwen3 pattern gave ~`maxOutput: 64000`.
4. `aggregateComboCapabilities` takes **MIN** of `maxOutput` among `limitsKnown` members, so Claude+Workhorse advertises **16384** instead of ~64000/128000.
5. `/v1/models` exposes that as `max_completion_tokens`; Hermes/clients that honor it (or gateway `clampOutputTokens` on the Workhorse member) cut long turns mid-response (`finish_reason: length` / max_tokens).
6. **enhanced.3** amplifies by publishing combo `thinking_levels` and by `resolveCaps` marking members `limitsKnown` from measured `contextWindow` alone (can pull unrelated combos down if a member gets a low measured/listed maxOutput).
7. Cloud-only combos (no Workhorse) are unaffected by the 16k Basalt ceiling.
8. Suggested fix (do **not** implement): keep per-member `clampOutputTokens`; change combo **discovery** so `maxOutput`/`max_completion_tokens` uses the **primary member** (or MAX), while `contextWindow` can stay MIN.

## Required evidence
- Cite the exact code paths (`capabilities.js` aggregate MIN, Basalt caps, `/v1/models` combo fields, `outputLimit.js` clamp).
- Run a small Node reproduction comparing:
  - Claude + Workhorse (`qwen38-gguf-mtp`) → advertised maxOutput
  - Claude + pattern-like qwen (e.g. `qwen3-32b`) → stand-in for pre-exact behavior
  - Claude + GPT Sol (cloud-only) → control
- Optionally run: `TZ=UTC npx vitest run unit/v1-models-combo-context.test.js` from `tests/` (report pass/fail; failures are findings, not Task failure).

## Deliverable
A short verdict: **CONFIRMA / PARCIAL / REFUTA** each numbered conclusion (1–8), with evidence. End with: is the “só combos com Workhorse” answer accurate as the typical case? Any stronger alternative root cause for Hermes mid-stop?

## Constraints
- Read-only: no commits, no file edits, no pushes.
- Do not implement the fix.
- Stay in this worktree.

Placement: this machine (local), the user named it.
