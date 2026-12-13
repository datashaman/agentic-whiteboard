import { setTimeout as delay } from "node:timers/promises";
import { APIError } from "../shared/whiteboard.mjs";
import { connectBoard } from "./board-client.mjs";
import { publicationSchemas } from "./publication-schemas.mjs";

const watch = process.argv.includes("--watch");
let stopping = false;
if (watch) {
  const stop = () => { stopping = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function request(operation, send) {
  for (;;) {
    try {
      return await send();
    } catch (error) {
      const transient = error instanceof APIError ? error.status >= 500 : Boolean(error.cause);
      if (!watch || !transient || stopping) throw error;
      console.error(operation + " failed. Retrying in one second. " + error.message);
      await delay(1000);
      if (stopping) throw error;
    }
  }
}

async function run() {
  const board = await connectBoard();
  const action = "uppercase";
  do {
    if (stopping) return;
    const schemas = await request("Check result schema",
      () => publicationSchemas(board, { "uppercase-result": "whiteboard/uppercase-result@1" }));
    if (stopping) return;
    // Let an outstanding Take settle so shutdown can finish any job it claimed.
    const work = await request("Take", () => board.take({ pattern: { kind: "work", action }, waitMs: 10_000 }));
    if (work === null) {
      console.log("No work with action " + JSON.stringify(action) + " on " + board.url + ".");
      continue;
    }

    const { task, text } = work.payload;
    if (typeof task !== "string" || !task.trim() || typeof text !== "string") {
      throw new Error("Entry " + work.id + " needs a nonempty task and a text string. Recover it from Activity.");
    }
    const result = await request("Post result for entry " + work.id, () => board.post({
      schema: schemas["uppercase-result"],
      kind: "result",
      task,
      title: "Uppercase result",
      sourceEntryId: work.id,
      text: text.toUpperCase(),
    }));
    console.log("Took entry " + work.id + " and posted result " + result.id + ".");
  } while (watch && !stopping);
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
