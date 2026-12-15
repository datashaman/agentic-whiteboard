// Local supervisor. Each request owns a durable file coordinator and a separate set of roles.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { lockCoordinator } from "./linda-action-server.mjs";
import { serveFileControls } from "./linda-file-controls.mjs";
import { inboxSources, serveInbox } from "./linda-inbox.mjs";
import { writeReport } from "./linda-report-worker.mjs";
import { triggerWorker } from "./linda-triggers.mjs";
import { requesterClient } from "./linda-requester.mjs";
import { checkTable, compareTotals, consultingWriter, totalFormat, discoverAgents, invite, serveAgent } from "./linda-agents.mjs";
import { attachments, imageLimit, references, sourcesNote, withSources } from "./linda-attachments.mjs";
import { destination, permits, privateTurns } from "./linda-permissions.mjs";
import { selectScope, describeScope, scopeDigest } from "./linda-scope.mjs";
import { openAIReport } from "./openai-report.mjs";

const [binary, ...args] = process.argv.slice(2);
const live = args.includes("--live");
const oversight = args.includes("--oversight");
if (!binary || args.some(arg => !["--live", "--oversight"].includes(arg))) throw new Error("Usage: node examples/linda-workspace.mjs dist/whiteboard-linda [--live] [--oversight]");
if (live && !process.env.OPENAI_API_KEY) throw new Error("Live mode needs OPENAI_API_KEY.");
process.umask(0o077);
const folder = resolve(".whiteboard/workspace", live ? "live" : "offline");
mkdirSync(folder, { recursive: true });
const db = new DatabaseSync(join(folder, "workspace.db"));
lockCoordinator(db);
db.exec("CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, data TEXT NOT NULL)");
const put = db.prepare("INSERT OR REPLACE INTO records VALUES (?, ?)");
const save = job => put.run(job.id, JSON.stringify(job));
const records = db.prepare("SELECT data FROM records").all().map(row => JSON.parse(row.data));
const jobs = records.filter(row => row.id !== "settings");
const secret = () => randomBytes(32).toString("base64url");
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
const options = { cwd: folder, env };
const cli = (...args) => execFileSync(resolve(binary), args, { ...options, encoding: "utf8", stdio: "pipe" });

