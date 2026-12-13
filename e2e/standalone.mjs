import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer as createHTTPServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ingestDrops } from "../adapters/file-drop.mjs";
import { linearWebhook } from "../adapters/linear-webhook.mjs";
import { numberText } from "../shared/exact-json.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";

const [executable, profile, ...extra] = process.argv.slice(2);
assert(executable && (profile === undefined || profile === "--linda") && extra.length === 0,
  "Pass a bundled whiteboard executable and --linda if it was built with that tag.");
const binary = resolve(executable);
const worker = fileURLToPath(new URL("../examples/file-worker.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "whiteboard-standalone-"));
const project = join(scratch, "project");
const config = join(project, "whiteboard.toml");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  key !== "DATABASE_URL" && !key.startsWith("WHITEBOARD_") && !key.startsWith("FILE_STORE_")
));
const options = { cwd: scratch, env, encoding: "utf8", timeout: 15_000 };
const cli = (...args) => execFileSync(binary, [...args, "--config", config], options);
const operator = randomBytes(32).toString("base64url");
const approver = randomBytes(32).toString("base64url");
let server;

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return;
  const stopped = once(server, "exit");
  const timer = setTimeout(() => server.kill("SIGKILL"), 6_000);
  server.kill("SIGTERM");
  try {
    await stopped;
  } finally {
    clearTimeout(timer);
  }
}

async function withActions(script, args, board, token, check) {
  const api = spawn(process.execPath, [script, ...args, "0"], {
    cwd: scratch, stdio: ["ignore", "pipe", "inherit"],
    env: { ...env, BOARD_URL: board, BOARD_TOKEN: token, LINDA_OPERATOR_TOKEN: operator, LINDA_APPROVER_TOKEN: approver },
  });
  const lines = createInterface({ input: api.stdout });
  try {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(5_000) });
    const runURL = new URL(line.match(/http:\/\/[^ ]+/)[0]);
    const request = async (path, authorization, status, { method = "GET", body, key } = {}) => {
      const response = await fetch(new URL(path, runURL), {
        method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
        headers: { Authorization: "Bearer " + authorization, "Content-Type": "application/json",
          ...(key && { "Idempotency-Key": key }) },
      });
      const data = await response.json();
      assert.ok([status].flat().includes(response.status), JSON.stringify(data));
      return data;
    };
    const read = (authorization = approver, status = 200, path = "/run") => request(path, authorization, status);
    const act = (offer, body, status = 200, authorization = approver, key = offer.idempotencyKey && randomUUID()) =>
      request(offer.href, authorization, status, { method: offer.method, body, key });
    await check(read, act);
  } finally {
    lines.close();
    if (api.exitCode === null && api.signalCode === null) {
      const stopped = once(api, "exit");
      api.kill();
      await stopped;
    }
  }
}

async function recoverDraft(origin) {
  const board = origin + "/api/boards/drafts";
  cli("board", "create", "drafts", "Draft recovery");
  const issueToken = (actor, permissions) =>
    JSON.parse(cli("access", "issue", "drafts", actor, permissions)).token;
  const client = new Whiteboard(board, issueToken("Maintainer", "read,post"));
  const first = issueToken("Original writer", "take,post");
  const replacement = issueToken("Replacement writer", "take,post");
  const reviewer = issueToken("Reviewer", "take,post");
  const script = fileURLToPath(new URL("../examples/draft-review-worker.mjs", import.meta.url));
  const run = (token, ...args) => execFileSync(process.execPath, [script, ...args], {
    ...options, env: { ...env, BOARD_URL: board, BOARD_TOKEN: token }, stdio: "pipe",
  });

  await assert.rejects(client.workflow(), error => error.status === 404);
  const draft = {
    schema: "whiteboard/revise-draft-work@1", kind: "work", action: "revise-draft",
    task: "draft-recovery", title: "Revise the release note", text: "  the release notes are ready for review  ",
  };
  const original = await client.post(draft);
  assert.throws(() => run(first, "writer", "--stop-after-take"),
    error => error.status === 1 && error.stderr.includes("Stopped after taking entry " + original.id + "."));
  assert.equal(await client.read({ kind: "work", task: draft.task }), null);

  const repost = () => client.repost(original.id, { key: "recover-draft" });
  const recovered = await repost();
  assert.deepEqual(recovered.payload, draft);
  run(replacement, "writer");
  run(reviewer, "reviewer");
  assert.equal((await repost()).id, recovered.id);
  assert.equal(await client.read({ kind: "work", task: draft.task }), null);

  const { events } = await client.history();
  const posts = events.filter(event => event.operation === "post");
  assert.equal(posts.length, 4, "Expected one original draft, recovery copy, revision, and result");
  const [review, revision, recovery] = posts;
  assert.equal(recovery.repostedFrom, original.id);
  assert.equal(revision.entry.payload.sourceEntryId, recovered.id);
  assert.equal(revision.entry.payload.text, "The release notes are ready for review.");
  assert.equal(review.entry.payload.kind, "result");
  assert.equal(review.entry.payload.sourceEntryId, revision.entry.id);
  assert.deepEqual(review.entry.payload.feedback, ["The draft starts with a capital letter and ends with punctuation."]);
  assert.deepEqual(events.filter(event => event.operation === "take").map(event => [event.actor, event.entry.id]), [
    ["Reviewer", revision.entry.id], ["Replacement writer", recovered.id], ["Original writer", original.id],
  ]);
  console.log("Linda draft review recovered through Post, Read, Take, Repost, and Activity.");
}

