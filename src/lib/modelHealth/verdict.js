// Combine per-account probe results into a single verdict.
// Spec: any eligible account ok → ok. Otherwise act only when EVERY eligible
// account gave a definitive model answer: all discontinued → remove; any
// not_in_plan among definitive answers → disable. Any veto (blocked account
// from eligibility, or an account/transient/capability/inconclusive result)
// or zero responding accounts → none, and the sweep changes nothing.
// A `review` result (probably discontinued / probably not in plan, but no
// allowlisted signature) blocks any automatic action: mixed review +
// definitive answers, or all-review answers, yield verdict "review" —
// recorded for the user to decide, never applied.

const BLOCKER_PRIORITY = ["account", "transient", "capability", "inconclusive"];

export function combineAccountResults({ results = [], vetoes = [] } = {}) {
  const accounts = results.map((r) => {
    const entry = { connectionId: r.connectionId, ok: r.ok === true, status: r.status ?? null };
    if (r.reasonCode) entry.reasonCode = r.reasonCode;
    return entry;
  });

  const okResult = results.find((r) => r.ok === true);
  if (okResult) {
    return { verdict: "ok", reasonCode: okResult.reasonCode ?? null, status: okResult.status ?? null, accounts };
  }

  if (vetoes.length > 0) {
    return {
      verdict: "none",
      reasonCode: vetoes[0].reasonCode ?? "cooldown",
      status: null,
      vetoedBy: "blocked",
      accounts,
    };
  }

  if (results.length === 0) {
    return { verdict: "none", reasonCode: "no_accounts", status: null, vetoedBy: "no_accounts", accounts };
  }

  for (const category of BLOCKER_PRIORITY) {
    const blocker = results.find((r) => r.category === category);
    if (blocker) {
      return {
        verdict: "none",
        reasonCode: blocker.reasonCode ?? "unknown",
        status: blocker.status ?? null,
        vetoedBy: category,
        accounts,
      };
    }
  }

  // Any review-grade answer blocks automatic action (unanimity of
  // signature-proven answers is required to remove/disable).
  const reviewResults = results.filter((r) => r.category === "review");
  if (reviewResults.length > 0) {
    const onlyPlan = reviewResults.every((r) => r.reasonCode === "possibly_not_in_plan");
    const first = reviewResults[0];
    return {
      verdict: "review",
      reasonCode: onlyPlan ? "possibly_not_in_plan" : "possibly_discontinued",
      status: first.status ?? null,
      accounts,
    };
  }

  // Every result is a definitive model answer (discontinued and/or not_in_plan).
  if (results.every((r) => r.category === "discontinued")) {
    const first = results[0];
    return { verdict: "remove", reasonCode: first.reasonCode ?? "model_not_found", status: first.status ?? null, accounts };
  }

  const planResult = results.find((r) => r.category === "not_in_plan") || results[0];
  return { verdict: "disable", reasonCode: planResult.reasonCode ?? "not_in_plan", status: planResult.status ?? null, accounts };
}
