async function run() {
  const [mode, value, ...extra] = process.argv.slice(2);
  if (extra.length || !(
    (mode === "request" && value?.trim()) ||
    (mode === "replace" && /^[1-9][0-9]*$/.test(value ?? "")) ||
    (mode === "resume" && value === undefined)
  )) {
    throw new Error("Usage: node examples/linda-report-agent.mjs request <instruction> | replace <result-entry-id> | resume");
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
  function act(action, input = {}) {
    const offer = state.actions.find(item => item.action === action);
    if (!offer) throw new Error("The coordinator does not offer " + action + " right now.");
    return call(offer.href, {
      method: offer.method, body: JSON.stringify(input),
      headers: { "Content-Type": "application/json", "Idempotency-Key": action + ":" + state.roundId },
    });
  }
  if (mode === "request") {
    if (state.reviewRequest !== value) await act("request-review", { instruction: value });
    console.log("Review requested for report entry " + state.sourceEntryId + ". Waiting for a person.");
    return;
  }
  if (mode === "replace") {
    if (state.sourceEntryId !== value) await act("replace-report", { entryId: value });
    console.log("Replacement report entry " + value + " is waiting for review.");
    return;
  }
  switch (state.status) {
    case "paused":
    case "stopped":
      console.log("Run " + state.status + ". " + state.holdReason);
      return;
    case "changes-requested":
      console.log("Changes requested. " + state.changesReason);
      return;
    case "needs-retry":
      console.log("Waiting for the operator to retry publication.");
      return;
    case "accepted":
    case "completed": {
      const ready = state.handoffEntryId ?? (await act("continue")).handoffEntryId;
      console.log(ready ? "Report cleared for handoff. Entry " + ready + "." : "The handoff is pending.");
      return;
    }
    default:
      console.log("Waiting for a person to confirm the report.");
  }
}

try {
  await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
