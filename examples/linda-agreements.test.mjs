import assert from "node:assert/strict";
import test from "node:test";
import { deadlineState, proposal, reviewOffers } from "./linda-agreements.mjs";

test("the deadline reminder starts one day before expiry and expiry takes precedence", () => {
  const due = "2030-01-02T00:00:00Z";
  const end = Date.parse(due);
  assert.equal(deadlineState(undefined), undefined);
  assert.equal(deadlineState(due, end - 86_400_001), "scheduled");
  assert.equal(deadlineState(due, end - 86_400_000), "soon");
  assert.equal(deadlineState(due, end), "overdue");
  for (const status of ["proposed", "agreed", "unresolved"]) {
    const offers = reviewOffers({ status, condition: "Audit" }, "conditional", "overdue");
    assert.deepEqual(offers, ["propose-terms", "counter-terms", "decline-duty", "escalate-duty"]);
  }
});

test("renegotiation carries requirements forward without reusing evidence", () => {
  const previous = { status: "agreed", condition: "Audit", evidence: "Checked", dueAt: "2030-01-02T00:00:00Z" };
  const next = proposal({ terms: "New scope" }, "requester", previous, "accepted");
  assert.equal(next.condition, previous.condition);
  assert.equal(next.dueAt, previous.dueAt);
  assert.equal(next.evidence, undefined);
  assert.equal(next.reopened, true);
  assert.ok(!reviewOffers(next, "negotiating").includes("confirm"));
});