async function recoverCoordinator(origin) {
  const board = origin + "/api/boards/coordinated";
  cli("board", "create", "coordinated", "Coordinator recovery");
  const { token } = JSON.parse(cli("access", "issue", "coordinated", "Coordinator", "read,post,take"));
  const client = new Whiteboard(board, token);
  const script = fileURLToPath(new URL("../examples/linda-draft-coordinator.mjs", import.meta.url));
  const state = join(scratch, "draft-run.db");
  const coordinatorEnv = { ...env, BOARD_URL: board, BOARD_TOKEN: token };
  const run = (...args) => execFileSync(process.execPath, [...args, script, state], {
    ...options, env: coordinatorEnv, stdio: "pipe",
  });
  function dropReply(path, kind) {
    const preload = `
      const request = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        const response = await request(url, options);
        if (response.ok && new URL(url).pathname.endsWith(${JSON.stringify(path)}) &&
            (${!kind} || JSON.parse(options.body).payload.kind === ${JSON.stringify(kind)})) {
          process.exit(75);
        }
        return response;
      };
    `;
    assert.throws(() => run("--import", "data:text/javascript," + encodeURIComponent(preload)),
      error => error.status === 75, "The test must stop the coordinator after the board commits");
  }

  const issue = "9007199254740993";
  const draft = await client.post({
    kind: "work", action: "revise-draft", task: "recovery", text: "  the coordinator recovered it  ",
    issue: JSON.rawJSON(issue),
  });
  dropReply("/take");
  assert.equal(await client.read({ action: "revise-draft" }), null);
  dropReply("/entries", "result");
  const { entries } = await client.browse({ kind: "result" });
  assert.equal(entries.length, 1);
  const [result] = entries;
  assert.equal(numberText(result.payload.issue), issue);
  const revision = await client.entry(result.payload.sourceEntryId);
  assert.equal(revision.payload.sourceEntryId, draft.id);
  assert.equal(revision.payload.text, "The coordinator recovered it.");
  const followActions = check => withActions(script, [state, "--serve"], board, token, check);

  let approved;
  await followActions(async (read, act) => {
    await read(token, 401);
    const pending = await read(operator);
    assert.equal(pending.status, "needs-retry");
    assert.deepEqual(pending.actions.map(action => action.action), ["retry"]);
    const [retry] = pending.actions;
    assert.deepEqual(retry.inputs, []);
    await act(retry, undefined, 403);
    const recovered = await act(retry, undefined, 200, operator);
    assert.deepEqual(recovered.actions, []);
    const reviewed = await read();
    assert.equal(reviewed.resultEntryId, result.id);
    assert.equal(reviewed.revisionEntryId, revision.id);
    assert.deepEqual(reviewed.actions.map(action => action.action), ["approve", "request-changes", "delegate"]);
    const { events } = await client.history();
    assert.deepEqual(events.map(event => [event.operation, event.entry.id]), [
      ["post", result.id], ["take", revision.id], ["post", revision.id], ["take", draft.id], ["post", draft.id],
    ]);

    const [oldApproval, requestChanges] = reviewed.actions;
    await act(oldApproval, undefined, 403, operator);
    assert.deepEqual(requestChanges.inputs, [
      { name: "reason", type: "string", required: true },
      { name: "text", type: "string", required: false },
    ]);
    await act(requestChanges, {}, 400);
    await act(requestChanges, { reason: "Missing key" }, 400, approver, "");
    const changes = { reason: "Update the wording", text: "  the final wording is ready  " };
    const key = randomUUID();
    const revised = await act(requestChanges, changes, 200, approver, key);
    const replayed = await act(requestChanges, changes, 200, approver, key);
    assert.deepEqual(replayed, revised);
    await act(requestChanges, { ...changes, reason: "Different input" }, 409, approver, key);
    assert.notEqual(revised.roundId, reviewed.roundId);
    const updated = await client.entry(revised.revisionEntryId);
    assert.equal(updated.payload.text, "The final wording is ready.");
    assert.equal(updated.payload.sourceEntryId, revision.id);
    assert.equal(numberText(updated.payload.issue), issue);
    await act(oldApproval, undefined, 409);
    await act(retry, undefined, 409, operator);
    const currentApproval = revised.actions.find(action => action.action === "approve");
    const currentChanges = revised.actions.find(action => action.action === "request-changes");
    const delegate = revised.actions.find(action => action.action === "delegate");
    const delegated = await act(delegate, { instruction: "Check the revised release note." }, 201);
    assert.deepEqual((await read(delegated.token, 200, delegated.href)).actions, [currentApproval]);
    await act(currentChanges, { reason: "Out of scope" }, 403, delegated.token);
    const [approval, change] = await Promise.all([
      act(currentApproval, undefined, [200, 409], delegated.token),
      act(currentChanges, { reason: "Conflicting change" }, [200, 409]),
    ]);
    assert.notEqual(Boolean(approval.receipt), Boolean(change.receipt));
    if (change.receipt) {
      const latest = await read();
      await act(latest.actions.find(action => action.action === "approve"));
    }
    approved = await read();
    assert.equal(approved.status, "approved");
    assert.equal((await client.entry(approved.revisionEntryId)).payload.text, updated.payload.text);
    assert.equal(approved.decision.actor, approval.receipt?.actor ?? "approver");
    assert.deepEqual(approved.actions, []);
  });
  await followActions(async read => assert.deepEqual(await read(), approved));
  assert.equal(run().trim(), "Draft review complete. Result entry " + approved.resultEntryId + ".");
  console.log("Linda coordinator recovered committed operations and followed Retry, Request changes, and Approve offers.");
}

