import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { serveLindaActions } from "./linda-action-server.mjs";

const definitions = {
  "request-review": {
    role: "requester", keyed: true,
    inputs: [{ name: "instruction", type: "string", required: true }],
  },
  retry: { role: "operator", inputs: [] },
  confirm: {
    role: "approver", keyed: true, publish: true,
    inputs: [{ name: "note", type: "string", required: false }],
  },
};

async function serveAcceptance(db, board, boardToken, sourceId, port) {
  const requester = process.env.LINDA_REQUESTER_TOKEN;
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS file_acceptance (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, board TEXT NOT NULL,
      owner TEXT NOT NULL, source_id TEXT NOT NULL, task TEXT NOT NULL, report TEXT NOT NULL,
      confirmation TEXT, acceptance_id TEXT
    );
    CREATE TABLE IF NOT EXISTS file_review_request (
      id TEXT PRIMARY KEY, instruction TEXT NOT NULL
    );
  `);
  const readRun = db.prepare("SELECT * FROM file_acceptance WHERE singleton = 1");
  const owner = createHash("sha256").update(boardToken).digest("hex");
  if (!readRun.get()) {
    const { payload } = await board.entry(sourceId);
    const uri = payload.report?.uri;
    const report = typeof uri === "string" ? URL.parse(uri) : null;
    if (payload.kind !== "result" || typeof payload.task !== "string" || !payload.task.trim() ||
        !report || !["http:", "https:"].includes(report.protocol) || report.username || report.password) {
      throw new Error("Choose a result entry with a task and an HTTP(S) report URL without credentials.");
    }
    db.prepare(`INSERT INTO file_acceptance (singleton, id, board, owner, source_id, task, report)
      VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO NOTHING`)
      .run(randomUUID(), board.url, owner, sourceId, payload.task, uri);
  }
  const run = readRun.get();
  if (run.board !== board.url || run.owner !== owner || run.source_id !== sourceId) {
    throw new Error("Resume with the original board URL, token, and result entry ID.");
  }
  const boardURL = new URL(board.url);
  const reportURL = new URL(run.report);
  const [, files, slug, filename, ...extra] = reportURL.pathname.split("/");
  const boardFile = reportURL.origin === boardURL.origin && !reportURL.search && !reportURL.hash &&
    files === "files" && slug === boardURL.pathname.split("/").at(-1) &&
    filename && !extra.length && !/%2f|%5c/i.test(filename);
  const report = boardFile ? {
    href: "/duty/report", filename: "report" + (/\.[a-z0-9]{1,8}$/i.exec(filename)?.[0] ?? ""),
    download: () => fetch(reportURL, {
      headers: { Authorization: "Bearer " + boardToken },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }),
  } : { href: run.report };
  const reviewRequest = db.prepare("SELECT instruction FROM file_review_request WHERE id = ?");

  function current() {
    const row = readRun.get();
    const request = reviewRequest.get(row.id);
    return {
      roundId: row.id, boardUrl: row.board, sourceEntryId: row.source_id, acceptanceEntryId: row.acceptance_id,
      reviewRequest: request?.instruction,
      status: row.acceptance_id ? "accepted" : row.confirmation ? "needs-retry" : "awaiting-confirmation",
      available: row.acceptance_id ? [] : row.confirmation ? ["retry"] :
        requester && !request ? ["confirm", "request-review"] : ["confirm"],
    };
  }

  function apply(action, input, actor) {
    if (action === "request-review") {
      db.prepare("INSERT INTO file_review_request VALUES (?, ?)").run(run.id, input.instruction);
      return { sourceEntryId: run.source_id };
    }
    const payload = {
      schema: "whiteboard/artifact-acceptance@1", kind: "acceptance", title: "Accepted report",
      task: run.task, sourceEntryId: run.source_id, report: { uri: run.report },
      acceptedBy: actor, note: input.note,
    };
    db.prepare("UPDATE file_acceptance SET confirmation = ? WHERE singleton = 1").run(JSON.stringify(payload));
    return { sourceEntryId: run.source_id };
  }

  async function publish() {
    const { confirmation, acceptance_id } = readRun.get();
    if (acceptance_id) return;
    const entry = await board.post(confirmation, { key: run.id + ":post-acceptance" });
    db.prepare("UPDATE file_acceptance SET acceptance_id = ? WHERE singleton = 1").run(entry.id);
  }

  await serveLindaActions(db, { boardToken, requester, port, definitions, delegatedAction: "confirm", current, apply, publish, report });
}

try {
  const [file, sourceId, port = "8082", ...extra] = process.argv.slice(2);
  if (!file || !/^[1-9][0-9]*$/.test(sourceId ?? "") || extra.length || !/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new Error("Usage: node examples/linda-file-acceptance.mjs <run.db> <result-entry-id> [port]");
  }
  const boardToken = process.env.BOARD_TOKEN?.trim();
  if (!boardToken || !process.env.BOARD_URL) throw new Error("Set BOARD_URL and BOARD_TOKEN.");
  const board = new Whiteboard(process.env.BOARD_URL, boardToken);
  const { permissions } = await board.details();
  if (!permissions.includes("read") || !permissions.includes("post")) {
    throw new Error("The file acceptance process needs Read and Post permissions.");
  }
  const path = resolve(file);
  await (await open(path, "a", 0o600)).close();
  const db = new DatabaseSync(path);
  try {
    await serveAcceptance(db, board, boardToken, sourceId, Number(port));
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
