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
import { requesterClient } from "./linda-requester.mjs";
import { openAIReport } from "./openai-report.mjs";

const [binary, ...args] = process.argv.slice(2);
const live = args.includes("--live");
if (!binary || args.some(arg => arg !== "--live")) throw new Error("Usage: node examples/linda-workspace.mjs dist/whiteboard-linda [--live]");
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

let settings = records.find(row => row.id === "settings");
if (!settings) {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  listener.close();
  const issue = (name, roles = "read,post") => JSON.parse(cli("access", "issue", "work", name, roles)).token;
  cli("board", "create", "work", "Workspace");
  settings = { id: "settings", port, agent: issue("Report agent"), human: issue("Workspace owner"), coordinator: issue("Coordinator"), observer: issue("Observer", "read") };
  save(settings);
}
// A restored board must reclaim its original port before receiving any credentials.
const probe = createServer().listen(settings.port, "127.0.0.1");
await once(probe, "listening");
probe.close();
const host = "127.0.0.1:" + settings.port;
const boardURL = "http://" + host + "/api/boards/work";
const human = new Whiteboard(boardURL, settings.human);
const coordinator = new Whiteboard(boardURL, settings.coordinator);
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
const sources = [];
const clients = new Map();

async function connect(job) {
  if (clients.has(job.id)) return clients.get(job.id);
  const state = new DatabaseSync(join(folder, job.id + ".db"));
  try {
    lockCoordinator(state);
    const owner = createHash("sha256").update(settings.coordinator).digest("hex");
    const server = await serveFileControls(state, coordinator, settings.coordinator, owner, job.source,
      job.port ?? 0, await coordinator.details(), job.credentials);
    job.port = server.address().port;
    save(job);
    const url = "http://127.0.0.1:" + job.port;
    sources.push(...inboxSources([{ name: job.name, url, ...job.credentials }]));
    const client = requesterClient(url, job.credentials.requester);
    clients.set(job.id, client);
    return client;
  } catch (error) {
    state.close();
    throw error;
  }
}

function offline(context) {
  const data = context.material || context.clarifications.at(-1)?.answer;
  if (!data) return { report: "", instruction: "What figures or notes should I use?" };
  const notes = (context.conversation ?? []).filter(turn => turn.action === "request-changes");
  return {
    report: [context.task, data, ...notes.map(turn => "Review note: " + turn.message)].join("\n\n"),
    instruction: "I assembled the supplied notes in offline mode. Could you check the report?",
  };
}

async function advance(job) {
  if (job.source) {
    const client = await connect(job);
    const run = await client.read();
    // A replacement may have committed just before the supervisor shut down.
    if (job.pending && run.report.uri.endsWith("/" + job.pending.key + ".txt")) {
      job.reports.push({ entry: run.sourceEntryId, text: job.pending.output.report });
      delete job.pending;
      save(job);
    }
    if (run.publishing) return;
    if (run.actions.some(action => action.action === "request-review")) {
      await client.act(run, "request-review", { instruction: job.firstInstruction });
      return;
    }
    if (run.actions.some(action => action.action === "continue")) {
      await client.act(run, "continue");
      return;
    }
    if (!run.actions.some(action => action.action === "replace-report")) return;
    await draft(job, run.roundId, client);
  } else {
    const turn = job.clarifications.length;
    const request = await human.post({ kind: "report-request", task: job.goal, material: job.material,
      clarifications: job.clarifications }, { key: job.id + ":" + turn });
    job.taskId = request.id;
    await draft(job, "first-" + turn);
  }
}

async function draft(job, round, requester) {
  const key = job.pending?.round === round ? job.pending.key : randomUUID();
  const generate = async (context, signal) => {
    if (job.pending?.round === round) return job.pending.output;
    if (job.calls >= 4) throw new Error("This request has reached its four-call limit.");
    job.calls++;
    // Persist before the network call. Restarting must not silently buy another generation.
    job.error = "Writing was interrupted. Try again to start another draft.";
    save(job);
    const writer = live ? openAIReport(process.env.OPENAI_API_KEY, process.env.OPENAI_MODEL) : offline;
    return writer(context, signal);
  };
  const result = await writeReport({
    boardURL, boardToken: settings.agent, taskId: job.taskId, requester, signal: stopping.signal,
    publicationId: key, generate,
    onDraft(output) {
      job.pending = { round, output, key };
      delete job.error;
      save(job);
    },
  });
  if (!result) return;
  delete job.error;
  if (result.question) {
    if (job.calls >= 4) throw new Error("No draft was produced within the four-call limit. Start a new request with more detail.");
    job.question = result.question;
  } else {
    job.reports.push({ entry: result.entry.id, text: job.pending.output.report });
    if (!job.source) {
      job.source = result.entry.id;
      job.firstInstruction = result.instruction;
    }
  }
  delete job.pending;
  save(job);
}

const running = new Set();
async function tick(job) {
  if (running.has(job.id) || job.error || job.question || stopping.signal.aborted) return;
  running.add(job.id);
  try {
    await advance(job);
  } catch (error) {
    job.error = error.message;
    save(job);
  } finally {
    running.delete(job.id);
  }
}

function view() {
  return { live, jobs: jobs.map(job => ({
    id: job.id, name: job.name, goal: job.goal, clarifications: job.clarifications,
    question: job.question, error: running.has(job.id) ? undefined : job.error,
    calls: job.calls, canRetry: job.calls < 4 || !!job.pending, reports: job.reports, revision: job.clarifications.length,
  })) };
}

function submit(input, json) {
  const valid = text => typeof text === "string" && !text.includes("\0");
  if (typeof input?.id !== "string" || !/^[a-f0-9-]{36}$/.test(input.id)) return json(400, { error: "Invalid request ID." });
  let job = jobs.find(item => item.id === input.id);
  if (input.action === "start") {
    if (!valid(input.goal) || !input.goal.trim() || input.goal.length > 500 ||
        !valid(input.material) || Buffer.byteLength(input.material) > 12000) {
      return json(400, { error: "Include a goal and at most 12,000 bytes of source text." });
    }
    if (job) return job.goal === input.goal && job.material === input.material
      ? json(200, { id: job.id }) : json(409, { error: "This request ID is already in use." });
    job = { id: input.id, name: "#" + (jobs.length + 1) + " " + (input.goal.length > 80 ? input.goal.slice(0, 79) + "…" : input.goal),
      goal: input.goal, material: input.material, calls: 0, clarifications: [], reports: [],
      credentials: { requester: secret(), approver: secret(), operator: secret() } };
    jobs.push(job);
  } else {
    if (!job || running.has(job.id) || input.revision !== job.clarifications.length) return json(409, { error: "Refresh this request." });
    if (input.action === "answer" && job.question && valid(input.answer) && input.answer.trim() && input.answer.length <= 2000) {
      job.clarifications.push({ question: job.question, answer: input.answer });
      delete job.question;
    } else if (input.action === "retry" && job.error && input.calls === job.calls) delete job.error;
    else return json(409, { error: "That action is no longer available." });
  }
  save(job);
  void tick(job);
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
for (const job of jobs) if (job.source) await connect(job);
await serveInbox(sources, { view, submit });
console.log("Private read-only token for board Activity " + settings.observer);
setInterval(() => jobs.forEach(tick), 1000);
