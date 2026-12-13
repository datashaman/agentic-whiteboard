import { createHash, randomUUID } from "node:crypto";
import { Whiteboard, numberText } from "../shared/whiteboard.mjs";
import { verifiedReport } from "./linda-report.mjs";

function parseCount(text) {
  return /^\d+$/.test(text) ? Number(text) : NaN;
}

export async function writeReport({ boardURL, boardToken, taskId, generate, signal, requester, publicationId = randomUUID(), onDraft }) {
  const board = new Whiteboard(boardURL, boardToken);
  const { payload } = await board.entry(taskId, { signal });
  const { task } = payload;
  if (typeof task !== "string" || !task.trim()) throw new Error("Missing report task.");
  const context = { task };
  if (payload.kind === "report-request" && typeof payload.material === "string") {
    context.material = payload.material;
    if (payload.files?.length) context.files = payload.files;
    context.clarifications = payload.clarifications;
  } else {
    const [north, south] = [payload.north, payload.south].map(value => parseCount(numberText(value)));
    if (payload.kind !== "regional-report" || ![north, south, north + south].every(Number.isSafeInteger)) {
      throw new Error("Invalid regional report task.");
    }
    context.facts = { North: north, South: south, total: north + south };
  }
  const run = await requester?.read();
  const canRevise = state => state.roundId === run.roundId && state.status === "changes-requested" &&
    state.actions.some(offer => offer.action === "replace-report" && offer.method === "POST");
  if (run) {
    if (run.task !== task || run.boardUrl !== board.url) throw new Error("Review does not match this board task.");
    if (!canRevise(run)) return;
    const bytes = await verifiedReport(run.report, board.url, boardToken, {});
    if (bytes.length > 16384) throw new Error("Report exceeds the revision budget.");
    context.previousReport = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    context.conversation = run.thread?.slice(-8);
    context.feedback = run.changesReason;
  }
  if (Buffer.byteLength(JSON.stringify(context)) > 32768) throw new Error("Review context exceeds the input budget.");
  const { report, instruction } = await generate(context, signal);
  if (!run && payload.kind === "report-request" && report === "" && typeof instruction === "string" &&
      instruction.trim() && instruction.length <= 4000) return { question: instruction };
  if (![report, instruction].every(value => typeof value === "string" && value.trim() && !value.includes("\0")) ||
      instruction.length > 4000 || Buffer.byteLength(report) > 16384 || report === context.previousReport) {
    throw new Error("Expected a new report and a short invitation.");
  }
  // A supervisor can hold a validated draft for human input before any upload.
  if (onDraft?.({ report, instruction }) === false) return;
  // A human may have intervened while the model was writing.
  signal.throwIfAborted();
  if (run && !canRevise(await requester.read())) return;
  const uri = new URL("/files/" + new URL(board.url).pathname.split("/").at(-1) + "/" + publicationId + ".txt", board.url);
  const upload = await fetch(uri, {
    method: "PUT", body: report, redirect: "error", headers: { Authorization: "Bearer " + boardToken },
    signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
  });
  if (upload.status === 409) {
    const sha256 = createHash("sha256").update(report).digest("hex");
    await verifiedReport({ uri: uri.href, sha256 }, board.url, boardToken, {});
  } else if (upload.status !== 201) throw new Error("Report upload failed.");
  if (run && !canRevise(await requester.read())) return;
  const entry = await board.post({ kind: "result", task, report: { uri: uri.href } }, { signal, key: publicationId });
  if (run) await requester.act(run, "replace-report", { entryId: entry.id, instruction });
  return { entry, instruction };
}
