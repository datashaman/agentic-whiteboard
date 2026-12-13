import { randomUUID } from "node:crypto";
import { serveLindaActions } from "./linda-action-server.mjs";

const field = (name, required = false) => ({ name, type: "string", required });
const decision = (role, inputs = [], options = {}) => ({ role, inputs, keyed: true, publish: true, ...options });
const operator = inputs => decision("operator", inputs, { whilePublishing: true });
const controls = {
  "request-review": decision("requester", [field("instruction", true)], { publish: false }),
  confirm: decision("approver", [field("note")]),
  decline: decision("external", [field("reason")]),
  "request-changes": decision("approver", [field("reason", true)]),
  "raise-concern": decision("external", [field("reason", true)]),
  pause: operator([field("reason", true)]),
  resume: operator([field("reason", true)]),
  stop: operator([field("reason", true)]),
  continue: decision("requester"),
  retry: { role: "operator", inputs: [] },
  "sync-activity": { role: "operator", inputs: [] },
};

function resultReport(entry) {
  const { payload } = entry;
  const uri = payload.report?.uri;
  const report = typeof uri === "string" ? URL.parse(uri) : null;
  if (payload.kind !== "result" || typeof payload.task !== "string" || !payload.task.trim() ||
      !report || !["http:", "https:"].includes(report.protocol) || report.username || report.password) {
    throw new Error("Choose a result entry with a task and an HTTP(S) report URL without credentials.");
  }
  return { id: entry.id, task: payload.task, uri };
}

