import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { openAIReport } from "./openai-report.mjs";
import { verifiedReport } from "./linda-report.mjs";
import { writeReport } from "./linda-report-worker.mjs";
import { requesterClient } from "./linda-requester.mjs";
import { exitBeforeReply } from "./linda-interrupt.mjs";

const [file, ...extra] = process.argv.slice(2);
const live = extra[0] === "--live";
const oversight = extra[0] === "--oversight";
if (!file || extra.length > 1 || (extra.length && !live && !oversight)) {
  console.error("Usage: node examples/linda-rehearsal.mjs dist/whiteboard-linda [--live | --oversight]");
  process.exit(1);
}
const binary = resolve(file);
const example = name => fileURLToPath(new URL("./linda-" + name + ".mjs", import.meta.url));
const secret = () => randomBytes(32).toString("base64url");
const folder = await mkdtemp(join(tmpdir(), "whiteboard-rehearsal-"));
const children = new Set();
const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => interrupted.abort());

// Never inherit credentials, database locations or file stores from a real deployment.
const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
const options = { cwd: folder, env, timeout: 15_000, encoding: "utf8", stdio: "pipe" };
const cli = (...args) => execFileSync(binary, args, options);

function launch(command, args, environment) {
  interrupted.signal.throwIfAborted();
  const child = spawn(command, args, { cwd: folder, env: environment, stdio: ["pipe", "pipe", "inherit"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function address(child) {
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await once(lines, "line", {
      signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(10_000)]),
    });
    return new URL(line.match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)[0]);
  } finally {
    lines.close();
  }
}