const issue = (name, roles = "read,post") => JSON.parse(cli("access", "issue", "work", name, roles)).token;
let settings = records.find(row => row.id === "settings");
if (!settings) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  listener.close();
  cli("board", "create", "work", "Workspace");
  settings = { id: "settings", port, agent: issue("Report agent"), human: issue("Workspace owner"), coordinator: issue("Coordinator"), observer: issue("Observer", "read") };
  save(settings);
}
if (!settings.workers) {
  settings.workers = { writer: issue("Report writer", "read,post,take"), table: issue("Table checker", "read,post,take") };
  save(settings);
}
if (!settings.drafts) {
  const id = "drafts-" + randomUUID();
  cli("board", "create", id, "Private workspace reviews");
  const token = JSON.parse(cli("access", "issue", id, "Private review coordinator", "read,post")).token;
  settings.drafts = { id, token };
  save(settings);
}
// A restored board must reclaim its original port before receiving any credentials.
const probe = createServer().listen(settings.port, "127.0.0.1");
await once(probe, "listening");
probe.close();
const host = "127.0.0.1:" + settings.port;
const boardURL = "http://" + host + "/api/boards/work";
const { files, upload, read, contents } = attachments(settings, db, boardURL);
const human = new Whiteboard(boardURL, settings.human);
const coordinator = new Whiteboard(boardURL, settings.coordinator);
const drafts = new Whiteboard("http://" + host + "/api/boards/" + settings.drafts.id, settings.drafts.token);
const service = spawn(resolve(binary), ["serve"], { ...options, env: { ...env, WHITEBOARD_ADDR: host }, stdio: ["ignore", "ignore", "inherit"] });
const stopping = new AbortController();
const stop = () => {
  stopping.abort();
  service.kill();
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.on("exit", () => service.kill());
service.once("exit", () => process.exit(stopping.signal.aborted ? 0 : 1));
const sources = new Map();
const observers = new Map();
let nextSource = 0;
const active = new Set(jobs.filter(job => !job.closedReview && job.hold !== "cancelled"));
const clients = new Map();

function note(job, message) {
  job.events.push({ at: new Date().toISOString(), message });
}

async function connect(job) {
  if (clients.has(job.id)) return clients.get(job.id);
  const state = new DatabaseSync(join(folder, job.id + ".db"));
  try {
    lockCoordinator(state);
    const board = job.privateDrafts ? drafts : coordinator;
    const token = job.privateDrafts ? settings.drafts.token : settings.coordinator;
    const owner = createHash("sha256").update(token).digest("hex");
    const observer = oversight ? secret() : undefined;
    const { server, history } = await serveFileControls(state, board, token, owner, job.source,
      job.port ?? 0, await board.details(), { ...job.credentials, observer }, { board: coordinator, token: settings.coordinator });
    job.port = server.address().port;
    save(job);
    const url = "http://127.0.0.1:" + job.port;
    // Never reuse an inbox URL for a different coordinator in this session.
    const first = nextSource;
    for (const source of inboxSources([{ name: job.name, url, ...job.credentials }])) sources.set(nextSource++, source);
    const end = nextSource;
    if (observer) observers.set(first, inboxSources([{ name: job.name.split(" ")[0], url, observer }])[0]);
    const client = { ...requesterClient(url, job.credentials.requester), history, close() {
      for (let i = first; i < end; i++) sources.delete(i);
      observers.delete(first);
      server.close(() => state.close());
    } };
    clients.set(job.id, client);
    return client;
  } catch (error) {
    state.close();
    throw error;
  }
}

function offline(context) {
  const data = [context.material, ...(context.files ?? []).map(file => "@" + file.name + "\n" + (file.text ?? "Image attached. Offline mode cannot interpret images.")),
    context.clarifications.at(-1)?.answer].filter(Boolean).join("\n\n");
  if (!data) return { report: "", instruction: "What figures or notes should I use?" };
  // Offline edits are literal. A person can explicitly supply a replacement total.
  const correction = context.feedback?.trim();
  if (context.previousReport && /^Total:\s*-?\d{1,16}(?:\.\d{1,2})?$/i.test(correction)) {
    const report = context.previousReport.replace(/^[ \t]*Total:[^\n]*$/im, correction);
    if (report !== context.previousReport) return { report, instruction: "I used the total you supplied. Please check the revision." };
  }
  const notes = (context.conversation ?? []).filter(turn => turn.action === "request-changes" || turn.action === "accommodate");
  return {
    report: [context.task, data, ...notes.map(turn => "Review note: " + turn.message)].join("\n\n"),
    instruction: "I assembled the supplied notes in offline mode. Could you check the report?",
  };
}

const agents = new Map();
const occupied = new Map();
function status(agent) {
  if (Date.parse(agent.expiresAt) <= Date.now()) return "offline";
  return occupied.has(agent.agent) ? "busy" : "available";
}

const builtins = new Map();
async function localTurn(instance, context, signal) {
  const turn = randomUUID();
  return builtins.get(instance).send(turn, context, signal, () => invite(human, instance, {}, signal, turn));
}
const recipient = agent => destination(agent, { writer: writerInstance, offline: offlineInstance, table: tableInstance, live });

function canSend(job, agent) {
  const target = recipient(agent);
  if (job.localOnly && target) throw new Error("This request is limited to local workers. Choose a local agent.");
  // For a limited follow-up, assemble the actual revision inputs before asking again.
  if (job.limited || permits(job.permission, target)) return true;
  job.permission = { ...target, scope: "ask", request: agent.scopeRequest };
  job.version++;
  save(job);
  return false;
}

function chooseAgent(job) {
  if (job.agent) return agents.get(job.agent);
  const candidates = [...agents.values()].filter(agent => agent.agent !== "scoped-table" && status(agent) === "available" && (!job.localOnly || !recipient(agent)));
  if (!job.independent && /total|sum\b|repeat|duplicate/i.test(job.goal) && (job.files?.length === 1 && /\.csv$/i.test(job.files[0].name) || !job.files?.length && /^[^,\n]+,[^,\n]+\r?\n/.test(job.material))) {
    const checker = candidates.find(agent => agent.capability === "table");
    if (checker) return checker;
  }
  return candidates.find(agent => agent.agent === (job.localOnly && live ? "offline" : "writer") && agent.capability === "report")
    ?? candidates.find(agent => agent.capability === "report");
}

async function advance(job, signal) {
  if (job.source) {
    const client = await connect(job);
    const run = await client.read();
    // A replacement may have committed just before the supervisor shut down.
    if (job.pending && run.report.uri.endsWith("/" + job.pending.key + ".txt")) {
      job.reports.push({ entry: run.sourceEntryId, text: job.pending.output.report, check: job.pending.check });
      delete job.pending;
      save(job);
    }
    if (run.publishing) return;
    if (["completed", "stopped"].includes(run.status) && !run.activityPending && run.handoff !== "outcome-unknown") {
      const closedReview = client.history();
      save({ ...job, closedReview });
      job.closedReview = closedReview;
      active.delete(job);
      clients.delete(job.id);
      client.close();
      return;
    }
    if (run.actions.some(action => action.action === "request-review")) {
      await client.act(run, "request-review", { instruction: job.firstInstruction });
      return;
    }
    if (!run.actions.some(action => action.action === "replace-report")) return;
    await draft(job, run.roundId, signal, client);
  } else {
    const turn = job.clarifications.length;
    if (job.pending || job.unchecked) return draft(job, "first-" + turn, signal);
    const agent = chooseAgent(job);
    if (!agent || status(agent) !== "available") return;
    if (!job.agent) {
      job.agent = agent.agent;
      save(job);
    }
    if (!canSend(job, agent)) return;
    const request = await (job.privateDrafts ? drafts : human).post({ kind: "report-request", task: job.goal, material: "",
      clarifications: [], agent: job.agent, trigger: job.trigger }, { key: job.id + ":assignment:" + job.version + ":" + turn, signal });
    signal.throwIfAborted();
    job.taskId = request.id;
    await draft(job, "first-" + turn, signal);
  }
}

async function draft(job, round, signal, requester) {
  // A saved answer can be checked and published even if its writer has left.
  const replay = job.pending?.round === round || job.unchecked?.round === round;
  const agent = replay ? undefined : agents.get(job.agent);
  if (!replay && (!agent || status(agent) !== "available")) return;
  if (job.independent && agent && (agent.capability !== "report" || agent.instance === tableInstance || agent.agent === "table")) {
    throw new Error("Choose a separate report writer.");
  }
  if (agent && !canSend(job, agent)) return;
  if (agent) occupied.set(agent.agent, job.id);
  try {
    await produce(job, round, agent, signal, requester);
  } finally {
    if (agent) occupied.delete(agent.agent);
  }
}

const appendix = check => "\n\nIndependent check · Table checker\n" + check;

function say(job, action, message, speaker) {
  (job.dialogue ??= []).push({ version: job.reports.length, at: new Date().toISOString(), action, message, speaker });
}

async function produce(job, round, agent, signal, requester) {
  const key = job.pending?.round === round ? job.pending.key : randomUUID();
  const write = async context => {
    if (job.calls >= 4) throw new Error("This request has reached its four-call limit.");
    signal.throwIfAborted();
    const target = recipient(agent);
    const connected = target && target.key !== "openai";
    if (target && job.limited) {
      const scope = limitedScope(job, context);
      const permission = job.permission;
      const digest = scopeDigest(target.key, scope, permission?.limitation);
      if (!permits(permission, target) || permission.digest !== digest) {
        job.permission = { ...target, scope: "ask", request: agent.scopeRequest, offer: scope };
        job.version++;
        save(job);
        throw new Error("Review the updated disclosure.");
      }
    }
    let disclosure;
    if (target) {
      if (!permits(job.permission, target)) throw new Error("Permission changed. Try again.");
      const { scope, grantedAt } = job.permission;
      disclosure = {
        label: target.label, instance: connected ? agent.instance : undefined, scope, grantedAt, attemptedAt: new Date().toISOString(), attempt: job.calls + 1,
        purpose: context.previousReport ? "Revision" : "Draft",
        ...(job.limited && { task: job.goal, digest: job.permission.digest, limitation: job.permission.limitation }),
        fields: ["goal", context.material && "source text", context.clarifications.length && "answers",
          context.previousReport && "previous draft", context.feedback && "feedback", context.conversation?.length && "conversation"].filter(Boolean),
        files: (job.files ?? []).map(({ name, sha256 }) => ({ name, sha256 })),
      };
      (job.disclosures ??= []).push(disclosure);
      if (scope === "once") delete job.permission;
    }
    job.calls++;
    job.writer = agent.name;
    note(job, agent.name + " · writing attempt " + job.calls);
    // Persist before the network call. Restarting must not silently buy another generation.
    job.error = "Writing was interrupted. Try again to start another draft.";
    save(job);
    let sources;
    if (connected && job.files?.length) {
      context.files = job.files.map(({ name, size, image, sha256 }) => ({ name, size, image, sha256 }));
      sources = {
        load: () => contents(job.files),
        async releasing() {
          if (requester) {
            const run = await requester.read();
            if (run.roundId !== round || !run.actions.some(action => action.action === "replace-report")) {
              throw new Error("This revision is no longer available. Files were withheld.");
            }
          }
          signal.throwIfAborted();
          disclosure.releasedAt = new Date().toISOString();
          save(job);
        },
        received() {
          disclosure.receivedAt = new Date().toISOString();
          save(job);
        },
      };
    }
    if (connected && disclosure.digest) context.agreement = { digest: disclosure.digest, limitation: disclosure.limitation };
    const answer = connected ? await invite(human, agent.instance, context, signal, randomUUID(), sources) :
      await localTurn(agent.instance, context, signal);
    if (disclosure) {
      disclosure.repliedAt = new Date().toISOString();
      save(job);
    }
    signal.throwIfAborted();
    if (typeof answer.refusal === "string" && answer.refusal.trim()) {
      if (job.source) throw new Error(answer.refusal);
      job.refusal = answer.refusal;
      note(job, agent.name + " declined. " + answer.refusal);
      delete job.error;
      save(job);
      throw new Error(answer.refusal);
    }
    return answer;
  };
  let check = job.pending?.check;
  let disputed = false;
  const generate = async context => {
    signal.throwIfAborted();
    if (job.pending?.round === round) return job.pending.output;
    const sources = sourcesNote(job.files);
    const previous = job.reports.at(-1);
    const writer = { ...context, material: job.material, clarifications: job.clarifications };
    if (job.files?.length) writer.files = job.files;
    if (previous && previous.text === context.previousReport) {
      const suffix = (previous.check ? appendix(previous.check) : "") + sources;
      if (suffix && previous.text.endsWith(suffix)) writer.previousReport = previous.text.slice(0, -suffix.length);
    }
    if (job.correction) {
      writer.previousReport = job.correction.draft;
      writer.feedback = job.correction.note;
      writer.conversation = [...(context.conversation ?? []), ...job.dialogue.slice(-3)];
    }
    if (job.limited) {
      if (writer.task !== job.goal) throw new Error("The task differs from the agreed purpose.");
      delete writer.conversation;
    }
    // File bytes travel separately and have their own size limit.
    const budget = JSON.stringify(writer, (key, value) => key === "content" ? undefined : value);
    if (Buffer.byteLength(budget) > 32768) throw new Error("Review context exceeds the input budget.");
    const required = job.independent || !!job.correction || !!previous?.check;
    if (required) writer.format = totalFormat(job.files);
    const cached = job.unchecked?.round === round;
    const answer = cached ? job.unchecked.answer : await write(writer);
    signal.throwIfAborted();
    if (!answer.report) return answer;
    if (typeof answer.report !== "string" || !answer.report.trim() || answer.report === writer.previousReport) {
      throw new Error("Expected a new draft.");
    }
    if (!required && answer.delegate !== "table") return { ...answer, report: answer.report + sources };
    if (!cached) {
      if (agent.capability !== "report" || agent.instance === tableInstance || agent.agent === "table") {
        throw new Error("Only a separate report writer can request a check.");
      }
      job.unchecked = { round, answer };
      say(job, "consult", required ? "I’m sending the figures for an independent check." :
        "I’ve asked the table checker to verify the figures before review.", agent.name);
      delete job.error;
      save(job);
    }
    while (occupied.has("table")) await delay(100, undefined, { signal });
    occupied.set("table", job.id);
    let result;
    try {
      result = await localTurn(tableInstance, {
        independent: true, ...(job.files?.length ? { files: job.files } :
          { material: job.material || job.clarifications.at(-1)?.answer || "" }), clarifications: [],
      }, signal);
    } finally {
      occupied.delete("table");
    }
    signal.throwIfAborted();
    const finding = compareTotals(answer.report, result, job.files);
    check = finding.message;
    disputed = finding.disputed;
    delete job.unchecked;
    return { ...answer, report: answer.report + appendix(check) + sources };
  };
  const result = await writeReport({
    boardURL: job.privateDrafts ? drafts.url : boardURL, boardToken: job.privateDrafts ? settings.drafts.token : settings.agent,
    taskId: job.taskId, requester, signal,
    publicationId: key, generate,
    onDraft(output) {
      signal.throwIfAborted();
      if (job.pending?.round === round) return;
      if (check) say(job, "finding", check, "Table checker");
      delete job.correction;
      const draft = { round, output, key, check };
      if (disputed) {
        job.dispute = draft;
        job.version++;
        delete job.error;
        save(job);
        return false;
      }
      job.pending = draft;
      delete job.error;
      save(job);
    },
  });
  signal.throwIfAborted();
  if (!result) return;
  delete job.error;
  if (result.question) {
    if (job.calls >= 4) throw new Error("No draft was produced within the four-call limit. Start a new request with more detail.");
    job.question = result.question;
    note(job, "Agent asked · " + result.question);
  } else {
    job.reports.push({ entry: result.entry.id, text: job.pending.output.report, check: job.pending.check });
    if (!job.source) {
      job.source = result.entry.id;
      job.firstInstruction = result.instruction;
    }
  }
  delete job.pending;
  save(job);
}

const running = new Map();
async function tick(job) {
  if (["ask", "denied"].includes(job.permission?.scope)) return;
  if (running.has(job.id) || job.dispute || job.error || job.question || job.refusal || job.hold || stopping.signal.aborted) return;
  const controller = new AbortController();
  running.set(job.id, controller);
  try {
    await advance(job, AbortSignal.any([controller.signal, stopping.signal]));
  } catch (error) {
    if (controller.signal.aborted || stopping.signal.aborted || job.refusal || job.permission?.scope === "ask") return;
    job.error = error.message;
    note(job, "Interrupted · " + error.message);
    save(job);
  } finally {
    running.delete(job.id);
  }
}

function earlyControls(job) {
  if (job.source || job.hold === "cancelled" || job.pending) return [];
  if (job.hold) return ["resume", "cancel"];
  return job.refusal ? ["assign", "cancel"] : ["pause", "assign", "cancel"];
}

function limitedScope(job, context) {
  const scope = { purpose: context.task, material: context.material, files: job.files };
  if (context.previousReport) scope.previousReport = context.previousReport;
  if (context.feedback) scope.feedback = context.feedback;
  if (context.clarifications.length) scope.answers = context.clarifications;
  return scope;
}

async function discuss(job, agent, json) {
  const permission = job.permission;
  const proposal = describeScope(permission.offer);
  const controller = new AbortController();
  running.set(job.id, controller);
  job.version++;
  const disclosure = { label: permission.label, instance: agent.instance, proposal, attemptedAt: new Date().toISOString() };
  (job.disclosures ??= []).push(disclosure);
  permission.reply = "No confirmed reply. You can ask again.";
  save(job);
  json(202, { id: job.id });
  try {
    const answer = await invite(human, agent.instance, { proposal }, AbortSignal.any([controller.signal, stopping.signal]));
    controller.signal.throwIfAborted();
    const text = answer.request ?? answer.limitation;
    if (typeof text !== "string" || !text.trim() || text.length > 1000 || text.includes("\0")) throw new Error();
    disclosure.repliedAt = new Date().toISOString();
    permission.reply = text;
    if (answer.request === undefined) permission.limitation = text;
    note(job, permission.label + " · " + text);
    job.version++;
    save(job);
  } catch {
    // The durable unconfirmed state also covers a lost reply or restart.
  } finally {
    running.delete(job.id);
  }
}

function view() {
  return { live, files, boardURL, finished: jobs.length - active.size, triggers: triggers.view(), agents: [...agents.values()].map(agent => ({
    local: !recipient(agent), id: agent.agent, capability: agent.capability, name: agent.name, description: agent.description, status: status(agent),
  })), jobs: Array.from(active, job => ({
    id: job.id, name: job.name, trigger: job.trigger, files: job.files, limited: job.limited,
    selectable: !job.limited && !job.source && !job.correction,
    material: job.permission?.scope === "ask" ? job.material : undefined, goal: job.goal, clarifications: job.clarifications,
    localOnly: job.localOnly, permission: job.permission?.offer ? { ...job.permission, discussing: running.has(job.id),
      digest: scopeDigest(job.permission.key, job.permission.offer, job.permission.limitation) } : job.permission,
    dialogue: job.dialogue, dispute: job.dispute?.output.report,
    question: job.question, error: running.has(job.id) ? undefined : job.error,
    calls: job.calls, canRetry: job.calls < 4 || !!job.pending || !!job.unchecked, reports: job.reports, revision: job.version,
    independent: job.independent, checking: !!job.unchecked,
    writing: occupied.get(job.agent) === job.id,
    agent: job.agent, agentName: agents.get(job.agent)?.name ?? job.agent, hold: job.hold, refusal: job.refusal, events: job.events.map(event => event.message ?? event), disclosures: job.disclosures,
    controls: earlyControls(job),
  })) };
}

function history() {
  return jobs.map(job => {
    const original = job.original ?? job;
    const review = job.closedReview ?? clients.get(job.id)?.history();
    // Early limited requests saved the full goal but only the selected file metadata.
    const inputs = original.files ?? (job.limited ? references(original.goal, files) : []);
    const events = job.events.map(event => typeof event === "string" ? { message: event } : event);
    if (!job.startedAt) {
      for (const turn of job.clarifications) events.push({ message: turn.question + "\n" + turn.answer });
    }
    return {
      id: job.id, name: job.name, trigger: job.trigger, publicationBoard: boardURL, startedAt: job.startedAt, cancelledAt: job.cancelledAt,
      goal: original.goal, material: original.material, invited: job.invited, localOnly: job.localOnly,
      independent: job.independent, limited: job.limited, files: inputs,
      agent: job.writer ?? job.agent, reports: job.reports, disclosures: job.disclosures,
      hold: job.hold, error: running.has(job.id) ? undefined : job.error, refusal: job.refusal,
      question: job.question, permission: job.permission?.scope, disputed: !!job.dispute,
      events: [...events, ...(job.dialogue ?? [])], ...review,
    };
  });
}

async function submit(input, json, trigger) {
  if (input?.action === "preview") {
    const file = files.find(file => file.name === input.name);
    if (!file) return json(404, { error: "Unknown source file." });
    return json(200, await read(file));
  }
  const valid = text => typeof text === "string" && !text.includes("\0");
  if (typeof input?.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id)) return json(400, { error: "Invalid request ID." });
  let job = jobs.find(item => item.id === input.id);
  const target = input.agent ?? "";
  if (target !== "" && !agents.has(target)) return json(400, { error: "Unknown agent." });
  const independent = input.action === "start" ? input.independent === true : job?.independent;
  if (independent && target && agents.get(target).capability !== "report") {
    return json(400, { error: "Choose a report writer for an independent check." });
  }
  const localOnly = input.action === "start" ? input.localOnly === true : job?.localOnly;
  if (localOnly && target && recipient(agents.get(target))) return json(400, { error: "Choose a local agent." });
  if (input.action === "start") {
    if (!valid(input.goal) || !input.goal.trim() || input.goal.length > 500 ||
        !valid(input.material) || Buffer.byteLength(input.material) > 12000) {
      return json(400, { error: "Include a goal and at most 12,000 bytes of source text." });
    }
    let selected;
    try { selected = references(input.goal, files); }
    catch (error) { return json(400, { error: error.message }); }
    if (selected.length > 5 || selected.reduce((sum, file) => sum + (file.image ? 0 : file.size), Buffer.byteLength(input.material)) > 12000) {
      return json(400, { error: "Use up to five files and 12,000 bytes in total including pasted material." });
    }
    if (selected.reduce((sum, file) => sum + (file.image ? file.size : 0), 0) > imageLimit) {
      return json(400, { error: "Use up to 5 MiB of images per request." });
    }
    if (job) return (job.original ?? job).goal === input.goal && (job.original ?? job).material === input.material && job.invited === target && !!job.localOnly === localOnly && !!job.independent === independent
      ? json(200, { id: job.id }) : json(409, { error: "This request ID is already in use." });
    job = { id: input.id, trigger, startedAt: new Date().toISOString(), name: "#" + (jobs.length + 1) + " " + (input.goal.length > 80 ? input.goal.slice(0, 79) + "…" : input.goal),
      version: 0, privateDrafts: true, localOnly, independent, files: selected, invited: target, agent: target, events: [],
      goal: input.goal, material: input.material, calls: 0, clarifications: [], reports: [],
      credentials: { requester: secret(), approver: secret(), operator: secret() } };
    jobs.push(job);
  } else {
    if (!job || job.closedReview || input.revision !== job.version || job.hold === "cancelled") return json(409, { error: "Refresh this request." });
    const permission = job.permission;
    if (input.action === "revoke" && ["once", "request"].includes(permission?.scope)) {
      note(job, "You revoked permission for " + permission.label + ".");
      delete job.permission;
      // Stop an outstanding dispatch, but let cached drafts finish local checks and publication.
      if (running.has(job.id) && !job.pending && !job.unchecked && occupied.get(job.agent) === job.id) {
        running.get(job.id).abort();
        job.error = "Permission revoked. A call already sent may still finish. Retry to ask again.";
      }
    } else if (earlyControls(job).includes(input.action)) {
      running.get(job.id)?.abort();
      if (running.has(job.id)) delete job.error;
      if (["assign", "cancel"].includes(input.action)) {
        delete job.permission;
        delete job.unchecked;
        delete job.dispute;
        delete job.correction;
      }
      if (input.action === "assign") {
        job.agent = target;
        delete job.writer;
        delete job.error;
        delete job.question;
        delete job.refusal;
        note(job, target ? "You invited " + agents.get(target).name + "." : "You opened the request to available agents.");
      } else {
        if (input.action === "cancel") job.cancelledAt = new Date().toISOString();
        job.hold = { pause: "paused", cancel: "cancelled" }[input.action];
        note(job, "You " + (job.hold ?? "resumed") + " the request.");
      }
    } else if (running.has(job.id) && permission?.offer && input.action === "deny") {
      running.get(job.id).abort();
      permission.scope = "denied";
      note(job, "You stopped negotiating with " + permission.label + ".");
    } else if (running.has(job.id) || job.hold) return json(409, { error: "Refresh this request." });
    else if (permission?.scope === "ask" && ["select", "discuss", "agree", "once", "request", "deny"].includes(input.action)) {
      const agent = agents.get(job.agent);
      if (input.action !== "deny" && (!agent || recipient(agent)?.key !== permission.key || status(agent) === "offline")) {
        delete job.permission;
        job.version++;
        save(job);
        return json(409, { error: "The worker changed or went offline. Refresh to check the new request." });
      }
      if (input.action === "select") {
        if (job.limited || job.source || job.correction) return json(409, { error: "This request already started." });
        let offer;
        try { offer = await selectScope(job, input, read); }
        catch (error) { return json(400, { error: error.message }); }
        if (job.version !== input.revision) return json(409, { error: "Refresh this request." });
        permission.offer = offer;
        delete permission.limitation;
        delete permission.reply;
      } else if (input.action === "discuss") {
        if (!permission.request || !permission.offer || permission.limitation) return json(409, { error: "Refresh this proposal." });
        return discuss(job, agent, json);
      } else if (input.action === "agree") {
        if (!permission.offer || permission.request && !permission.limitation ||
            input.digest !== scopeDigest(permission.key, permission.offer, permission.limitation)) {
          return json(409, { error: "Review the current proposal before agreeing." });
        }
        if (!job.limited) {
          const { purpose, material, files } = permission.offer;
          job.original = { goal: job.goal, material: job.material, files: job.files };
          job.goal = purpose;
          job.material = material;
          job.files = files;
          job.limited = true;
        }
        permission.digest = input.digest;
        permission.scope = "once";
        permission.grantedAt = new Date().toISOString();
        note(job, "You agreed to one limited attempt by " + permission.label + " · " + job.goal);
        delete permission.offer;
      } else {
        if (input.action !== "deny" && (permission.request || permission.offer || job.limited)) {
          return json(409, { error: "Agree to the previewed selection first." });
        }
        permission.scope = input.action === "deny" ? "denied" : input.action;
        if (input.action !== "deny") permission.grantedAt = new Date().toISOString();
        const choice = { once: " for one attempt.", request: " for this request, including revisions.", deny: "." };
        note(job, (input.action === "deny" ? "You refused disclosure to " : "You allowed disclosure to ") + permission.label + choice[input.action]);
      }
    } else if (permission?.scope === "denied" && input.action === "reconsider") {
      note(job, "You reopened the sharing decision for " + permission.label + ".");
      delete job.permission;
    } else if (job.dispute && ["revise", "keep"].includes(input.action)) {
      const { round, output, check } = job.dispute;
      if (job.source) {
        const run = await (await connect(job)).read();
        if (job.version !== input.revision || run.roundId !== round ||
            !run.actions.some(offer => offer.action === "replace-report" && offer.method === "POST")) {
          return json(409, { error: "This revision is no longer available. Refresh the inbox." });
        }
      }
      if (input.action === "revise") {
        if (job.calls >= 4 || !valid(input.note) || !input.note.trim() || input.note.length > 1000) {
          return json(400, { error: "A revision needs a remaining writer attempt and a note up to 1,000 characters." });
        }
        const suffix = appendix(check) + sourcesNote(job.files);
        job.correction = { draft: output.report.slice(0, -suffix.length), note: input.note.trim() };
        say(job, "request-changes", job.correction.note, "You requested a correction");
      } else {
        job.pending = job.dispute;
        say(job, "keep", "Send both totals to the reviewer. The disagreement is still open.", "You");
      }
      delete job.dispute;
    } else if (input.action === "answer" && job.question && valid(input.answer) && input.answer.trim() && input.answer.length <= 2000) {
      note(job, "You answered · " + input.answer);
      job.clarifications.push({ question: job.question, answer: input.answer });
      delete job.question;
    } else if (input.action === "retry" && job.error && input.calls === job.calls) {
      note(job, "You retried the request.");
      delete job.error;
    } else return json(409, { error: "That action is no longer available." });
    job.version++;
  }
  save(job);
  if (job.hold === "cancelled") active.delete(job);
  else {
    active.add(job);
    void tick(job);
  }
  return json(202, { id: job.id });
}

