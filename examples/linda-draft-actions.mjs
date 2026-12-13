import { randomUUID } from "node:crypto";
import { parseExactJSON } from "../shared/exact-json.mjs";
import { draftHandoff } from "./draft-review-text.mjs";
import { serveLindaActions } from "./linda-action-server.mjs";

const definitions = {
  retry: { role: "operator", inputs: [] },
  approve: { role: "approver", inputs: [], keyed: true },
  "request-changes": {
    role: "approver", keyed: true, publish: true, inputs: [
      { name: "reason", type: "string", required: true },
      { name: "text", type: "string", required: false },
    ],
  },
};

export function serveDraftActions(db, boardToken, port, finishDraft, schemas) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS draft_decisions (
      result_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, action TEXT NOT NULL, reason TEXT, actor TEXT
    );
  `);
  if (!db.prepare("PRAGMA table_info(draft_decisions)").all().some(column => column.name === "actor")) {
    db.exec("ALTER TABLE draft_decisions ADD COLUMN actor TEXT");
  }
  const readRun = db.prepare("SELECT * FROM draft_run WHERE singleton = 1");
  const decisionFor = db.prepare("SELECT action, actor FROM draft_decisions WHERE result_id = ?");

  function current() {
    const run = readRun.get();
    const decision = run.result_id ? decisionFor.get(run.result_id) : undefined;
    return {
      roundId: run.request_id,
      status: decision ? "approved" : run.result_id ? "awaiting-approval" : "needs-retry",
      resultEntryId: run.result_id,
      revisionEntryId: run.result_input ? JSON.parse(run.result_input).sourceEntryId : null,
      decision: decision && { action: decision.action, actor: decision.actor },
      available: decision ? [] : run.result_id ? ["approve", "request-changes"] : ["retry"],
    };
  }

  function apply(action, input, actor) {
    const run = readRun.get();
    const revisionEntryId = JSON.parse(run.result_input).sourceEntryId;
    db.prepare("INSERT INTO draft_decisions (result_id, revision_id, action, reason, actor) VALUES (?, ?, ?, ?, ?)")
      .run(run.result_id, revisionEntryId, action, input.reason ?? null, actor);
    if (action === "approve") return { revisionEntryId, resultEntryId: run.result_id };

    const previous = parseExactJSON(run.review_input);
    const revision = {
      ...draftHandoff({ id: revisionEntryId, payload: { ...previous, text: input.text ?? previous.text } }, true, schemas),
      action: "review-draft-as-coordinator",
    };
    const nextRoundId = randomUUID();
    // This round starts from a reviewed artifact and has no queued draft to take.
    db.prepare(`UPDATE draft_run SET request_id = ?, draft_id = '', review_input = ?,
      result_input = NULL, result_id = NULL WHERE singleton = 1`)
      .run(nextRoundId, JSON.stringify(revision));
    return { revisionEntryId, nextRoundId };
  }

  function publication({ nextRoundId }) {
    const run = readRun.get();
    // A newer round can only have started after the requested round finished.
    if (run.request_id !== nextRoundId || run.result_id) return {};
  }

  return serveLindaActions(db, {
    boardToken, port, definitions, delegatedAction: "approve", current, apply, publication, publish: () => finishDraft(readRun.get()),
  });
}
