import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createServer as createHTTPServer } from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
  const run = (...args) => execFileSync(process.execPath, [...args, script, state], {
    ...options, env: { ...env, BOARD_URL: board, BOARD_TOKEN: token }, stdio: "pipe",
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
  assert.equal(run().trim(), "Draft review complete. Result entry " + result.id + ".");
  const { events } = await client.history();
  assert.deepEqual(events.map(event => [event.operation, event.entry.id]), [
    ["post", result.id], ["take", revision.id], ["post", revision.id], ["take", draft.id], ["post", draft.id],
  ]);
  console.log("Linda coordinator recovered a committed Take and result Post across process exits.");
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
} finally {
  await stop();
  await rm(scratch, { recursive: true, force: true });
}
