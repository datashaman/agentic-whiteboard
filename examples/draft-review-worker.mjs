import { connectBoard } from "./board-client.mjs";
import { reviseDraft, reviewDraft } from "./draft-review-text.mjs";

async function run() {
  const [role, option, ...extra] = process.argv.slice(2);
  if (!["writer", "reviewer"].includes(role) || (option && option !== "--stop-after-take") || extra.length) {
    throw new Error("Usage: node examples/draft-review-worker.mjs writer|reviewer [--stop-after-take]");
  }

  const writing = role === "writer";
  const action = writing ? "revise-draft" : "review-draft";
  const board = await connectBoard();
  const work = await board.take({ pattern: { kind: "work", action }, waitMs: 10_000 });
  if (!work) {
    console.log("No work with action " + JSON.stringify(action) + " on " + board.url + ".");
    return;
  }
  if (option) {
    throw new Error("Stopped after taking entry " + work.id + ". Repost that entry from Activity to resume.");
  }

  const { task, issue, text } = work.payload;
  if (typeof task !== "string" || !task.trim() || typeof text !== "string" || !text.trim()) {
    throw new Error("Entry " + work.id + " needs a task ID and nonempty text. Recover it from Activity.");
  }

  const source = { task, issue, sourceEntryId: work.id };
  let payload;
  if (writing) {
    payload = {
      ...source, kind: "work", action: "review-draft", title: "Review the revised draft",
      schema: "whiteboard/draft-review-work@1",
      text: reviseDraft(text),
    };
  } else {
    payload = { ...source, schema: "whiteboard/draft-review-result@1", kind: "result", title: "Draft review", feedback: reviewDraft(text) };
  }
  const output = await board.post(payload);
  console.log("Took entry " + work.id + " and posted " + payload.title + " as entry " + output.id + ".");
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
