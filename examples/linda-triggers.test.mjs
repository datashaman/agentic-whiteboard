import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { latestSlot, ruleSpec, triggerWorker } from "./linda-triggers.mjs";

const post = { kind: "report-request", goal: "Check the ledger" };
const schedule = { kind: "schedule", cron: "0 8 * * 1", timezone: "Africa/Johannesburg", post };
const trigger = { kind: "trigger", on: { kind: "work", task: "ledger" }, post };

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const events = [], receipts = [], runs = [];
  let at = Date.parse("2026-12-14T05:59:00Z");
  const board = { async history({ cursor = 0 }) {
    const start = Number(cursor);
    return { events: events.slice(start, start + 2), nextCursor: start + 2 < events.length ? String(start + 2) : undefined };
  } };
  const open = () => triggerWorker(db, board, {
    now: () => at, publications: () => receipts, start: (id, spec, cause) => runs.push({ id, spec, cause }),
  });
  let worker = open();
  const read = observer => worker.view(observer).rules[0];
  const change = (path, input, observer = false) => worker.change(path, input, status => status, observer);
  const offer = action => read(action === "challenge").actions.find(a => a.action === action)?.href;
  const act = (action, body = {}) => assert.equal(change(offer(action), body, action === "challenge"), 200);
  return { read, change, offer, act, runs, receipts,
    propose: spec => assert.equal(change("/triggers", { id: randomUUID(), spec }), 200),
    advance: ms => at += ms, restart: () => { worker = open(); }, tick: () => worker.tick(),
    event(payload, extra) {
      const id = String(events.length + 1);
      events.unshift({ id, actor: "adapter", at: new Date(++at).toISOString(), operation: "post", entry: { id, payload }, ...extra });
    },
  };
}

test("schedule uses local Mondays, coalesces missed minutes and never catches up paused time", async t => {
  const f = fixture(t);
  f.propose(schedule);
  f.act("approve");
  f.advance(60_000);
  await f.tick();
  assert.equal(new Date(f.runs[0].cause.at).toISOString(), "2026-12-14T06:00:00.000Z");
  f.restart();
  await f.tick();
  assert.equal(f.runs.length, 1);
  f.advance(15 * 86400_000);
  await f.tick();
  assert.equal(f.runs.length, 2);
  assert.equal(new Date(f.runs[1].cause.at).toISOString(), "2026-12-28T06:00:00.000Z");
  const stale = f.offer("pause");
  f.act("challenge", { reason: "Missing source" });
  f.advance(7 * 86400_000);
  f.restart();
  assert.equal(f.read().challenge, "Missing source");
  f.act("resume");
  assert.equal(f.change(stale, {}), 409);
  await f.tick();
  assert.equal(f.runs.length, 2);
  f.advance(9 * 86400_000);
  await f.tick();
  assert.equal(f.read().state, "expired");
  assert.equal(f.runs.length, 2);
});

test("event posts across pages need approval, ignore other tasks, takes and replays, and stop at the budget", async t => {
  const f = fixture(t);
  f.event(trigger);
  f.event(trigger.on);
  await f.tick();
  assert.equal(f.runs.length, 0);
  assert.equal(f.read().state, "proposed");
  assert.equal(f.read(true).spec.post, undefined);
  assert.equal(f.change(f.offer("approve"), {}, true), 403);
  f.act("approve");
  f.event({ ...trigger.on, goal: "untrusted", material: "Private" });
  f.event(trigger.on, { operation: "take" });
  f.event({ ...trigger.on, task: "unrelated" });
  f.event(trigger.on, { repostedFrom: "3" });
  f.event(trigger.on);
  await f.tick();
  assert.deepEqual(f.runs.map(run => run.cause.entryId), ["3", "7"]);
  assert.deepEqual(f.runs[0].spec, post);
  f.restart();
  await f.tick();
  assert.equal(f.runs.length, 2);
  for (let i = 0; i < 32; i++) f.event(trigger.on);
  await f.tick();
  assert.equal(f.runs.length, 30);
  assert.equal(f.read().state, "finished");
});

test("only confirmed handoffs can chain, and a rule cannot repeat in its own ancestry", async t => {
  const f = fixture(t);
  const on = { kind: "handoff-ready", task: "ledger" };
  f.propose({ ...trigger, on });
  f.act("approve");
  f.event(on);
  await f.tick();
  assert.equal(f.runs.length, 0);
  f.receipts.push({ type: "handoff", entryId: "1", at: f.advance(1) });
  await f.tick();
  f.receipts.push({ type: "handoff", entryId: "2", at: f.advance(1), path: f.runs[0].cause.path });
  f.restart();
  await f.tick();
  assert.equal(f.runs.length, 1);
  f.act("cancel");
  f.receipts.push({ type: "handoff", entryId: "3", at: f.advance(1) });
  await f.tick();
  assert.equal(f.runs.length, 1);
});

test("invalid filters fail closed and a nonexistent local minute is skipped", () => {
  for (const spec of [{ ...schedule, cron: "0 25 * * 1" }, { ...schedule, timezone: "No/Zone" },
    { ...trigger, on: { kind: "agent-response" } }, { ...trigger, on: { kind: "work", extra: true } },
    { ...trigger, post: { ...post, publish: true } }]) assert.throws(() => ruleSpec(spec));
  assert.equal(latestSlot({ cron: "30 2 * * *", timezone: "America/New_York" },
    Date.parse("2026-03-08T06:59Z"), Date.parse("2026-03-08T07:31Z")), undefined);
});

test("restart counts a saved run even if the worker lost its reply and the scan cursor", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const id = randomUUID();
  const options = { now: () => 1000, start: () => assert.fail("unexpected start") };
  const board = { history: () => ({ events: [{ id: "5", entry: { id: "4", payload: trigger.on },
    operation: "post", at: new Date(2000).toISOString() }] }) };
  const initial = triggerWorker(db, board, options);
  const ok = code => assert.equal(code, 200);
  initial.change("/triggers", { id, spec: trigger }, ok);
  initial.change(initial.view().rules[0].actions[0].href, {}, ok);
  const before = db.prepare("SELECT data FROM triggers WHERE id = ?").get(id).data;
  const priorRuns = [];
  const worker = triggerWorker(db, board, { now: () => 3000, start: (id, post, trigger) => priorRuns.push({ id, trigger }) });
  await worker.tick();
  assert.equal(priorRuns.length, 1);
  db.prepare("UPDATE triggers SET data = ? WHERE id = ?").run(before, id);
  db.exec("DELETE FROM triggers WHERE id = 'cursor'");
  const recovered = triggerWorker(db, board, { ...options, now: () => 3000, priorRuns });
  await recovered.tick();
  const [rule] = recovered.view().rules;
  assert.equal(rule.count, 1);
  assert.equal(rule.state, "active");
  assert.equal(recovered.view().warning, undefined);
});

test("approval during a history read does not lose the first matching Post", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const page = Promise.withResolvers();
  const starts = [];
  const worker = triggerWorker(db, { history: () => page.promise }, {
    now: () => 1000, start: id => starts.push(id),
  });
  const scanning = worker.tick();
  const ok = status => assert.equal(status, 200);
  worker.change("/triggers", { id: randomUUID(), spec: trigger }, ok);
  worker.change(worker.view().rules[0].actions[0].href, {}, ok);
  page.resolve({ events: [{ id: "1", operation: "post", at: new Date(1100).toISOString(),
    entry: { id: "1", payload: trigger.on } }] });
  await scanning;
  await worker.tick();
  assert.equal(starts.length, 1);
});
