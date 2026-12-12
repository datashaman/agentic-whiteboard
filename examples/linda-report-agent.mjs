import { Whiteboard } from "../shared/whiteboard.mjs";

async function run() {
  const [mode, instruction, ...extra] = process.argv.slice(2);
  if (extra.length || (mode === "request" ? !instruction?.trim() : mode !== "resume" || instruction !== undefined)) {
    throw new Error("Usage: node examples/linda-report-agent.mjs request <instruction> | resume");
  }
  const token = process.env.LINDA_REQUESTER_TOKEN;
  if (!token || !process.env.LINDA_ACTION_URL) throw new Error("Set LINDA_ACTION_URL and LINDA_REQUESTER_TOKEN.");
  const origin = new URL(process.env.LINDA_ACTION_URL);
  if (origin.username || origin.password || !(origin.protocol === "https:" ||
      (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))) {
    throw new Error("Use an HTTPS coordinator URL or HTTP on loopback.");
  }
  async function call(path, options = {}) {
    const url = new URL(path, origin);
    if (url.origin !== origin.origin) throw new Error("The action points to a different coordinator.");
    const response = await fetch(url, {
      ...options, redirect: "error", signal: AbortSignal.timeout(10_000),
      headers: { ...options.headers, Authorization: "Bearer " + token },
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "The coordinator could not complete the request.");
    return data;
  }

  const state = await call("/run");
  if (mode === "request") {
    if (state.reviewRequest !== instruction) {
      const offer = state.actions.find(action => action.action === "request-review");
      if (!offer) throw new Error("A new review request is unavailable for this report.");
      await call(offer.href, {
        method: offer.method, body: JSON.stringify({ instruction }),
        headers: { "Content-Type": "application/json", "Idempotency-Key": "review:" + state.roundId },
      });
    }
    console.log("Review requested for report entry " + state.sourceEntryId + ". Waiting for a person.");
    return;
  }

  if (state.status !== "accepted") {
    console.log(state.status === "needs-retry" ? "Confirmation is saved. Waiting for publication." : "Waiting for a person to confirm the report.");
    return;
  }
  if (!process.env.BOARD_URL || !process.env.BOARD_TOKEN) throw new Error("Set BOARD_URL and BOARD_TOKEN to resume on the board.");
  const board = new Whiteboard(process.env.BOARD_URL, process.env.BOARD_TOKEN);
  if (board.url !== state.boardUrl) throw new Error("Use the board URL assigned to this report.");
  const acceptance = await board.entry(state.acceptanceEntryId);
  if (acceptance.payload.kind !== "acceptance" || acceptance.payload.sourceEntryId !== state.sourceEntryId ||
      typeof acceptance.payload.task !== "string") {
    throw new Error("The acceptance entry does not match the coordinator's report.");
  }
  const ready = await board.post({
    kind: "handoff-ready", title: "Report cleared for handoff", task: acceptance.payload.task,
    sourceEntryId: acceptance.id, report: acceptance.payload.report,
  }, { key: "handoff-ready:" + acceptance.id });
  console.log("Report cleared for handoff. Entry " + ready.id + ".");
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
