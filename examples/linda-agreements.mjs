import { randomUUID } from "node:crypto";

export function deadlineState(dueAt, now = Date.now()) {
  if (!dueAt) return;
  const remaining = Date.parse(dueAt) - now;
  return remaining <= 0 ? "overdue" : remaining <= 86_400_000 ? "soon" : "scheduled";
}

export function validateDeadline(input, action, state) {
  const dueAt = input.dueAt ?? (["propose-terms", "counter-terms"].includes(action) ? state.terms?.dueAt : undefined);
  if (dueAt === undefined) return;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(dueAt) ||
      !(Date.parse(dueAt) > Date.now()) || new Date(dueAt).toISOString().slice(0, 19) !== dueAt.slice(0, 19)) {
    return { status: 400, error: "Choose a future deadline in UTC, or propose an extension." };
  }
}

export function proposal(input, by, previous, disposition) {
  return {
    id: randomUUID(), by, text: input.terms.trim(), status: "proposed",
    condition: input.condition?.trim() ?? (previous?.status === "declined" ? undefined : previous?.condition),
    dueAt: input.dueAt ?? previous?.dueAt,
    // Rejecting a change must never revive an old link or bypass an agreed condition.
    reopened: !!(previous?.reopened || previous?.status === "agreed" || previous?.dueAt ||
      ["accepted", "delegated", "expired"].includes(disposition)),
  };
}

export function reviewOffers(terms, disposition, deadline) {
  const intervene = ["decline-duty", "escalate-duty"];
  if (deadline === "overdue" || terms?.status === "unresolved") {
    return ["propose-terms", "counter-terms", ...intervene];
  }
  if (terms?.status === "proposed") {
    return terms.by === "approver" ? ["accept-terms", "counter-terms", "reject-terms", ...intervene] :
      ["agree-duty", "propose-terms", ...intervene];
  }
  if (terms?.status === "agreed" && terms.condition && !terms.evidence) {
    return ["record-evidence", "propose-terms", "counter-terms", ...intervene];
  }
  const offers = ["confirm", "decline", "request-changes", "raise-concern"];
  if (disposition === "pending") offers.push("accept-duty", "decline-duty", "propose-terms");
  else if (disposition) offers.push("propose-terms", "counter-terms");
  if (disposition) offers.push("escalate-duty");
  return offers;
}