async function rehearse() {
  cli("board", "create", "demo", "Handoff rehearsal");
  const token = (actor, permissions = "post,read") => JSON.parse(cli("access", "issue", "demo", actor, permissions)).token;
  const agent = token("Report agent");
  const coordinator = token("Coordinator");
  const observer = token("Observer", "read");
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const host = "127.0.0.1:" + socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const server = launch(binary, ["serve"], { ...env, WHITEBOARD_ADDR: host });
  const origin = "http://" + host;
  const board = new Whiteboard(origin + "/api/boards/demo", agent);
  const startup = AbortSignal.timeout(10_000);
  for (;;) {
    interrupted.signal.throwIfAborted();
    if (!children.has(server)) throw new Error("The temporary whiteboard stopped.");
    try {
      await board.details({ signal: startup });
      break;
    } catch (error) {
      if (error.cause?.code !== "ECONNREFUSED") throw error;
      await delay(50);
    }
  }
  const task = await board.post({ kind: "regional-report", task: "Check regional totals", north: 12, south: 18 });
  function scripted({ previousReport, facts }) {
    return previousReport ? {
      report: previousReport + "Calculation: 12 + 18 = 30\n",
      instruction: "I added the calculation below the total. Could you check the revised report?",
    } : {
      report: `Rehearsal report\nNorth: ${facts.North}\nSouth: ${facts.South}\nTotal: ${facts.total}\n`,
      instruction: "Could you check that North and South add up to 30 before I send the report?",
    };
  }
  const generate = live ? openAIReport(process.env.OPENAI_API_KEY, process.env.OPENAI_MODEL) : scripted;
  const worker = { boardURL: board.url, boardToken: agent, taskId: task.id, generate, signal: interrupted.signal };
  const { entry: source, instruction } = await writeReport(worker);
  const operator = secret(), approver = secret(), requester = secret();
  const monitor = oversight ? secret() : undefined;
  const start = (port, preload = []) => launch(process.execPath,
    [...preload, example("file-acceptance"), "run.db", source.id, port], {
      ...env, BOARD_URL: board.url, BOARD_TOKEN: coordinator, LINDA_OPERATOR_TOKEN: operator,
      LINDA_OBSERVER_TOKEN: monitor, LINDA_APPROVER_TOKEN: approver, LINDA_REQUESTER_TOKEN: requester,
    });
  const first = start("0", exitBeforeReply("/entries", "handoff-ready"));
  const run = await address(first);
  const invoke = (...args) => execFileSync(process.execPath, [example("report-agent"), ...args], {
    ...options, env: { ...env, LINDA_ACTION_URL: run.origin, LINDA_REQUESTER_TOKEN: requester },
  });
  const client = requesterClient(run.origin, requester);
  await client.act(await client.read(), "request-review", { instruction });
  const inbox = launch(process.execPath, [example("inbox")], env);
  inbox.stdin.end(JSON.stringify([{ name: live ? "Regional report · Change requests go to OpenAI" : "Regional report", url: run.origin, operator, approver }]));
  console.log("Private inbox " + (await address(inbox)).href);
  console.log("Choose Review now to open the report in a new tab.");
  console.log("Check the total in the report. If it adds up, choose Looks good. Ctrl+C ends the rehearsal.");

  console.log(oversight ? "Confirm the first report to let an independent checker inspect it before handoff." :
    live ? "Live mode sends review feedback to OpenAI. Use sample data only. Up to three revisions." :
    "To try a revision, request changes and ask to see the calculation. The sample agent can add it once.");
  let revisions = live ? 3 : 1;

  async function waitFor(status) {
    let previous;
    for (;;) {
      interrupted.signal.throwIfAborted();
      if (!children.has(inbox)) throw new Error("The inbox stopped.");
      const response = await fetch(run, { headers: { Authorization: "Bearer " + operator },
        redirect: "error", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 200);
      const state = await response.json();
      if (state.status === status) return state;
      if (state.status === "changes-requested" && state.publishing) {
        await delay(300, undefined, { signal: interrupted.signal });
        continue;
      }
      if (state.status === "changes-requested" && revisions > 0) {
        const result = await writeReport({ ...worker, requester: client });
        if (!result) continue;
        revisions--;
        console.log("Revision ready. Return to the inbox to see the reply and review the new report.");
        continue;
      }
      if (state.status === "stopped" || state.status === "changes-requested") {
        console.log("Run " + state.status + ". No further work will be sent.");
        return;
      }
      if (state.status !== previous && state.status === "paused") console.log("Paused. Refresh the inbox to resume or stop.");
      previous = state.status;
      await delay(300, undefined, { signal: interrupted.signal });
    }
  }

  let accepted = await waitFor("accepted");
  if (accepted && oversight) {
    // This checker has separate read access to the sample board.
    const checker = requesterClient(run.origin, monitor);
    const snapshot = await checker.read();
    const result = await new Whiteboard(board.url, observer).entry(snapshot.sourceEntryId);
    const bytes = await verifiedReport({ uri: result.payload.report.uri, sha256: snapshot.sha256 }, board.url, observer, {});
    if (!bytes.toString().includes("Calculation:")) {
      await checker.act(snapshot, "challenge", {
        reason: "The report omits the calculation.",
        evidence: "The report lists 12, 18 and 30 but has no calculation line.",
      });
      console.log("An independent checker suspended handoff. Under Needs attention, choose Ask for a revision and request the calculation, dismiss the objection, or uphold it to stop.");
      accepted = await waitFor("accepted");
    }
  }
  if (!accepted) return;
  const exit = once(first, "exit", { signal: AbortSignal.timeout(20_000) });
  // Only the rehearsal child has the interruption installed. A lost reply is expected here.
  assert.throws(() => invoke("resume"), error => error.status === 1);
  assert.equal((await exit)[0], 75);
  async function handoffs() {
    const found = [];
    let cursor;
    do {
      const page = await board.history({ cursor });
      found.push(...page.events.filter(event => event.operation === "post" && event.entry.payload.kind === "handoff-ready"));
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  }
  const before = await handoffs();
  assert.equal(before.length, 1);
  const sent = before[0].entry;
  assert.equal(sent.payload.sourceEntryId, accepted.acceptanceEntryId);
  console.log("The board recorded handoff " + sent.id + ". The coordinator exited before saving the reply.");
  await address(start(run.port));
  console.log("Coordinator restarted. Return to the original inbox and open board Activity under Uncertain. Use the inbox Refresh button if needed.");
  console.log("Temporary read-only board token " + observer);
  console.log("Check handoff " + sent.id + " against acceptance " + accepted.acceptanceEntryId + ", then choose Retry in the inbox.");
  const recovered = await waitFor("completed");
  if (!recovered) return;
  assert.equal(recovered.handoffEntryId, sent.id);
  assert.equal((await handoffs()).length, 1);
  console.log("Recovered exactly one handoff. Entry " + sent.id + " still links to acceptance " + accepted.acceptanceEntryId + ".");
}

try {
  await rehearse();
} catch (error) {
  if (!interrupted.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  await Promise.all([...children].map(async child => {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  }));
  await rm(folder, { recursive: true, force: true });
}
