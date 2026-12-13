import { requesterClient } from "./linda-requester.mjs";

async function run() {
  const [mode, value, ...extra] = process.argv.slice(2);
  const [instruction] = extra;
  const response = { agree: "accept-terms", counter: "counter-terms", reject: "reject-terms" };
  if (Object.hasOwn(response, mode)) {
    if (!value || (mode === "counter" ? extra.length !== 1 || !instruction.trim() : extra.length)) {
      throw new Error("Use agree <proposal-id> | counter <proposal-id> <terms> | reject <proposal-id>.");
    }
  } else if ((extra.length && (mode !== "replace" || extra.length > 1 || !instruction.trim())) || !(
    (mode === "request" && value?.trim()) ||
    (mode === "replace" && /^[1-9][0-9]*$/.test(value ?? "")) ||
    (mode === "resume" && value === undefined)
  )) {
    throw new Error("Usage: node examples/linda-report-agent.mjs request <instruction> | replace <result-entry-id> [instruction] | resume | agree <proposal-id> | counter <proposal-id> <terms> | reject <proposal-id>");
  }
  const client = requesterClient(process.env.LINDA_ACTION_URL, process.env.LINDA_REQUESTER_TOKEN);
  const state = await client.read();
  const act = (action, input) => client.act(state, action, input);
  if (Object.hasOwn(response, mode)) {
    if (state.terms?.id !== value) throw new Error("The proposal changed. Read the current terms with resume.");
    const result = await act(response[mode], instruction ? { terms: instruction } : {});
    console.log("Review terms " + result.terms.status + ". The report still needs review.");
    return;
  }
  if (mode === "request") {
    const current = state.status === "awaiting-confirmation" && state.reviewRequest === value
      ? state : await act("request-review", { instruction: value });
    console.log("Review requested for report entry " + current.sourceEntryId +
      (current.status === "awaiting-confirmation" ? ". Waiting for a person." : ". Run status is " + current.status + "."));
    return;
  }
  if (mode === "replace") {
    const current = state.status === "awaiting-confirmation" && state.replacementEntryId === value
      ? state : await act("replace-report", { entryId: value, instruction });
    if (instruction && current.reviewRequest !== instruction) throw new Error("This revision already has a different review request.");
    console.log("Replacement report entry " + value +
      (current.status === "awaiting-confirmation" ? " is waiting for review." : " registered. Run status is " + current.status + "."));
    return;
  }
  if (state.status === "awaiting-confirmation" && state.terms?.status === "proposed") {
    console.log(state.terms.by === "approver" ? "Reviewer proposal " + state.terms.id + "\n" + state.terms.text :
      "Waiting for the reviewer to consider the counteroffer.");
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
