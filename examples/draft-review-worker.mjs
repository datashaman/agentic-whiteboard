import { connectBoard } from "./board-client.mjs";
import { draftHandoff, draftOutputSchemas } from "./draft-review-text.mjs";
import { publicationSchemas } from "./publication-schemas.mjs";

async function run() {
  const [role, option, ...extra] = process.argv.slice(2);
  if (!["writer", "reviewer"].includes(role) || (option && option !== "--stop-after-take") || extra.length) {
    throw new Error("Usage: node examples/draft-review-worker.mjs writer|reviewer [--stop-after-take]");
  }

  const writing = role === "writer";
  const action = writing ? "revise-draft" : "review-draft";
  const board = await connectBoard();
  const outputSchema = writing ? "draft-review-work" : "draft-review-result";
  const schemas = await publicationSchemas(board, { [outputSchema]: draftOutputSchemas[outputSchema] });
  const work = await board.take({ pattern: { kind: "work", action }, waitMs: 10_000 });
  if (!work) {
    console.log("No work with action " + JSON.stringify(action) + " on " + board.url + ".");
    return;
  }
  if (option) {
    throw new Error("Stopped after taking entry " + work.id + ". Repost that entry from Activity to resume.");
  }

  const payload = draftHandoff(work, writing, schemas);
  const output = await board.post(payload);
  console.log("Took entry " + work.id + " and posted " + payload.title + " as entry " + output.id + ".");
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
