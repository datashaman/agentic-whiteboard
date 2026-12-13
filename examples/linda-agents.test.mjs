import assert from "node:assert/strict";
import test from "node:test";
import { checkTable, compareTotal } from "./linda-agents.mjs";

const count = material => checkTable({ independent: true, material, clarifications: [] });

test("the separate count includes repeated labels and signed fractional amounts", () => {
  const result = count("Name,Amount\nA,1.20\nA,2.15\nB,-0.25");
  assert.deepEqual(result, { total: "3.10", rows: "3", repeated: "1" });
  assert.match(compareTotal("Draft\nTotal: 3.1", result), /^Totals agree at 3.10/);
  assert.match(compareTotal("Total: 3.11", result), /^Totals differ/);
  assert.match(compareTotal("Total: -0.01", count("Name,Amount\nA,-0.01")), /^Totals agree/);
});

test("ambiguous drafts and invalid rows cannot produce agreement", () => {
  for (const report of ["No amount", "Total: 2\nTotal: 2", "Total: 2.001", "Total: 2 USD"]) {
    assert.match(compareTotal(report, count("Name,Amount\nA,2")), /^No single total/);
  }
  for (const source of ["", "plain text", "Name,Amount\nA,2.001"]) {
    assert.match(compareTotal("Total: 2", count(source)), /^Couldn’t check/);
  }
});
