import { createHash, randomUUID } from "node:crypto";
import { copyToBoard, readReport, verifiedReport } from "./linda-report.mjs";
import { deadlineState, proposal, reviewOffers, validateDeadline } from "./linda-agreements.mjs";
import { serveLindaActions } from "./linda-action-server.mjs";
import { postStoredEntry, publicationSchemas } from "./publication-schemas.mjs";

const field = (name, required = false) => ({ name, type: "string", required });
const decision = (role, inputs = [], options = {}) => ({ role, inputs, keyed: true, publish: true, ...options });
const operator = inputs => decision("operator", inputs, { whilePublishing: true });
const termsFields = [field("terms", true), field("condition"), field("dueAt")];
const objectionFields = [field("reason", true), field("evidence", true)];
const controls = {
  challenge: decision("observer", objectionFields),
  veto: decision("observer", objectionFields),
  dismiss: decision("operator", [field("reason", true)]),
  accommodate: decision("operator", [field("reason", true)]),
  uphold: decision("operator", [field("reason", true)]),
  "request-review": decision("requester", [field("instruction", true), field("dueAt")], { publish: false }),
  "propose-terms": decision("approver", termsFields, { publish: false }),
  "counter-terms": decision("requester", termsFields, { publish: false }),
  "record-evidence": decision("operator", [field("evidence", true)], { publish: false }),
  "agree-duty": decision("approver", [], { publish: false }),
  "accept-terms": decision("requester", [], { publish: false }),
  "reject-terms": decision("requester", [], { publish: false }),
  "accept-duty": decision("approver", [], { publish: false }),
  "decline-duty": decision("approver", [field("reason")]),
  "escalate-duty": decision("approver", [field("reason", true)]),
  confirm: decision("approver", [field("note")], { prepare: true }),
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

export async function serveFileControls(db, board, boardToken, owner, sourceId, port, details, credentials, destination) {
  const privateDraft = destination && destination.board.url !== board.url;
  let copying;
  const requester = credentials?.requester ?? process.env.LINDA_REQUESTER_TOKEN;
  const observer = credentials ? credentials.observer : process.env.LINDA_OBSERVER_TOKEN;
  const canVeto = credentials ? credentials.canVeto : process.env.LINDA_OBSERVER_VETO === "1";
  const storage = credentials ? {} : process.env;
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_acceptance (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL, board TEXT NOT NULL,
      owner TEXT NOT NULL, source_id TEXT NOT NULL, task TEXT NOT NULL, report TEXT NOT NULL,
      sha256 TEXT NOT NULL, confirmation TEXT, acceptance_id TEXT
    );
    CREATE TABLE IF NOT EXISTS file_review_request (
      id TEXT PRIMARY KEY, instruction TEXT NOT NULL, disposition TEXT, terms TEXT
    );
    CREATE TABLE IF NOT EXISTS file_thread (
      seq INTEGER PRIMARY KEY, at TEXT, action TEXT NOT NULL, sourceEntryId TEXT NOT NULL, message TEXT, role TEXT
    );
    CREATE TABLE IF NOT EXISTS file_controls (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), original_source TEXT NOT NULL, hold TEXT, reason TEXT,
      changes TEXT, disposition TEXT, handoff_requested INTEGER NOT NULL DEFAULT 0,
      handoff_started INTEGER NOT NULL DEFAULT 0, handoff_entry_id TEXT, handoff_input TEXT, handoff_at TEXT
    );
    CREATE TABLE IF NOT EXISTS file_objections (
      id TEXT PRIMARY KEY, sourceEntryId TEXT NOT NULL, reason TEXT NOT NULL, evidence TEXT NOT NULL,
      resolution TEXT, rationale TEXT
    );
    CREATE TABLE IF NOT EXISTS file_control_events (
      id TEXT PRIMARY KEY, payload TEXT NOT NULL, private_reason TEXT, board_entry_id TEXT
    );
  `);
  if (!db.prepare("PRAGMA table_info(file_acceptance)").all().some(column => column.name === "sha256")) {
    throw new Error("This database predates report verification. Keep it for history and start a fresh review in a new database.");
  }
  if (!db.prepare("PRAGMA table_info(file_controls)").all().some(column => column.name === "handoff_input")) {
    db.exec("ALTER TABLE file_controls ADD COLUMN handoff_input TEXT");
  }
  if (!db.prepare("PRAGMA table_info(file_controls)").all().some(column => column.name === "handoff_at")) {
    db.exec("ALTER TABLE file_controls ADD COLUMN handoff_at TEXT");
  }
  if (!db.prepare("PRAGMA table_info(file_review_request)").all().some(column => column.name === "disposition")) {
    db.exec("ALTER TABLE file_review_request ADD COLUMN disposition TEXT");
  }
  if (!db.prepare("PRAGMA table_info(file_review_request)").all().some(column => column.name === "terms")) {
    db.exec("ALTER TABLE file_review_request ADD COLUMN terms TEXT");
  }
  const inspect = uri => readReport(uri, board.url, boardToken, false, storage);
  const artifact = run => ({ uri: run.report, sha256: run.sha256 });
  const handoffInput = (run, schema) => JSON.stringify({
    schema, kind: "handoff-ready", title: "Report cleared for handoff", task: run.task,
    sourceEntryId: run.acceptance_id, report: artifact(run),
  });
  const readRun = db.prepare("SELECT * FROM file_acceptance WHERE singleton = 1");
  const readControls = db.prepare("SELECT * FROM file_controls WHERE singleton = 1");
  const schemas = await publicationSchemas(board, {
    "artifact-acceptance": "whiteboard/artifact-acceptance@1",
    "workflow-event": undefined,
    ...((requester || readControls.get()?.handoff_requested) && { "handoff-ready": undefined }),
  }, details);
  if (!readRun.get()) {
    const report = resultReport(await board.entry(sourceId));
    const { sha256 } = await inspect(report.uri);
    db.prepare(`INSERT INTO file_acceptance (singleton, id, board, owner, source_id, task, report, sha256)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(singleton) DO NOTHING`)
      .run(randomUUID(), board.url, owner, report.id, report.task, report.uri, sha256);
  }
  const original = readRun.get();
  if (original.board !== board.url || original.owner !== owner || (readControls.get()?.original_source ?? original.source_id) !== sourceId) {
    throw new Error("Resume with the original board URL, token, and result entry ID.");
  }
  db.prepare("INSERT OR IGNORE INTO file_controls (singleton, original_source) VALUES (1, ?)").run(sourceId);

  function report() {
    const run = readRun.get();
    return {
      ...(destination && { separatePublication: true }), href: "/duty/report", sha256: run.sha256,
      filename: "report" + (/\.[a-z0-9]{1,8}$/i.exec(run.report)?.[0] ?? ""),
      download: () => verifiedReport(artifact(run), board.url, boardToken, storage),
    };
  }

  const reviewRequest = db.prepare("SELECT instruction, disposition, terms FROM file_review_request WHERE id = ?");
  const addRequest = db.prepare("INSERT INTO file_review_request (id, instruction) VALUES (?, ?)");
  if (!db.prepare("PRAGMA table_info(file_thread)").all().some(column => column.name === "role")) {
    db.exec("ALTER TABLE file_thread ADD COLUMN role TEXT");
  }
  const append = db.prepare("INSERT INTO file_thread (at, action, sourceEntryId, message, role) VALUES (?, ?, ?, ?, ?)");
  const thread = db.prepare("SELECT seq, at, action, sourceEntryId, message FROM file_thread WHERE action NOT IN ('delegate', 'retry', 'sync-activity') ORDER BY seq");
  // An existing request may predate threads. Its original timestamp is unknown.
  db.exec(`INSERT INTO file_thread (action, sourceEntryId, message)
    SELECT 'request-review', source_id, instruction FROM file_acceptance JOIN file_review_request USING (id)
    WHERE NOT EXISTS (SELECT 1 FROM file_thread)`);
  const setTerms = db.prepare("UPDATE file_review_request SET terms = ?, disposition = ? WHERE id = ?");
  const setDutyDisposition = db.prepare("UPDATE file_review_request SET disposition = ? WHERE id = ?");
  const clearDisposition = () => db.exec("UPDATE file_controls SET disposition = NULL WHERE singleton = 1");
  const eventEntry = db.prepare("SELECT board_entry_id FROM file_control_events WHERE id = ?");
  const outstandingEvent = db.prepare("SELECT id, payload FROM file_control_events WHERE board_entry_id IS NULL ORDER BY rowid LIMIT 1");
  const pending = (run, state) => (run.confirmation && !run.acceptance_id) || (state.handoff_requested && !state.handoff_entry_id);

  // While paused, the latest intervention is the pause or concern that opened this hold.
  const lastIntervention = db.prepare("SELECT id FROM file_control_events ORDER BY rowid DESC LIMIT 1");

  const latestObjection = db.prepare("SELECT * FROM file_objections ORDER BY rowid DESC LIMIT 1");

  function current(dutyExpiration, role) {
    const run = readRun.get();
    const state = readControls.get();
    const request = reviewRequest.get(run.id);
    const terms = JSON.parse(request?.terms ?? "null");
    const objection = latestObjection.get();
    // A dismissed challenge must never revive the old URLs or delegated link.
    const base = terms?.id ?? run.id;
    const scope = objection ? createHash("sha256").update(base + objection.id + (objection.resolution ?? "")).digest("hex") : base;
    const expires = dutyExpiration(scope);
    const expired = expires !== undefined && expires <= Date.now();
    const disposition = request?.disposition ?? (expires ? "delegated" : state.disposition ?? "pending");
    const dutyDisposition = !request || run.confirmation || state.changes ? null :
      disposition === "delegated" && expired ? "expired" : disposition;
    const deadline = dutyDisposition ? deadlineState(terms?.dueAt) : undefined;
    const complete = state.handoff_entry_id || (!requester && run.acceptance_id);
    const activityPending = Boolean(outstandingEvent.get());
    const available = [];
    if (!state.hold && !complete) {
      if (state.changes) available.push("replace-report");
      else if (pending(run, state)) available.push("retry");
      else if (run.acceptance_id) available.push(destination ? "publish-report" : "continue");
      else {
        available.push(...reviewOffers(terms, dutyDisposition, deadline));
        if (requester && !request) available.push("request-review");
      }
      if (observer && !state.changes && !pending(run, state)) {
        available.push("challenge");
        if (canVeto) available.push("veto");
      }
      available.push("pause", "stop");
    } else if (state.hold === "challenged") {
      available.push("dismiss", "accommodate", "uphold", "stop");
      if (observer && canVeto) available.push("veto");
    } else if (state.hold === "paused") available.push("resume", "stop");
    if (activityPending) available.push("sync-activity");

    const summary = {
      roundId: run.id, sourceEntryId: run.source_id,
      ...(objection && (role === "observer" || role === "operator") && { objection }),
      handoff: state.handoff_entry_id ? "published" : state.handoff_started ? "outcome-unknown" :
        state.handoff_requested ? "pending" : "not-started",
      status: state.hold ?? (state.changes ? "changes-requested" : state.handoff_entry_id ? "completed" :
        pending(run, state) ? "needs-retry" : run.acceptance_id ? "accepted" : "awaiting-confirmation"),
      actionScope: state.hold === "paused" ? lastIntervention.get().id : scope,
      available,
    };
    if (role === "observer") {
      return { ...summary, sha256: run.sha256 };
    }
    return {
      ...(destination && { publicationBoard: destination.board.url, privateDraft }),
      acceptanceEntryId: run.acceptance_id,
      handoffEntryId: state.handoff_entry_id,
      ...summary, task: run.task, report: artifact(run), boardUrl: run.board,
      reviewRequest: terms?.status === "agreed" ? terms.text : request?.instruction,
      ...(terms && { terms }), disposition: state.disposition,
      dutyDisposition, deadline, activityPending,
      activeDelegation: expires && !expired && available.includes("confirm") ? { expiresAt: new Date(expires).toISOString() } : null,
      replacementEntryId: run.source_id !== state.original_source ? run.source_id : undefined,
      holdReason: state.reason, changesReason: state.changes,
    };
  }

  async function prepare({ entryId, reportText }, action) {
    const run = readRun.get();
    if (action === "publish-report" && createHash("sha256").update(reportText).digest("hex") !== run.sha256) {
      return { status: 409, error: "The preview does not match the confirmed report. Refresh before publishing." };
    }
    if (action === "confirm" || action === "publish-report") {
      try {
        if ((await inspect(run.report)).sha256 !== run.sha256) {
          return { status: 422, error: "Report changed. Request a replacement before confirming." };
        }
      } catch {
        return { status: 502, error: "Could not verify the report." };
      }
      return;
    }
    if (!/^[1-9][0-9]*$/.test(entryId)) return { status: 400, error: "Provide a replacement result entry ID." };
    try {
      const candidate = resultReport(await board.entry(entryId));
      if (candidate.task !== run.task || BigInt(candidate.id) <= BigInt(run.source_id) || candidate.uri === run.report) {
        return { status: 400, error: "Choose a newer result for the same task with a new report URL." };
      }
      candidate.sha256 = (await inspect(candidate.uri)).sha256;
      if (candidate.sha256 === run.sha256) return { status: 400, error: "Replacement report has identical content." };
      return candidate;
    } catch {
      return { status: 400, error: "The replacement result could not be read or is invalid." };
    }
  }

  function apply(action, input, actor, replacement) {
    const run = readRun.get();
    const receipt = { sourceEntryId: run.source_id };
    // The action server commits this turn and the decision in the same receipt transaction.
    const request = reviewRequest.get(run.id);
    function record(kind, message = null, source = run.source_id) {
      if (request || input.instruction) append.run(new Date().toISOString(), kind, source, message, actor.split(":")[0]);
    }
    if (action === "request-review") {
      addRequest.run(run.id, input.instruction);
      if (input.dueAt) setTerms.run(JSON.stringify({ id: randomUUID(), status: "requested", dueAt: input.dueAt }), "pending", run.id);
      record(action, input.instruction);
      return receipt;
    }
    const terms = JSON.parse(request?.terms ?? "null");
    if (action === "propose-terms" || action === "counter-terms") {
      const next = proposal(input, actor, terms, request.disposition);
      setTerms.run(JSON.stringify(next), "negotiating", run.id);
      clearDisposition();
      record(action, [next.text, next.condition && "Condition · " + next.condition, next.dueAt && "Due · " + next.dueAt].filter(Boolean).join("\n"));
      return { ...receipt, proposalId: next.id };
    }
    if (action === "record-evidence") {
      setTerms.run(JSON.stringify({ ...terms, evidence: input.evidence }), "accepted", run.id);
      record(action, input.evidence);
      return receipt;
    }
    if (action === "accept-terms" || action === "agree-duty") {
      setTerms.run(JSON.stringify({ ...terms, id: randomUUID(), status: "agreed" }), terms.condition ? "conditional" : "accepted", run.id);
      record(action, terms.text);
      return { ...receipt, proposalId: terms.id };
    }
    if (action === "reject-terms" || (action === "decline-duty" && ["proposed", "agreed"].includes(terms?.status))) {
      const blocked = terms.reopened || terms.status === "agreed";
      setTerms.run(JSON.stringify({ ...terms, id: randomUUID(), status: blocked ? "unresolved" : "declined",
        dueAt: blocked ? terms.dueAt : undefined }), "declined", run.id);
      if (action === "reject-terms") {
        record(action);
        return { ...receipt, proposalId: terms.id };
      }
    }
    if (action === "accept-duty") {
      record(action);
      setDutyDisposition.run("accepted", run.id);
      return receipt;
    }
    if (action === "confirm") {
      record(action, input.note);
      const payload = {
        schema: schemas["artifact-acceptance"], kind: "acceptance", title: "Accepted report",
        task: run.task, sourceEntryId: run.source_id, report: artifact(run), acceptedBy: actor, note: input.note,
      };
      db.prepare("UPDATE file_acceptance SET confirmation = ? WHERE singleton = 1").run(JSON.stringify(payload));
      clearDisposition();
      return { ...receipt, sha256: run.sha256 };
    }
    if (action === "continue" || action === "publish-report") {
      record(action);
      if (action === "publish-report") Object.assign(receipt, { sha256: run.sha256, authorizedAt: new Date().toISOString() });
      db.prepare("UPDATE file_controls SET handoff_requested = 1, handoff_input = ? WHERE singleton = 1")
        .run(handoffInput(run, schemas["handoff-ready"]));
      return receipt;
    }
    const challenged = readControls.get().hold === "challenged";
    if (action === "challenge" || (action === "veto" && !challenged)) {
      db.prepare("INSERT INTO file_objections (id, sourceEntryId, reason, evidence) VALUES (?, ?, ?, ?)")
        .run(randomUUID(), run.source_id, input.reason, input.evidence);
      if (request?.disposition === "delegated") setDutyDisposition.run(terms?.status === "agreed" ? "accepted" : "pending", run.id);
    }
    if (challenged || action === "veto") {
      db.prepare("UPDATE file_objections SET resolution = ?, rationale = ? WHERE id = ?")
        .run(action, challenged && action === "veto" ? input.reason + "\n" + input.evidence : input.reason, latestObjection.get().id);
    }
    if (action === "stop" || action === "pause") copying?.abort();
    if (action === "decline-duty") action = "decline";
    if (action === "escalate-duty") action = "raise-concern";
    if (action !== "replace-report") record(action, action === "decline" ? null : input.reason);
    switch (action) {
      case "decline":
        setDutyDisposition.run("declined", run.id);
        db.exec("UPDATE file_controls SET disposition = 'declined' WHERE singleton = 1");
        break;
      case "challenge":
        db.prepare("UPDATE file_controls SET hold = 'challenged', reason = ? WHERE singleton = 1").run(input.reason);
        break;
      case "accommodate":
      case "request-changes":
        // An accepted version stays in Activity but cannot authorize its replacement.
        db.exec("UPDATE file_acceptance SET confirmation = NULL, acceptance_id = NULL WHERE singleton = 1");
        db.prepare("UPDATE file_controls SET changes = ?, hold = NULL, reason = NULL WHERE singleton = 1").run(input.reason);
        break;
      case "replace-report": {
        receipt.nextRoundId = randomUUID();
        const instruction = input.instruction ?? request?.instruction;
        if (instruction) addRequest.run(receipt.nextRoundId, instruction);
        record(action, instruction, replacement.id);
        db.prepare("UPDATE file_acceptance SET id = ?, source_id = ?, report = ?, sha256 = ? WHERE singleton = 1")
          .run(receipt.nextRoundId, replacement.id, replacement.uri, replacement.sha256);
        db.exec("UPDATE file_controls SET changes = NULL, disposition = NULL WHERE singleton = 1");
        break;
      }
      case "veto":
      case "uphold":
      case "raise-concern":
      case "pause":
      case "stop":
        if (action === "raise-concern" && !["proposed", "agreed"].includes(terms?.status)) setDutyDisposition.run("escalated", run.id);
        db.prepare("UPDATE file_controls SET hold = ?, reason = ? WHERE singleton = 1")
          .run(["pause", "raise-concern"].includes(action) ? "paused" : "stopped", input.reason);
        break;
      case "dismiss":
      case "resume":
        db.exec("UPDATE file_controls SET hold = NULL, reason = NULL WHERE singleton = 1");
        break;
    }

    // Use existing workflow-event verbs on strict boards. Evidence stays in the coordinator.
    const verb = { challenge: "raise-concern", accommodate: "request-changes", dismiss: "resume", uphold: "stop", veto: "stop" };
    const event = {
      schema: schemas["workflow-event"],
      kind: "workflow-event", title: "Review: " + action.replaceAll("-", " "), action: verb[action] ?? action, actor, task: run.task,
      sourceEntryId: run.source_id, roundId: run.id, reason: action === "decline" ? undefined : input.reason,
      replacementEntryId: replacement?.id,
    };
    const eventId = randomUUID();
    db.prepare("INSERT INTO file_control_events (id, payload, private_reason) VALUES (?, ?, ?)")
      .run(eventId, JSON.stringify(event), action === "decline" ? input.reason ?? null : null);
    return { ...receipt, eventId };
  }

  function publication(receipt) {
    if (receipt.eventId) {
      const entryId = eventEntry.get(receipt.eventId)?.board_entry_id;
      return entryId ? { eventEntryId: entryId } : undefined;
    }
    if (receipt.action === "confirm") {
      const run = readRun.get();
      return run.id === receipt.roundId && run.acceptance_id ? { acceptanceEntryId: run.acceptance_id } : undefined;
    }
    const state = readControls.get();
    return state.handoff_entry_id ? { handoffEntryId: state.handoff_entry_id } : undefined;
  }

  async function publish(action) {
    if (action === "retry" || action === "sync-activity") {
      append.run(new Date().toISOString(), action, readRun.get().source_id, null, "operator");
    }
    const updatePending = (query, input) => {
      if (readControls.get().hold) throw new Error("The run is on hold.");
      db.prepare(query).run(input);
    };
    try {
      if (action === "sync-activity") return;
      // Only the coordinator may retry a workflow Post after checking for a hold.
      const run = readRun.get();
      if (!readControls.get().hold && run.confirmation && !run.acceptance_id) {
        const entry = await postStoredEntry(board, run.confirmation, { key: run.id + ":post-acceptance", retry: false },
          schemas["artifact-acceptance"], input => updatePending("UPDATE file_acceptance SET confirmation = ? WHERE singleton = 1", input));
        db.prepare("UPDATE file_acceptance SET acceptance_id = ? WHERE singleton = 1").run(entry.id);
      }
      const state = readControls.get();
      if (!state.hold && state.handoff_requested && !state.handoff_entry_id) {
        const { sha256, bytes } = await readReport(run.report, board.url, boardToken, !!privateDraft, storage);
        if (sha256 !== run.sha256) throw new Error("Approved report has changed.");
        if (readControls.get().hold) return;
        let input = state.handoff_input ?? handoffInput(readRun.get());
        // The file itself is visible even if the subsequent Post loses its reply.
        db.exec("UPDATE file_controls SET handoff_started = 1 WHERE singleton = 1");
        if (privateDraft) {
          copying = new AbortController();
          const uri = await copyToBoard(destination.board.url, destination.token, run.id + ".txt",
            bytes, run.sha256, state.handoff_started, copying.signal);
          if (readControls.get().hold || copying.signal.aborted) return;
          const report = { uri, sha256: run.sha256 };
          const result = await destination.board.post({ kind: "result", task: run.task, report },
            { key: run.id + ":public-result", retry: false, signal: copying.signal });
          if (readControls.get().hold || copying.signal.aborted) return;
          input = handoffInput({ ...run, report: uri, acceptance_id: result.id });
        }
        const result = await postStoredEntry(destination?.board ?? board, input, { key: run.id + ":handoff", retry: false },
          schemas["handoff-ready"], input => updatePending("UPDATE file_controls SET handoff_input = ? WHERE singleton = 1", input));
        db.prepare("UPDATE file_controls SET handoff_entry_id = ?, handoff_at = ? WHERE singleton = 1")
          .run(result.id, new Date().toISOString());
      }
    } finally {
      copying = undefined;
      for (let event; (event = outstandingEvent.get());) {
        const entry = await postStoredEntry(board, event.payload, { key: event.id + ":intervention" },
          schemas["workflow-event"], input => db.prepare("UPDATE file_control_events SET payload = ? WHERE id = ?").run(input, event.id));
        db.prepare("UPDATE file_control_events SET board_entry_id = ? WHERE id = ?").run(entry.id, event.id);
      }
    }
  }

  const server = await serveLindaActions(db, {
    credentials, boardToken, requester, observer, port, current, prepare, validate: validateDeadline, apply, publish, publication, report, delegatedAction: "confirm",
    thread(role) {
      if (role === "approver") return thread.all();
      if (role === "requester") return db.prepare(`SELECT action, message FROM file_thread
        WHERE action IN ('request-review', 'request-changes', 'accommodate', 'replace-report') ORDER BY seq`).all();
    },
    dutyAlternatives: ["decline", "request-changes", "raise-concern"],
    definitions: {
      ...controls,
      ...(destination && { "publish-report": decision("operator", [field("reportText", true)], { prepare: true }) }),
      "replace-report": decision(requester ? "requester" : "approver",
        [field("entryId", true), ...(requester ? [field("instruction")] : [])], { prepare: true }),
    },
    onDelegate: () => {
      append.run(new Date().toISOString(), "delegate", readRun.get().source_id, null, "approver");
      setDutyDisposition.run("delegated", readRun.get().id);
      clearDisposition();
    },
  });
  // Only the owning workspace can inspect past evidence. Never include it in a review thread.
  function history() {
    const { status, handoff, handoffEntryId, publicationBoard } = current(() => undefined);
    return {
      status, handoff, handoffEntryId, publicationBoard, publishedAt: readControls.get().handoff_at,
      thread: db.prepare("SELECT * FROM file_thread ORDER BY seq").all(),
      objections: db.prepare("SELECT sourceEntryId, reason, evidence, resolution, rationale FROM file_objections ORDER BY rowid").all(),
    };
  }
  return { server, history };
}
