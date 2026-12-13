import test from "node:test";
import assert from "node:assert/strict";
import { destination, permits, liveTurns } from "./linda-permissions.mjs";

test("only built-in local instances can run without consent", () => {
  const instances = { writer: "live", table: "count", offline: "notes", live: true };
  const target = (agent, instance) => destination({ agent, instance, name: "Local" }, instances);
  assert.equal(target("table", "count"), null);
  assert.equal(target("offline", "notes"), null);
  const remote = target("writer", "live");
  assert.equal(remote.label, "OpenAI");
  assert.equal(permits(undefined, remote), false);
  for (const scope of ["once", "request"]) {
    const grant = { ...remote, scope };
    assert.equal(permits(grant, remote), true);
    assert.equal(permits(grant, target("writer", "replacement")), false);
    assert.equal(permits(grant, target("table", "imposter")), false);
    assert.equal(permits({ ...target("other", "old"), scope }, target("other", "new")), false);
  }
  assert.equal(permits({ ...remote, scope: "denied" }, remote), false);
});

test("the live worker consumes only an authorized turn with its original context", async () => {
  const turns = liveTurns();
  const controller = new AbortController();
  const received = [];
  const worker = turns.receive(async context => received.push(context));
  const invoke = () => worker({ task: "substituted" }, undefined, "turn");
  await assert.rejects(invoke(), /No permission/);
  await turns.send("turn", { task: "original" }, controller.signal, async () => {
    await invoke();
    await assert.rejects(invoke(), /No permission/);
  });
  await turns.send("turn", {}, controller.signal, async () => {});
  await assert.rejects(invoke(), /No permission/);
  controller.abort();
  await assert.rejects(turns.send("turn", {}, controller.signal, invoke), { name: "AbortError" });
  assert.deepEqual(received, [{ task: "original" }]);
});