async function confirmFile(board, source) {
  const { token } = JSON.parse(cli("access", "issue", "demo", "File acceptance", "read,post"));
  const client = new Whiteboard(board, token);
  const script = fileURLToPath(new URL("../examples/linda-file-acceptance.mjs", import.meta.url));
  const state = join(scratch, "file-acceptance.db");
  const followActions = check => withActions(script, [state, source.id], board, token, check);
  let accepted;
  await followActions(async (read, act) => {
    const waiting = await read();
    const [confirm, delegate] = ["confirm", "delegate"].map(name => waiting.actions.find(action => action.action === name));
    assert.equal(confirm.action, "confirm");
    assert.equal(delegate.action, "delegate");
    assert.deepEqual((await read(operator)).actions.map(action => action.action), ["pause", "stop"]);
    await act(delegate, { instruction: "Inspect the report." }, 403, operator);
    const expired = await act(delegate, { instruction: "Inspect the report." }, 201);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(state);
    try {
      db.exec("UPDATE linda_duties SET expires = 0");
    } finally {
      db.close();
    }
    await read(expired.token, 401, expired.href);

    const superseded = await act(delegate, { instruction: "Check the report." }, 201);
    const issued = await act(delegate, { instruction: "Check the report against the draft." }, 201);
    await read(superseded.token, 401, superseded.href);
    assert.equal(issued.href, "/duty");
    await read(issued.token, 403);
    const duty = await read(issued.token, 200, issued.href);
    assert.equal(duty.instruction, "Check the report against the draft.");
    assert.deepEqual(duty.actions.map(action => action.action), ["confirm", "decline", "request-changes", "raise-concern"]);
    assert.deepEqual(duty.actions[0], confirm);
    await act(delegate, { instruction: "A different duty." }, 403, issued.token);
    const key = randomUUID();
    const input = { note: "The report matches the draft." };
    cli("board", "archive", "demo");
    const receipt = await act(duty.actions[0], input, 202, issued.token, key);
    assert.match(receipt.receipt.actor, /^external:/);
    assert.equal(receipt.receipt.sourceEntryId, source.id);
    await read(issued.token, 401, issued.href);
    await act(confirm, input, 401, issued.token);
    assert.deepEqual(await act(confirm, input, 200, issued.token, key), receipt);

    cli("board", "reopen", "demo");
    const pending = await read(operator);
    assert.equal(pending.status, "needs-retry");
    accepted = await act(pending.actions[0], undefined, 200, operator);
    assert.equal(accepted.status, "accepted");
    const { entries } = await client.browse({ kind: "acceptance", sourceEntryId: source.id });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, accepted.acceptanceEntryId);
    assert.equal(entries[0].payload.report.uri, source.payload.report.uri);
    assert.equal(entries[0].payload.acceptedBy, receipt.receipt.actor);
  });
  await followActions(async read => assert.deepEqual(await read(), accepted));
  console.log("An external duty token confirmed a file once and the coordinator posted its acceptance after retry.");
}

