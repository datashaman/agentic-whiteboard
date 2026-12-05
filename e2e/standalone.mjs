import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

assert(process.argv[2], "Pass the path to a whiteboard executable built with -tags bundled.");
const binary = resolve(process.argv[2]);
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
} finally {
  await stop();
  await rm(scratch, { recursive: true, force: true });
}
