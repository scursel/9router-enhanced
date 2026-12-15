# Audit the combo primary-maxOutput fix plan (Codex GPT 6.2 Sol High)

## Placement
Placement: this machine (local), the user named Codex Sol 6.2 High via /orchestration.

## Role
You are **Codex** reviewing an implementation plan. Read-only: do **not** edit code or implement. Model expectation: GPT **6.2 Sol**, effort **high**.

## Plan to audit
Full path (must read completely):

`docs/superpowers/plans/2026-11-28-combo-primary-maxoutput.md`

## Prior evidence (do not re-litigate unless you find contradictions)

Hermes mid-stop on Workhorse-containing combos:

- Root cause: `aggregateComboCapabilities` takes **MIN** `maxOutput`; enhanced.2 set Basalt/Workhorse exact `maxOutput: 16384` → combo advertises 16k (was 64k via DEFAULT/pattern).
- enhanced.3 amplifies (`thinking_levels`, measured ctx flipping limitsKnown).
- Claude Code confirmed; on 4-update review also noted: (a) `.8` localBalance 402 fails over to next combo member (can land on Workhorse), (b) `.1` strip makes `(high)` seats hit exact 16k, (c) Hydrogen long-decode hop failure can also emit `length` mid-stream (separate).
- Suggested direction (both coordinator + Claude): keep per-member clamp; advertise **primary** maxOutput; keep context **MIN**; split limitsKnown ctx vs output.

## What to deliver

1. Verdict: **APPROVE / APPROVE WITH CHANGES / REJECT** the plan.
2. Concrete issues: wrong file, missing test, unsafe API change, race with `/v1/models` `resolveComboCaps`, nested-combo primary definition bugs, round-robin/smart pitfalls.
3. Must-fix list before implementation (ordered).
4. Nice-to-haves.
5. Security notes if any (none expected; still check).
6. Portuguese or English OK; keep it pointed. Put a longer report in scratchpad if needed; summary in `worker_done`.

## Constraints
- Read-only. No commits. No implementation.
- Cite code paths when rejecting a step.
- Verify plan claims against current tree (`open-sse/providers/capabilities.js` aggregate, `outputLimit.js`, `src/app/api/v1/models/route.js`).

Placement: this machine (local), the user named it.