try {
  await mkdir(project);
  await writeFile(config, '[files]\ndirectory = "../artifacts"\n');
  cli("board", "create", "demo", "Standalone test");
  const { token } = JSON.parse(cli("token", "issue", "demo", "Worker", "post,read,take"));

  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = "127.0.0.1:" + socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  env.WHITEBOARD_ADDR = address;
  const origin = "http://" + address;
  const board = origin + "/api/boards/demo";
  const transcript = origin + "/files/demo/transcript.txt";

  async function request(url, { status = 200, method = "GET", body, headers } = {}) {
    const response = await fetch(url, {
      method, body, headers: { Authorization: "Bearer " + token, ...headers },
      signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    assert.equal(response.status, status, method + " " + url + " returned " + text);
    return text;
  }

  async function start() {
    server = spawn(binary, ["serve", "--config", config], { cwd: scratch, env, stdio: "inherit" });
    const startup = AbortSignal.timeout(10_000);
    for (;;) {
      startup.throwIfAborted();
      assert.equal(server.exitCode, null, "Whiteboard exited during startup");
      try {
        const response = await fetch(origin, { signal: startup });
        assert.equal(response.status, 200);
        assert.match(await response.text(), /Open a whiteboard/);
        return;
      } catch (error) {
        if (error.cause?.code !== "ECONNREFUSED") throw error;
      }
      await delay(50, undefined, { signal: startup });
    }
  }

  await start();
  assert.match(await request(origin + "/assets/app.js"), /Connect/);
  if (profile === "--linda") {
    await recoverDraft(origin);
    await recoverCoordinator(origin);
  }
  await request(transcript, { status: 201, method: "PUT", body: "local file handoff" });
  const post = () => request(board + "/entries", {
    status: 201, method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "post-transcript" },
    body: JSON.stringify({ payload: {
      kind: "work", action: "uppercase-file", task: "standalone", document: { transcript },
    } }),
  }).then(JSON.parse);
  const work = await post();
  execFileSync(process.execPath, [worker], {
    ...options, env: { ...env, BOARD_URL: board, BOARD_TOKEN: token }, stdio: "inherit",
  });

  const { events } = JSON.parse(await request(board + "/history"));
  assert.equal(events.length, 3);
  const result = events[0].entry.payload;
  assert.equal(result.kind, "result");
  assert.equal(result.schema, "whiteboard/uppercase-file-result@1");
  assert.equal(result.sourceEntryId, work.id);
  const report = await request(result.report.uri);
  assert.equal(report, "LOCAL FILE HANDOFF");
  const artifacts = join(scratch, "artifacts");
  const [directory] = await readdir(artifacts);
  const reportName = new URL(result.report.uri).pathname.split("/").at(-1);
  assert.equal(await readFile(join(artifacts, directory, reportName), "utf8"), report);
  await readFile(join(project, ".whiteboard", "whiteboard.db"));

  await stop();
  await start();
  assert.equal((await post()).id, work.id);
  assert.deepEqual(JSON.parse(await request(board + "/history")).events, events);
  assert.equal(await request(result.report.uri), report);
  console.log("Bundled UI and configured file handoff passed, including restart and replay.");

  if (profile === "--linda") await confirmFile(board, events[0].entry);

  cli("schemas", "strict", "demo", "on");
  const schemaPath = name => fileURLToPath(new URL(`../examples/schemas/${name}.json`, import.meta.url));
  const client = new Whiteboard(board, token);
  const inbox = join(scratch, "inbox");
  await mkdir(inbox);
  await writeFile(join(inbox, "report.txt"), "file-drop fixture");
  await writeFile(join(inbox, ".partial"), "unfinished");
  await symlink(config, join(inbox, "symlink"));
  // A failed Post leaves the upload available for a later retry.
  await assert.rejects(ingestDrops(inbox, client, token), error => error.errors?.[0].cause?.status === 400);
  cli("schemas", "register", "demo", schemaPath("file-drop"));
  await ingestDrops(inbox, client, token);
  await ingestDrops(inbox, client, token);
  const drops = await client.browse({ schema: "board/file-drop@1" });
  assert.equal(drops.entries.length, 1);
  assert.equal(drops.entries[0].payload.file.name, "report.txt");
  assert.equal(await request(drops.entries[0].payload.file.uri), "file-drop fixture");
  await writeFile(join(inbox, "report.txt"), "replacement bytes");
  await ingestDrops(inbox, client, token);
  const changedDrops = await client.browse({ schema: "board/file-drop@1" });
  assert.equal(changedDrops.entries.length, 2);
  assert.equal(await request(changedDrops.entries[1].payload.file.uri), "replacement bytes");

  const wrongCopy = "verified bytes";
  const wrongDigest = createHash("sha256").update(wrongCopy).digest("hex");
  await writeFile(join(inbox, "corrupt.txt"), wrongCopy);
  await request(origin + "/files/demo/drop-" + wrongDigest, { method: "PUT", status: 201, body: "different byte" });
  await assert.rejects(ingestDrops(inbox, client, token), error => /does not match/.test(error.errors?.[0].message));
  assert.equal((await client.browse({ schema: "board/file-drop@1" })).entries.length, 2);

  cli("schemas", "register", "demo", schemaPath("linear-issue-triage"));
  const teamId = "7964cc27-dd44-4e06-87b7-a89365522208";
  const labelId = "18cd3630-eab9-4567-b59d-13e7833286fe";
  const secret = "linear-fixture";
  const linear = createHTTPServer(linearWebhook({ secret, teamId, labelId, post: client.post.bind(client) }))
    .listen(0, "127.0.0.1");
  try {
    await once(linear, "listening");
    const timestamp = new Date().toISOString();
    const payload = {
      action: "update", type: "Issue", webhookTimestamp: Date.now(), updatedFrom: { labelIds: [] },
      url: "https://linear.app/example/issue/ENG-42/example",
      data: {
        teamId, labelIds: [labelId], id: "d56ad04c-2c12-48b3-9759-e5bf374dff53",
        identifier: "ENG-42", title: "Missing report", updatedAt: timestamp, description: "Stays in Linear",
      },
    };
    async function send(delivery, key = secret) {
      const body = JSON.stringify(delivery);
      const signature = createHmac("sha256", key).update(body).digest("hex");
      const response = await fetch(`http://127.0.0.1:${linear.address().port}/linear`, {
        method: "POST", headers: { "Linear-Signature": signature }, body, signal: AbortSignal.timeout(5000),
      });
      return response.status;
    }

    assert.equal(await send(payload, "wrong secret"), 401);
    assert.equal(await send({ ...payload, webhookTimestamp: Date.now() - 120_000 }), 401);
    assert.equal(await send({ ...payload, updatedFrom: { labelIds: [labelId] } }), 200);
    assert.equal(await send({ ...payload, updatedFrom: { title: "Old title" } }), 200);
    assert.equal(await send({ ...payload, data: { ...payload.data, teamId: "other" } }), 200);
    assert.equal((await client.browse({ schema: "board/linear-issue-triage@1" })).entries.length, 0);
    assert.equal(await send(payload), 200);
    assert.equal(await send({ ...payload, webhookTimestamp: Date.now() }), 200);
    const triage = await client.browse({ schema: "board/linear-issue-triage@1" });
    assert.equal(triage.entries.length, 1);
    assert.equal(triage.entries[0].payload.issue, "ENG-42");
    assert.equal(triage.entries[0].payload.description, undefined);
    const nextRevision = new Date(Date.parse(timestamp) + 5000).toISOString();
    assert.equal(await send({ ...payload, data: { ...payload.data, updatedAt: nextRevision } }), 200);
    assert.equal((await client.browse({ schema: "board/linear-issue-triage@1" })).entries.length, 2);
  } finally {
    await new Promise((resolveClose, reject) => linear.close(error => error ? reject(error) : resolveClose()));
  }
  console.log("Linear signed delivery and file-drop retries passed on a strict standalone board.");
  if (profile === "--linda") {
    const { testHumanDuty } = await import("./human-duty.mjs");
    await testHumanDuty({ cli, origin, scratch, env });
  }
} finally {
  await stop();
  await rm(scratch, { recursive: true, force: true });
}
