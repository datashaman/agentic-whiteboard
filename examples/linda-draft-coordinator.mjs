import { createHash, randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lockCoordinator } from "./linda-action-server.mjs";
import { connectBoard } from "./board-client.mjs";
import { serveDraftActions } from "./linda-draft-actions.mjs";
import { draftHandoff, draftOutputSchemas } from "./draft-review-text.mjs";
import { postStoredEntry, publicationSchemas } from "./publication-schemas.mjs";

async function prepareDraft(board, db, owner, schemas) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS draft_run (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      board TEXT NOT NULL, owner TEXT NOT NULL, request_id TEXT NOT NULL,
      draft_id TEXT NOT NULL, review_input TEXT NOT NULL, result_input TEXT, result_id TEXT
    );
  `);
  const readRun = db.prepare("SELECT * FROM draft_run WHERE singleton = 1");
  let run = readRun.get();
  if (!run) {
    const draft = await board.read({ kind: "work", action: "revise-draft" });
    if (!draft) throw new Error("No draft is available to revise.");
    const revision = { ...draftHandoff(draft, true, schemas), action: "review-draft-as-coordinator" };
    db.prepare(`INSERT INTO draft_run (singleton, board, owner, request_id, draft_id, review_input)
      VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO NOTHING`)
      .run(board.url, owner, randomUUID(), draft.id, JSON.stringify(revision));
    run = readRun.get();
  }
  if (run.board !== board.url || run.owner !== owner) {
    throw new Error("Resume with the original board URL and token.");
  }
  return run;
}

async function finishDraft(board, db, run, schemas) {
  if (run.result_id) return run.result_id;

  // The board scopes request replay to the credential, so keep the same keys on every restart.
  const key = operation => ({ key: run.request_id + ":" + operation });
  let resultInput = run.result_input;
  if (resultInput === null) {
    if (run.draft_id && !await board.take({ entryId: run.draft_id }, key("take-draft"))) {
      throw new Error("The original draft is unavailable.");
    }
    const revision = await postStoredEntry(board, run.review_input, key("post-revision"),
      schemas["draft-review-work"], input => db.prepare("UPDATE draft_run SET review_input = ? WHERE request_id = ?").run(input, run.request_id));
    const review = await board.take({ entryId: revision.id }, key("take-review"));
    if (!review) throw new Error("The revised draft is unavailable.");
    const saved = db.prepare(`UPDATE draft_run SET result_input = coalesce(result_input, ?)
      WHERE singleton = 1 AND request_id = ? RETURNING result_input`)
      .get(JSON.stringify(draftHandoff(review, false, schemas)), run.request_id);
    if (!saved) throw new Error("The draft has moved to a newer round.");
    resultInput = saved.result_input;
  }
  const result = await postStoredEntry(board, resultInput, key("post-result"),
    schemas["draft-review-result"], input => db.prepare("UPDATE draft_run SET result_input = ? WHERE request_id = ?").run(input, run.request_id));
  db.prepare("UPDATE draft_run SET result_id = ? WHERE singleton = 1 AND request_id = ?").run(result.id, run.request_id);
  return result.id;
}

try {
  const [file, mode, port = "8081", ...extra] = process.argv.slice(2);
  if (!file || extra.length || (mode !== undefined && mode !== "--serve") || !/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new Error("Usage: node examples/linda-draft-coordinator.mjs <run.db> [--serve [port]]");
  }
  const board = await connectBoard();
  const schemas = await publicationSchemas(board, draftOutputSchemas);
  const token = process.env.BOARD_TOKEN.trim();
  const owner = createHash("sha256").update(token).digest("hex");
  const path = resolve(file);
  await (await open(path, "a", 0o600)).close();
  const db = new DatabaseSync(path);
  try {
    lockCoordinator(db);
    const run = await prepareDraft(board, db, owner, schemas);
    if (mode === "--serve") {
      await serveDraftActions(db, token, Number(port), round => finishDraft(board, db, round, schemas), schemas);
    } else {
      console.log("Draft review complete. Result entry " + await finishDraft(board, db, run, schemas) + ".");
    }
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
