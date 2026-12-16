// Combine per-account probe results into a single verdict.
//
// Catalog-absence rule (audit round 4): error text/codes alone never
// remove or disable a model — executor rewrites proved they cannot
// distinguish account failures from retired models. Automatic REMOVE
// additionally requires independent evidence: the model is absent from
// EVERY eligible account's freshly fetched live catalog
// (`catalogAbsent`, computed by probe.js from per-account catalog
// fetches). Without that proof, unanimous not-found answers degrade to
// a `review` suggestion for the user.
//
// Plan evidence is NEVER automatic: not_in_plan answers (and review
// answers) always yield verdict "review" — only the user disables.
// Any ok → ok. Any account/transient/capability/inconclusive result or
// blocked account vetoes everything (verdict "none"). Zero responding
// accounts → none.

const BLOCKER_PRIORITY = ["account", "transient", "capability", "inconclusive"];

export function combineAccountResults({ results = [], vetoes = [], catalogAbsent = false } = {}) {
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

  // Every result is a not-found probe answer. Removal requires the
  // catalog-absence proof; anything else (missing/partial catalog,
  // model still listed, unknown categories) is only a suggestion.
  if (results.every((r) => r.category === "not_found")) {
    const first = results[0];
    if (catalogAbsent === true) {
      return { verdict: "remove", reasonCode: first.reasonCode ?? "model_not_found", status: first.status ?? null, accounts, catalogAbsent: true };
    }
    return { verdict: "review", reasonCode: "possibly_discontinued", status: first.status ?? null, accounts };
  }

  // Defensive fallback for unknown categories: never destructive.
  const first = results[0];
  return { verdict: "review", reasonCode: "possibly_discontinued", status: first.status ?? null, accounts };
}