const startup = AbortSignal.timeout(10_000);
for (;;) {
  try { await coordinator.details({ signal: startup }); break; }
  catch (error) {
    if (error.cause?.code !== "ECONNREFUSED") throw error;
    await delay(50);
  }
}
async function builtin(profile, respond) {
  const token = profile.agent === "table" ? settings.workers.table : settings.workers.writer;
  const turns = privateTurns();
  const worker = turns.receive(withSources(boardURL, token, respond, read));
  const instance = await serveAgent(new Whiteboard(boardURL, token), profile, worker, stopping.signal);
  builtins.set(instance, turns);
  return instance;
}
const writerInstance = await builtin({
  agent: "writer", name: "Report agent", capability: "report",
  description: live ? "Drafts and revises reports using OpenAI." : "Assembles notes and review comments offline.",
}, consultingWriter(live ? (...args) => openAIReport(process.env.OPENAI_API_KEY, process.env.OPENAI_MODEL)(...args) : offline));
const offlineInstance = live ? await builtin({
  agent: "offline", name: "Offline writer", capability: "report",
  description: "Assembles notes and review comments locally without sending to OpenAI.",
}, consultingWriter(offline)) : null;
const tableInstance = await builtin({
  agent: "table", name: "Table checker", capability: "table",
  description: "Totals two-column CSV and flags repeated labels locally.",
}, checkTable);
// An opt-in connected worker for the offline negotiation walkthrough.
await serveAgent(new Whiteboard(boardURL, settings.workers.table), {
  agent: "scoped-table", name: "Scoped table checker", capability: "table",
  description: "Negotiates a limited extract before counting.",
  scopeRequest: "I need one CSV with a label and an amount. Choose the rows and columns I may count.",
}, withSources(boardURL, settings.workers.table, checkTable), stopping.signal, proposal => {
  if (proposal.files.length !== 1 || proposal.files[0].columns !== 2 || proposal.materialBytes) {
    return { request: "Please offer just two CSV columns and no pasted text." };
  }
  return { limitation: "I can total the " + proposal.files[0].rows + " selected rows. I can’t verify missing records or opening balances." };
});
async function discover() {
  for (const [id, agent] of await discoverAgents(human)) agents.set(id, agent);
}
await discover();
const discovery = setInterval(() => discover().catch(() => {
  if (!stopping.signal.aborted) console.error("Could not refresh agent availability.");
}), 5000);
stopping.signal.addEventListener("abort", () => clearInterval(discovery));
for (const job of jobs) {
  job.version ??= job.clarifications.length;
  job.events ??= [];
  job.agent ??= "writer";
  if (active.has(job) && job.source) await connect(job);
}
const triggers = triggerWorker(db, coordinator, {
  priorRuns: jobs,
  async start(id, post, trigger) {
    await submit({ id, action: "start", goal: post.goal, material: post.material ?? "", localOnly: true },
      (status, data) => { if (status >= 400) throw new Error(data.error); }, trigger);
  },
  publications(task) {
    // Trust the coordinator's receipt, never a lookalike handoff posted by another worker.
    return jobs.filter(job => job.goal === task && (job.closedReview || clients.has(job.id))).flatMap(job => {
      const { handoffEntryId, publishedAt } = job.closedReview ?? clients.get(job.id).history();
      return publishedAt ? [{ type: "handoff", at: Date.parse(publishedAt), entryId: handoffEntryId,
        parentId: job.id, task, path: job.trigger?.path }] : [];
    }).sort((a, b) => a.at - b.at);
  },
});
await serveInbox(sources, { view, history, submit, upload, triggers });
console.log("Private read-only token for board Activity " + settings.observer);
if (oversight) {
  console.log("Independent observer · all workspace reviews");
  await serveInbox(observers, undefined, triggers);
}
setInterval(() => active.forEach(tick), 1000);
void triggers.tick();
setInterval(() => triggers.tick(), 5000);
