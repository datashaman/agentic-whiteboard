import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const databaseURL = process.env.TEST_DATABASE_URL;
const e2e = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "whiteboard-e2e-"));
const prebuilt = process.argv.includes("--prebuilt");
const binary = prebuilt ? join(root, "dist", "server") : join(scratch, "whiteboard");
const board = `e2e-${randomUUID()}`;

function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: command === binary ? scratch : root,
    env: { ...process.env, DATABASE_URL: databaseURL ?? "" },
    encoding: "utf8",
    stdio: ["inherit", capture ? "pipe" : "inherit", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const name = command === binary ? "whiteboard" : command;
    throw new Error(`${name} ${args[0]} exited with ${result.status ?? result.signal}`);
  }
  return result.stdout;
}

function issueToken(actor, permissions, target = board) {
  const issued = JSON.parse(run(binary, ["access", "issue", target, actor, permissions], true));
  if (typeof issued?.token !== "string" || !issued.token) {
    throw new Error("The operator CLI did not return an access token.");
  }
  return issued.token;
}

try {
  writeFileSync(join(scratch, "whiteboard.toml"), '[files]\ndirectory = "artifacts"\n');
  if (!prebuilt) {
    run("go", ["build", "-o", binary, "."]);
    run("npm", ["--prefix", "web", "run", "build"]);
  }
  run(binary, ["migrate"]);
  run(binary, ["board", "create", board, "Whiteboard browser test"]);
  run(binary, ["board", "task-view", board, "legacy"]);
  const managerToken = issueToken("Agent manager", "manage");
  const browserToken = issueToken("Maintainer", "read,post");
  const agentToken = issueToken("README Agent", "read,post,take");
  const observerToken = issueToken("Board observer", "read");
  const draftWriterToken = issueToken("Draft writer", "take,post");
  const draftReviewerToken = issueToken("Draft reviewer", "take,post");
  const pagingBoard = board + "-paging";
  run(binary, ["board", "create", pagingBoard, "Paged whiteboard"]);
  run(binary, ["board", "task-view", pagingBoard, "legacy"]);
  const pagingToken = issueToken("Maintainer", "read,post,take", pagingBoard);
  const archiveBoard = board + "-archive";
  run(binary, ["board", "create", archiveBoard, "Whiteboard archive test"]);
  run(binary, ["board", "task-view", archiveBoard, "legacy"]);
  const archiveToken = issueToken("Maintainer", "read,post,take", archiveBoard);
  const liveBoard = board + "-live";
  run(binary, ["board", "create", liveBoard, "Live Activity test"]);
  const liveAgentToken = issueToken("Activity agent", "post,take", liveBoard);
  const liveObserverToken = issueToken("Activity observer", "read", liveBoard);
  const schemasBoard = board + "-schemas";
  run(binary, ["board", "create", schemasBoard, "Schema management test"]);
  const schemaManagerToken = issueToken("Schema manager", "manage", schemasBoard);
  const schemaReaderToken = issueToken("Schema reader", "read", schemasBoard);

  const workflowBoard = board + "-workflow";
  run(binary, ["board", "create", workflowBoard, "Draft workflow test"]);
  run(binary, ["workflow", "install", workflowBoard, "draft-review@1"]);
  const workflowManager = issueToken("Editor", "read,post,manage", workflowBoard);
  const workflowWriter = issueToken("Writer", "take,post", workflowBoard);
  const workflowReviewer = issueToken("Original reviewer", "take,post", workflowBoard);
  const workflowReplacement = issueToken("Replacement reviewer", "take,post", workflowBoard);

  const sockets = [createServer().listen(0, "127.0.0.1"), createServer().listen(0, "127.0.0.1")];
  await Promise.all(sockets.map(socket => once(socket, "listening")));
  const [address, remote] = sockets.map(socket => `127.0.0.1:${socket.address().port}`);
  await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));

  const require = createRequire(import.meta.url);
  const tests = spawn(process.execPath, [require.resolve("@playwright/test/cli"), "test"], {
    cwd: e2e,
    stdio: "inherit",
    detached: true,
    env: {
      ...process.env,
      DATABASE_URL: databaseURL ?? "",
      WHITEBOARD_ADDR: address,
      WHITEBOARD_WEB_DIR: join(root, "web", "dist"),
      WHITEBOARD_TLS_CERT: "",
      WHITEBOARD_TLS_KEY: "",
      WHITEBOARD_E2E_EXECUTABLE: binary,
      WHITEBOARD_E2E_WORKDIR: scratch,
      WHITEBOARD_E2E_URL: `http://${address}`,
      WHITEBOARD_E2E_REMOTE_URL: `http://${remote}`,
      WHITEBOARD_E2E_CREATE_TOKEN: randomBytes(32).toString("hex"),
      WHITEBOARD_E2E_REMOTE_CREATE_TOKEN: randomBytes(32).toString("hex"),
      WHITEBOARD_E2E_BOARD: board,
      WHITEBOARD_E2E_MANAGER_TOKEN: managerToken,
      WHITEBOARD_E2E_WEBHOOK_MANAGER_TOKEN: issueToken("Webhook manager", "manage"),
      WHITEBOARD_E2E_BROWSER_TOKEN: browserToken,
      WHITEBOARD_E2E_AGENT_TOKEN: agentToken,
      WHITEBOARD_E2E_OBSERVER_TOKEN: observerToken,
      WHITEBOARD_E2E_DRAFT_WRITER_TOKEN: draftWriterToken,
      WHITEBOARD_E2E_DRAFT_REVIEWER_TOKEN: draftReviewerToken,
      WHITEBOARD_E2E_PAGING_BOARD: pagingBoard,
      WHITEBOARD_E2E_PAGING_TOKEN: pagingToken,
      WHITEBOARD_E2E_ARCHIVE_BOARD: archiveBoard,
      WHITEBOARD_E2E_ARCHIVE_TOKEN: archiveToken,
      WHITEBOARD_E2E_LIVE_BOARD: liveBoard,
      WHITEBOARD_E2E_LIVE_AGENT_TOKEN: liveAgentToken,
      WHITEBOARD_E2E_LIVE_OBSERVER_TOKEN: liveObserverToken,
      WHITEBOARD_E2E_WORKFLOW_BOARD: workflowBoard,
      WHITEBOARD_E2E_WORKFLOW_MANAGER: workflowManager,
      WHITEBOARD_E2E_WORKFLOW_WRITER: workflowWriter,
      WHITEBOARD_E2E_WORKFLOW_REVIEWER: workflowReviewer,
      WHITEBOARD_E2E_WORKFLOW_REPLACEMENT: workflowReplacement,
      WHITEBOARD_E2E_SCHEMAS_BOARD: schemasBoard,
      WHITEBOARD_E2E_SCHEMA_MANAGER_TOKEN: schemaManagerToken,
      WHITEBOARD_E2E_SCHEMA_READER_TOKEN: schemaReaderToken,
    },
  });
  const forwardSignal = (signal) => tests.kill(signal);
  process.on("SIGINT", forwardSignal);
  process.on("SIGTERM", forwardSignal);
  try {
    const [code, signal] = await once(tests, "exit");
    process.exitCode = code ?? (signal === "SIGINT" ? 130 : 1);
  } finally {
    process.off("SIGINT", forwardSignal);
    process.off("SIGTERM", forwardSignal);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
