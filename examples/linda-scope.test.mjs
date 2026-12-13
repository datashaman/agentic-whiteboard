import assert from "node:assert/strict";
import test from "node:test";
import { describeScope, scopeDigest, selectScope, selectText } from "./linda-scope.mjs";
import { readSource } from "./linda-attachments.mjs";

test("CSV selections keep the header and reject ambiguous or out-of-bounds extracts", () => {
  const csv = "Name,Month,Amount\r\nAlice,Nov,1\r\nBob,Dec,2\r\nJoe,Dec,3\r\n";
  assert.deepEqual(selectText(csv, { rows: "2-3,2", columns: "2,3" }),
    { text: "Month,Amount\nDec,2\nDec,3", rows: 2, columns: 2 });
  for (const columns of ["0", "4", "-1", "3-2", "NaN", "1,"]) {
    assert.throws(() => selectText(csv, { rows: "", columns }));
  }
  for (const text of ['A,B\n"one,two",3', "A,B\none", "A,B\none,1\rtwo,2"]) {
    assert.throws(() => selectText(text, { rows: "", columns: "" }));
  }
});

test("only selected bytes reach the recipient and proposals carry no samples or hashes", async () => {
  const job = { material: "private summary", files: [{ name: "records.csv" }, { name: "note.md" }, { name: "other.txt" }] };
  const read = file => ({ text: file.name === "records.csv" ? "Name,Month,Amount\nAlice,Nov,1\nBob,Dec,2" : "private café end" });
  const input = { purpose: "Count December", material: "summary", selections: [
    { name: "records.csv", rows: "2", columns: "2-3" }, { name: "note.md", excerpt: "café" },
  ] };
  const offer = await selectScope(job, input, read);
  const proposal = JSON.parse(JSON.stringify(describeScope(offer)));
  assert.deepEqual(proposal, { purpose: input.purpose, materialBytes: 7, files: [
    { name: "records.csv", rows: 1, columns: 2, size: 18 }, { name: "note.md", size: 5 },
  ] });
  assert.deepEqual(await readSource(offer.files[0]), { text: "Month,Amount\nDec,2" });
  assert.deepEqual(await readSource(offer.files[1]), { text: "café" });
  for (const changes of [{ material: "fabricated" }, { selections: [{ name: "missing.txt" }] },
    { selections: [{ name: "note.md", excerpt: "changed" }] }, { selections: [input.selections[0], input.selections[0]] }]) {
    await assert.rejects(selectScope(job, { ...input, ...changes }, read));
  }
  const digest = scopeDigest("worker", offer, "limits");
  for (const change of [{ purpose: "Publish" }, { files: [] }, { material: "" }, { feedback: "more" }]) {
    assert.notEqual(scopeDigest("worker", { ...offer, ...change }, "limits"), digest);
  }
  assert.notEqual(scopeDigest("other", offer, "limits"), digest);
  assert.notEqual(scopeDigest("worker", offer, "different"), digest);
});
