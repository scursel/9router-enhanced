# Audit the combo primary-maxOutput implementation (Codex GPT 6.2 Sol High)

## Placement
Placement: this machine (local), the user named Codex Sol 6.2 High via /orchestration.

## Role
You are **Codex** doing a **post-implementation audit** of the combo maxOutput fix. Read-only: do **not** edit files or commit. Use model **gpt-6.2-sol** at effort **high**.

## Plan (must match)
`docs/superpowers/plans/2026-11-28-combo-primary-maxoutput.md`

Earlier you gave **APPROVE WITH CHANGES**. Confirm those must-fixes were implemented correctly (or list gaps).

## What changed (review these)

- `open-sse/providers/capabilities.js` — `outputPolicy` (`primary`|`min`), provenance split in `refine`/`exact`, nested `primaryOutput`/`minOutput`, `comboOutputPolicyFromStrategy`
- `src/app/api/v1/models/route.js` — settings-based strategy → outputPolicy; JSDoc that context/maxOutput are independent
- `src/app/(dashboard)/dashboard/combos/page.js` — same policy from card strategy
- Tests: `tests/unit/combo-primary-maxoutput.test.js`, updates to `combo-capabilities*.test.js`, `v1-models-combo-context.test.js`

## Required checks

1. Read the diffs / current code against the plan (strategy contract, provenance at source, nested dual outputs, test matrix).
2. Run focused suite:
   ```bash
   cd tests && TZ=UTC npx vitest run \
     unit/combo-primary-maxoutput.test.js \
     unit/combo-capabilities.test.js \
     unit/combo-capabilities-parity.test.js \
     unit/combo-caps-resolver.test.js \
     unit/combo-member-level-suffix.test.js \
     unit/v1-models-combo-context.test.js \
     unit/capabilities.test.js \
     unit/output-limit-long-decode.test.js
   ```
3. Probe: ordered Claude+Workhorse → ~128k out / 65k ctx; reversed → 16k; clamp Workhorse 100k→16k; internal meta fields non-enumerable.
4. Security: no new SSRF/auth/credential issues; `resolveComboCaps` still safe.

## Deliverable
Verdict: **APPROVE / APPROVE WITH CHANGES / REJECT**.

If CHANGES or REJECT: ordered must-fix list before merge/commit. Note any residual risks (Hermes live, localBalance, Hydrogen). Portuguese or English OK; longer report in scratchpad; short summary in `worker_done`.

## Constraints
Read-only. No commits. No implementation.

Placement: this machine (local), the user named it.
