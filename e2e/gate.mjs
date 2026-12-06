import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

assert(process.argv[2], "Pass the path to a whiteboard executable.");
const binary = resolve(process.argv[2]);
const worker = fileURLToPath(new URL("../examples/file-worker.mjs", import.meta.url));
const scratch = await mkdtemp(join(tmpdir(), "whiteboard-gate-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  key !== "DATABASE_URL" && !key.startsWith("WHITEBOARD_") && !key.startsWith("FILE_STORE_")
));
const children = [];

function start(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: "inherit" });
  const closed = once(child, "close");
  closed.catch(() => {});
  children.push({ child, closed });
  return child;
}

async function stop({ child, closed }) {
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 6_000);
  try {
    await closed;
  } finally {
    clearTimeout(timer);
  }
}

async function ready(url, child, status) {
  const startup = AbortSignal.timeout(10_000);
  for (;;) {
    startup.throwIfAborted();
    assert.equal(child.exitCode, null, "Server exited during startup");
    try {
      const response = await fetch(url, { signal: startup });
      await response.body?.cancel();
      assert.equal(response.status, status);
      return;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
    }
    await delay(50, undefined, { signal: startup });
  }
}

try {
  const sockets = Array.from({ length: 3 }, () => createServer().listen(0, "127.0.0.1"));
  await Promise.all(sockets.map(socket => once(socket, "listening")));
  const [gatePort, draftsPort, reviewPort] = sockets.map(socket => socket.address().port);
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));

  async function backend(alias, port) {
    const cwd = join(scratch, alias);
    await mkdir(cwd);
    const cli = (...args) => execFileSync(binary, args, { cwd, env, encoding: "utf8", timeout: 15_000 });
    cli("board", "create", "demo", alias);
    const { token } = JSON.parse(cli("access", "issue", "demo", alias, "post,read,take"));
    const address = `127.0.0.1:${port}`;
    const server = start(binary, ["serve"], cwd, { ...env, WHITEBOARD_ADDR: address });
    await ready(`http://${address}/api/boards/demo`, server, 401);
    return token;
  }

  const drafts = await backend("drafts", draftsPort);
  const review = await backend("review", reviewPort);
  const config = await readFile(new URL("../examples/gate.nginx.conf", import.meta.url), "utf8");
  const generated = config.replace(/127\.0\.0\.1:(809[012])/g, (_, port) =>
    `127.0.0.1:${{ 8090: gatePort, 8091: draftsPort, 8092: reviewPort }[port]}`);
  await writeFile(join(scratch, "gate.conf"), generated);
  const gate = start("nginx", ["-p", scratch + "/", "-c", "gate.conf", "-g", "daemon off;"], scratch, env);
  const origin = `http://127.0.0.1:${gatePort}`;
  await ready(origin, gate, 404);
  const board = origin + "/api/boards/review";
  const request = (path, { token = review, method = "GET", body, key, signal = AbortSignal.timeout(5_000) } = {}) => {
    const headers = { Authorization: "Bearer " + token };
    if (key) headers["Idempotency-Key"] = key;
    if (body !== undefined && typeof body !== "string") {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
    return fetch(origin + path, { method, headers, body, signal, redirect: "error" });
  };
  async function checked(path, status, options) {
    const response = await request(path, options);
    const body = await response.text();
    assert.equal(response.status, status, `${path} returned ${body}`);
    return body;
  }

  await checked("/api/boards/review", 200);
  await checked("/api/boards/review/", 200);
  await checked("/api/boards/drafts", 200, { token: drafts });
  await checked("/api/boards/demo", 404);
  await checked("/api/boards/review", 401, { token: drafts });
  await checked("/files/review", 200);
  const transcript = "/files/review/transcript%20draft%3F.txt";
  await checked(transcript, 201, { method: "PUT", body: "hello from the gate" });
  await checked(transcript, 401, { token: drafts });
  await checked(transcript.replace("/review/", "/drafts/"), 404, { token: drafts });

  const post = async (key, payload) => JSON.parse(await checked("/api/boards/review/entries", 201, {
    method: "POST", key, body: { payload },
  }));
  const take = (key, pattern, options) => request("/api/boards/review/take", {
    method: "POST", key, body: { pattern, ...options?.body }, signal: options?.signal,
  });
  const race = { task: "race" };
  const waitingRead = checked("/api/boards/review/read", 200, {
    method: "POST", body: { pattern: race, waitMs: 3_000 },
  });
  await delay(100);
  const racedWork = await post("race-work", race);
  assert.equal(JSON.parse(await waitingRead).id, racedWork.id);
  const claims = await Promise.all([take("racer-a", race), take("racer-b", race)]);
  assert.deepEqual(claims.map(response => response.status).sort(), [200, 204]);
  const winner = claims.findIndex(response => response.status === 200);
  // Drop the winning response body after its status confirms the upstream committed the claim.
  await claims[winner].body.cancel();
  const replay = await take(["racer-a", "racer-b"][winner], race);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).id, racedWork.id);

  const aborted = { task: "cancelled" };
  const controller = new AbortController();
  const cancellation = assert.rejects(take("aborted", aborted, {
    body: { waitMs: 30_000 }, signal: controller.signal,
  }), { name: "AbortError" });
  await delay(150);
  controller.abort();
  await cancellation;
  await delay(150);
  const cancelledWork = await post("cancelled-work", aborted);
  const afterCancellation = await take("after-cancellation", aborted);
  assert.equal(afterCancellation.status, 200);
  assert.equal((await afterCancellation.json()).id, cancelledWork.id);
  assert.equal((await take("aborted", aborted, { body: { waitMs: 100 } })).status, 204);

  const work = await post("file-work", {
    kind: "work", action: "uppercase-file", task: "gate", document: { transcript: origin + transcript },
  });
  execFileSync(process.execPath, [worker], {
    cwd: scratch, env: { ...env, BOARD_URL: board, BOARD_TOKEN: review }, stdio: "inherit", timeout: 15_000,
  });
  const { events } = JSON.parse(await checked("/api/boards/review/history", 200));
  assert.equal(events.filter(event => event.operation === "take" && event.entry.id === racedWork.id).length, 1);
  const result = events[0].entry.payload;
  assert.equal(result.sourceEntryId, work.id);
  const report = new URL(result.report.uri);
  assert.equal(report.origin, origin);
  assert.match(report.pathname, /^\/files\/review\//);
  assert.equal(await checked(report.pathname, 200), "HELLO FROM THE GATE");
  await checked(report.pathname, 401, { token: drafts });
  const draftsHistory = JSON.parse(await checked("/api/boards/drafts/history", 200, { token: drafts }));
  assert.deepEqual(draftsHistory.events, []);

  await stop(children[0]);
  await checked("/api/boards/drafts", 502, { token: drafts });
  await checked("/api/boards/review", 200);
  console.log("Gate passed board isolation, claim replay, cancellation, file handoff, and backend outage checks.");
} finally {
  await Promise.all(children.map(stop));
  await rm(scratch, { recursive: true, force: true });
}
