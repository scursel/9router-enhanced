# Verify CI Tests failure diagnosis for commit 60112627

## Goal
Independently verify whether the failed GitHub Actions "Tests" run on `scursel/9router-enhanced` for commit `60112627352b9a5cec90cbe10edd1928fd26e301` (`fix(models): advertise primary combo maxOutput for ordered fallback`) was caused by that commit's combo maxOutput changes, or by pre-existing CI environment/fixture issues.

## Coordinator's claimed diagnosis (challenge this)
- Gate: `node tests/__baseline__/verify-no-regression.mjs` reported 7 pass→fail.
- Failures:
  1. `tests/unit/cli-connect.test.js` — connect run() each tool inherits its OWN server model…
  2. `tests/unit/codex-stt-persisted-refresh.test.js` — uses the real persisted refresh service…
  3. `tests/unit/codex-stt-transport.test.js` — converts real stereo 48k WAV… (and 2 more in same file)
  4. `tests/unit/devin-cli-executor.test.js` — does not set XDG_CONFIG_HOME when DEVIN_MCP_SERVERS is absent
  5. `tests/unit/f2-model-alias-convention.test.js` — GET /api/models matches aliases… (timeout)
- Claimed causes: missing `ffmpeg` on runner (STT → 503), CLI fixture ENOENT/`crush.json`, inherited `XDG_CONFIG_HOME=~/.config` on runner, slow `/api/models` timeout.
- Claimed: none of the 7 assert on combo `maxOutput` / `aggregateComboCapabilities` / primary output policy.
- Claimed: same Tests job already failed on prior main commits (e.g. `0a8fbd76` on 2026-11-23) with overlapping failures.
- Run URL: https://github.com/scursel/9router-enhanced/actions/runs/46157122556
- Repo remote: `https://github.com/scursel/9router-enhanced.git` (NOT upstream `decolua/9router`).

## What you must do
1. Pull the failed run logs via `gh` against `scursel/9router-enhanced` (run `46157122556`) and extract the actual assertion/error messages for each of the 7 regressions — not just the gate titles.
2. Diff commit `60112627` (`git show 60112627 --stat` and relevant files) against those failing tests: decide if any failure is causally linked to the combo maxOutput / capabilities / `/v1/models` / dashboard combo changes.
3. Compare with at least one prior failed Tests run on main (e.g. run `45186487013` for `0a8fbd76`) — same 7 or different?
4. Optionally re-run the 7 failing tests locally (`TZ=UTC`, from `tests/`) if feasible without network credentials; note pass/fail and env (`ffmpeg` present?).
5. Do NOT change product code, CI workflow, or known-fails unless the evidence clearly shows the combo commit caused a real regression that needs a code fix. Prefer reporting.

## Deliverable (worker_done body)
A short verdict in this structure:
- **Verdict:** agree | partially agree | disagree (one line why)
- **Per-failure:** test name → real error → related to 60112627? yes/no → root cause
- **Prior main:** same failures already present? yes/no + evidence
- **Recommended action:** ignore / fix CI env / fix product code (be specific)
- **Confidence:** high/medium/low

Placement: this machine (local), the user named it.
