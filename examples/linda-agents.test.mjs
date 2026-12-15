import assert from "node:assert/strict";
import test from "node:test";
import { checkTable, compareTotals, consultingWriter, serveAgent } from "./linda-agents.mjs";

const compareTotal = (report, count) => compareTotals(report, count).message;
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

test("the writer consults locally for tables, never for plain notes or questions", async () => {
  const writer = consultingWriter(async context => ({ report: context.task, instruction: "Please review." }));
  const base = { task: "Payments", material: "Name,Amount\nA,1.20", clarifications: [] };
  assert.equal((await writer(base)).delegate, "table");
  assert.equal((await writer({ ...base, material: "A paragraph of notes." })).delegate, undefined);
  assert.equal((await writer({ ...base, task: "" })).delegate, undefined);
  assert.equal((await writer({ ...base, files: [{ text: base.material }], material: "" })).delegate, "table");
});

test("only a conflicting amount holds a draft, including one conflict among several files", () => {
  const files = [{ name: "sales.csv" }, { name: "budget.csv" }];
  const result = { counts: [count("A,B\nx,1"), count("A,B\nx,2")] };
  assert.equal(compareTotals("Total @sales.csv: 1\nTotal @budget.csv: 3", result, files).disputed, true);
  assert.equal(compareTotals("Total @sales.csv: 1\nTotal @budget.csv: 2", result, files).disputed, false);
  assert.equal(compareTotals("Unclear", result, files).disputed, false);
});

test("draft messages are bound to the two endpoints, turn and direction", async () => {
  const { exchange } = await import("./linda-exchange.mjs");
  const workspace = exchange();
  const writer = exchange();
  const send = workspace.channel(writer.publicKey, "one");
  const receive = writer.channel(workspace.publicKey, "one");
  const data = { feedback: "Private review" };
  const message = await send.seal("context", data);
  assert.deepEqual(await receive.open("context", message), data);
  await assert.rejects(receive.open("answer", message));
  await assert.rejects(exchange().channel(workspace.publicKey, "one").open("context", message));
  await assert.rejects(writer.channel(workspace.publicKey, "two").open("context", message));
  const changed = Buffer.from(message, "base64url");
  changed[14] ^= 1;
  await assert.rejects(receive.open("context", changed.toString("base64url")));
});

test("a worker resumes listening after a temporary board failure", { timeout: 3000 }, async t => {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const resumed = Promise.withResolvers();
  let attempts = 0;
  await serveAgent({
    async post() {},
    async take() {
      if (++attempts === 1) throw new TypeError("fetch failed");
      controller.abort();
      resumed.resolve();
    },
  }, { name: "Test worker" }, null, controller.signal);
  await resumed.promise;
  assert.equal(attempts, 2);
});
