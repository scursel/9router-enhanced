// Combine per-account probe results into a single verdict.
//
// Review-only (audit round 5): no probe evidence ever yields an automatic
// remove or disable. Error text/codes cannot distinguish account failures
// from retired models (executors rewrite errors), and live catalogs are
// plan-filtered, paginated, cached or id-mapped, so they cannot prove it
// either. Unanimous not-found answers and plan evidence become a `review`
// suggestion; only the user's explicit decision acts (review.js).
// Any ok → ok. Any account/transient/capability/inconclusive result or
// blocked account vetoes everything (verdict "none"). Zero responding
// accounts → none.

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

  // Review-grade answers (including any plan evidence) block automatic
  // action: recorded for the user, never applied.
  const reviewResults = results.filter((r) => r.category === "review" || r.category === "not_in_plan");
  if (reviewResults.length > 0) {
    const onlyPlan = reviewResults.every(
      (r) => r.reasonCode === "possibly_not_in_plan" || r.category === "not_in_plan",
    );
    const first = reviewResults[0];
    return {
      verdict: "review",
      reasonCode: onlyPlan ? "possibly_not_in_plan" : "possibly_discontinued",
      status: first.status ?? null,
      accounts,
    };
  }

  // Every result is a not-found probe answer: a suggestion, never proof.
  if (results.every((r) => r.category === "not_found")) {
    const first = results[0];
    return { verdict: "review", reasonCode: "possibly_discontinued", status: first.status ?? null, accounts };
  }

  // Defensive fallback for unknown categories: never destructive.
  const first = results[0];
  return { verdict: "review", reasonCode: "possibly_discontinued", status: first.status ?? null, accounts };
}
