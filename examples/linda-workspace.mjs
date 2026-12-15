// Local supervisor. Each request owns a durable file coordinator and a separate set of roles.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { requestLifecycle, secret, note, say, appendix, earlyControls } from "./linda-requests.mjs";
import { writeReport } from "./linda-report-worker.mjs";
import { triggerWorker } from "./linda-triggers.mjs";
import { requesterClient } from "./linda-requester.mjs";
import { checkTable, compareTotals, consultingWriter, totalFormat, discoverAgents, invite, serveAgent } from "./linda-agents.mjs";
import { attachments, references, sourcesNote, withSources } from "./linda-attachments.mjs";
import { destination, permits, privateTurns } from "./linda-permissions.mjs";
import { scopeDigest } from "./linda-scope.mjs";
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
const clients = new Map();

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
    publicationId: key, retryUpload: job.pending?.round === round, generate,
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

function limitedScope(job, context) {
  const scope = { purpose: context.task, material: context.material, files: job.files };
  if (context.previousReport) scope.previousReport = context.previousReport;
  if (context.feedback) scope.feedback = context.feedback;
  if (context.clarifications.length) scope.answers = context.clarifications;
  return scope;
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
const { submit, active, running, tick, status } = requestLifecycle({
  jobs, save, advance, connect, agents, occupied, recipient, human, files, read, signal: stopping.signal,
});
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
