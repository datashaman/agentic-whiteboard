import { setTimeout as delay } from "node:timers/promises";
import { APIError } from "../shared/whiteboard.mjs";
import { connectBoard } from "./board-client.mjs";
import { reviseDraft, reviewDraft } from "./draft-review-text.mjs";

const [role, option, ...extra] = process.argv.slice(2);
const shutdown = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => shutdown.abort());

function transient(error) {
  return error instanceof APIError ? error.status >= 500 : error instanceof TypeError || error.name === "TimeoutError";
}

async function replayOnce(send) {
  try {
    return await send();
  } catch (error) {
    if (!transient(error)) throw error;
    return send();
  }
}

async function run(board, id) {
  const attempt = crypto.randomUUID();
  const claim = await replayOnce(() => board.runAction(id, "claim", { attempt, step: role }));
  console.log(`Claimed ${role} for run ${id} as attempt ${attempt}.`);
  if (option === "--stop-after-claim") throw new Error("Stopped after claiming work.");

  const heartbeat = new AbortController();
  const renew = (async () => {
    while (!heartbeat.signal.aborted) {
      await delay(claim.renewMs, undefined, { signal: heartbeat.signal });
      await replayOnce(() => board.runAction(id, "renew", { attempt }, { signal: heartbeat.signal }));
    }
  })().catch(error => {
    if (!heartbeat.signal.aborted) console.error("Could not renew the claim. " + error.message);
  });

  try {
    const output = role === "draft" ? reviseDraft(claim.text) : reviewDraft(claim.text).join("\n");
    await replayOnce(() => board.runAction(id, "complete", { attempt, output }));
    console.log(`Completed ${role} for run ${id}.`);
  } finally {
    heartbeat.abort();
    await renew;
  }
}

try {
  if (!["draft", "review"].includes(role) || (option && !["--once", "--stop-after-claim"].includes(option)) || extra.length) {
    throw new Error("Usage: node examples/managed-draft-worker.mjs draft|review [--once|--stop-after-claim]");
  }
  const board = await connectBoard({ timeoutMs: 4000 });
  await board.workflow();
  while (!shutdown.signal.aborted) {
    try {
      const next = await board.nextRun(role, { signal: shutdown.signal });
      if (next) await run(board, next.id);
      if (option) {
        if (!next) throw new Error("No matching work is ready.");
        break;
      }
    } catch (error) {
      if (shutdown.signal.aborted) break;
      if (option || (!transient(error) && !["run_unavailable", "claim_expired", "board_archived"].includes(error.code))) throw error;
      if (error.code !== "run_unavailable") console.error(error.message);
    }
    await delay(1000, undefined, { signal: shutdown.signal });
  }
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