export async function serveFileControls(db, board, boardToken, owner, sourceId, port) {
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
    CREATE TABLE IF NOT EXISTS file_controls (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), original_source TEXT NOT NULL, hold TEXT, reason TEXT,
      changes TEXT, disposition TEXT, handoff_requested INTEGER NOT NULL DEFAULT 0,
      handoff_started INTEGER NOT NULL DEFAULT 0, handoff_entry_id TEXT
    );
    CREATE TABLE IF NOT EXISTS file_control_events (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, private_reason TEXT, board_entry_id TEXT
    );
  `);
  const readRun = db.prepare("SELECT * FROM file_acceptance WHERE singleton = 1");
  const readControls = db.prepare("SELECT * FROM file_controls WHERE singleton = 1");
  if (!readRun.get()) {
    const report = resultReport(await board.entry(sourceId));
    db.prepare(`INSERT INTO file_acceptance (singleton, id, board, owner, source_id, task, report)
      VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO NOTHING`)
      .run(randomUUID(), board.url, owner, report.id, report.task, report.uri);
  }
  const original = readRun.get();
  if (original.board !== board.url || original.owner !== owner || (readControls.get()?.original_source ?? original.source_id) !== sourceId) {
    throw new Error("Resume with the original board URL, token, and result entry ID.");
  }
  db.prepare("INSERT OR IGNORE INTO file_controls (singleton, original_source) VALUES (1, ?)").run(sourceId);

  const boardURL = new URL(board.url);
  function report() {
    const reportURL = new URL(readRun.get().report);
    const [, files, slug, filename, ...extra] = reportURL.pathname.split("/");
    if (reportURL.origin !== boardURL.origin || reportURL.search || reportURL.hash ||
        files !== "files" || slug !== boardURL.pathname.split("/").at(-1) ||
        !filename || extra.length || /%2f|%5c/i.test(filename)) {
      return { href: reportURL.href };
    }
    return {
      href: "/duty/report", filename: "report" + (/\.[a-z0-9]{1,8}$/i.exec(filename)?.[0] ?? ""),
      download: () => fetch(reportURL, {
        headers: { Authorization: "Bearer " + boardToken },
        redirect: "error", signal: AbortSignal.timeout(10_000),
      }),
    };
  }

  const reviewRequest = db.prepare("SELECT instruction FROM file_review_request WHERE id = ?");
  const outstandingEvent = db.prepare("SELECT id, payload FROM file_control_events WHERE board_entry_id IS NULL ORDER BY rowid LIMIT 1");
  const pending = (run, state) => (run.confirmation && !run.acceptance_id) || (state.handoff_requested && !state.handoff_entry_id);

  // While paused, the latest intervention is the pause or concern that opened this hold.
  const lastIntervention = db.prepare("SELECT id FROM file_control_events ORDER BY rowid DESC LIMIT 1");

  function current() {
    const run = readRun.get();
    const state = readControls.get();
    const request = reviewRequest.get(run.id);
    const complete = state.handoff_entry_id || (!requester && run.acceptance_id);
    const available = [];
    if (!state.hold && !complete) {
      if (state.changes) available.push("replace-report");
      else if (pending(run, state)) available.push("retry");
      else if (run.acceptance_id) available.push("continue");
      else {
        available.push("confirm", "decline", "request-changes", "raise-concern");
        if (requester && !request) available.push("request-review");
      }
      available.push("pause", "stop");
    } else if (state.hold === "paused") available.push("resume", "stop");
    if (outstandingEvent.get()) available.push("sync-activity");

    return {
      roundId: run.id, boardUrl: run.board, sourceEntryId: run.source_id, acceptanceEntryId: run.acceptance_id,
      handoffEntryId: state.handoff_entry_id,
      handoff: state.handoff_entry_id ? "published" : state.handoff_started ? "outcome-unknown" :
        state.handoff_requested ? "pending" : "not-started",
      reviewRequest: request?.instruction, disposition: state.disposition,
      holdReason: state.reason, changesReason: state.changes,
      status: state.hold ?? (state.changes ? "changes-requested" : state.handoff_entry_id ? "completed" :
        pending(run, state) ? "needs-retry" : run.acceptance_id ? "accepted" : "awaiting-confirmation"),
      actionScope: state.hold === "paused" ? lastIntervention.get().id : run.id,
      available,
    };
  }

  async function prepare({ entryId }) {
    if (!/^[1-9][0-9]*$/.test(entryId)) return { status: 400, error: "Provide a replacement result entry ID." };
    try {
      const candidate = resultReport(await board.entry(entryId));
      const run = readRun.get();
      if (candidate.task !== run.task || BigInt(candidate.id) <= BigInt(run.source_id) || candidate.uri === run.report) {
        return { status: 400, error: "Choose a newer result for the same task with a new report URL." };
      }
      return candidate;
    } catch {
      return { status: 400, error: "The replacement result could not be read or is invalid." };
    }
  }

  function apply(action, input, actor, replacement) {
    const run = readRun.get();
    const receipt = { sourceEntryId: run.source_id };
    if (action === "request-review") {
      db.prepare("INSERT INTO file_review_request VALUES (?, ?)").run(run.id, input.instruction);
      return receipt;
    }
    if (action === "confirm") {
      const payload = {
        schema: "whiteboard/artifact-acceptance@1", kind: "acceptance", title: "Accepted report",
        task: run.task, sourceEntryId: run.source_id, report: { uri: run.report }, acceptedBy: actor, note: input.note,
      };
      db.prepare("UPDATE file_acceptance SET confirmation = ? WHERE singleton = 1").run(JSON.stringify(payload));
      return receipt;
    }
    if (action === "continue") {
      db.exec("UPDATE file_controls SET handoff_requested = 1 WHERE singleton = 1");
      return receipt;
    }
    switch (action) {
      case "decline":
        db.exec("UPDATE file_controls SET disposition = 'declined' WHERE singleton = 1");
        break;
      case "request-changes":
        db.prepare("UPDATE file_controls SET changes = ? WHERE singleton = 1").run(input.reason);
        break;
      case "replace-report":
        receipt.nextRoundId = randomUUID();
        db.prepare("UPDATE file_acceptance SET id = ?, source_id = ?, report = ? WHERE singleton = 1")
          .run(receipt.nextRoundId, replacement.id, replacement.uri);
        db.exec("UPDATE file_controls SET changes = NULL, disposition = NULL WHERE singleton = 1");
        break;
      case "raise-concern":
      case "pause":
      case "stop":
        db.prepare("UPDATE file_controls SET hold = ?, reason = ? WHERE singleton = 1")
          .run(action === "stop" ? "stopped" : "paused", input.reason);
        break;
      case "resume":
        db.exec("UPDATE file_controls SET hold = NULL, reason = NULL WHERE singleton = 1");
        break;
    }

    const event = {
      kind: "workflow-event", title: "Review: " + action.replaceAll("-", " "), action, actor, task: run.task,
      sourceEntryId: run.source_id, roundId: run.id, reason: action === "decline" ? undefined : input.reason,
      replacementEntryId: replacement?.id,
    };
    const eventId = randomUUID();
    db.prepare("INSERT INTO file_control_events (id, payload, private_reason) VALUES (?, ?, ?)")
      .run(eventId, JSON.stringify(event), action === "decline" ? input.reason ?? null : null);
    return { ...receipt, eventId };
  }

  async function publish(action) {
    try {
      if (action === "sync-activity") return;
      // Only the coordinator may retry a workflow Post after checking for a hold.
      const run = readRun.get();
      if (!readControls.get().hold && run.confirmation && !run.acceptance_id) {
        const entry = await board.post(run.confirmation, { key: run.id + ":post-acceptance", retry: false });
        db.prepare("UPDATE file_acceptance SET acceptance_id = ? WHERE singleton = 1").run(entry.id);
      }
      const state = readControls.get();
      if (!state.hold && state.handoff_requested && !state.handoff_entry_id) {
        const accepted = readRun.get().acceptance_id;
        const payload = {
          kind: "handoff-ready", title: "Report cleared for handoff", task: run.task,
          sourceEntryId: accepted, report: { uri: run.report },
        };
        // Once a Post starts, a stop can block future work but may need Activity to reconcile its outcome.
        db.exec("UPDATE file_controls SET handoff_started = 1 WHERE singleton = 1");
        const result = await board.post(payload, { key: run.id + ":handoff", retry: false });
        db.prepare("UPDATE file_controls SET handoff_entry_id = ? WHERE singleton = 1").run(result.id);
      }
    } finally {
      for (let event; (event = outstandingEvent.get());) {
        const entry = await board.post(event.payload, { key: event.id + ":intervention" });
        db.prepare("UPDATE file_control_events SET board_entry_id = ? WHERE id = ?").run(entry.id, event.id);
      }
    }
  }

  return serveLindaActions(db, {
    boardToken, requester, port, current, prepare, apply, publish, report, delegatedAction: "confirm",
    dutyAlternatives: ["decline", "request-changes", "raise-concern"],
    definitions: { ...controls, "replace-report": decision(requester ? "requester" : "approver", [field("entryId", true)], { prepare: true }) },
  });
}
