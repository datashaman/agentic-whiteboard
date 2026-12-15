import { get, node, call, message } from "./linda-inbox-ui.mjs";
import { previewButton } from "./linda-inbox-files.mjs";
import { originLabel } from "./linda-inbox-triggers.mjs";

const runStates = {
  "awaiting-confirmation": "Awaiting review", "awaiting-approval": "Awaiting approval",
  "needs-retry": "Needs retry", "changes-requested": "Changes requested",
  challenged: "Suspended for review", paused: "Paused", stopped: "Stopped", completed: "Completed", accepted: "Report accepted", approved: "Approved",
};

function boardActivity(run, entryId) {
  if (run.privateDraft && entryId && entryId !== run.handoffEntryId) return;
  const url = URL.parse(run.publicationBoard ?? run.boardUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      !/^\/api\/boards\/[^/]+$/.test(url.pathname)) return;
  url.pathname = url.pathname.replace(/^\/api/, "") + (entryId ? "" : "/activity");
  url.search = entryId ? new URLSearchParams({ entry: entryId, event: "post" }) : "";
  url.hash = "";
  const link = node("a", entryId ? String(entryId) : "Open board Activity");
  link.href = url.href;
  link.target = "_blank";
  link.rel = "noreferrer";
  return link;
}

const turns = {
  delegate: "Reviewer created a review link", retry: "Operator retried publication",
  "sync-activity": "Operator requested Activity sync",
  goal: "You", question: "Report agent", answer: "You",
  "request-review": "Report agent",
  "record-evidence": "Operator verified the prerequisite",
  "propose-terms": "Reviewer proposed",
  "counter-terms": "Requester proposed",
  "accept-terms": "Requester agreed",
  "agree-duty": "Reviewer agreed",
  "reject-terms": "Requester declined the proposal",
  "accept-duty": "A reviewer took this on",
  "request-changes": "Reviewer requested changes",
  "replace-report": "Report agent · Revised report",
  decline: "A reviewer declined",
  "raise-concern": "Reviewer raised a concern",
  challenge: "Observer challenged the report",
  veto: "Observer vetoed the report",
  accommodate: "Operator requested a revision",
  dismiss: "Operator dismissed the objection",
  uphold: "Operator upheld the objection",
  pause: "Operator paused work",
  resume: "Operator resumed work",
  stop: "Operator stopped work",
  confirm: "Reviewer confirmed the report",
  continue: "Agent requested handoff",
  "publish-report": "Operator authorised publication",
};

function sharedThread(job, thread = []) {
  const turns = [{ action: "goal", message: job.goal }, ...job.clarifications.flatMap(({ question, answer }) => [
    { action: "question", message: question }, { action: "answer", message: answer },
  ])];
  const dialogue = job.dialogue ?? [];
  let index = 0;
  for (const turn of thread) {
    if (["request-review", "replace-report"].includes(turn.action)) {
      const version = job.reports.findIndex(report => report.entry === turn.sourceEntryId);
      while (dialogue[index]?.version <= version) turns.push(dialogue[index++]);
    }
    turns.push(turn);
  }
  return turns.concat(dialogue.slice(index));
}

function conversation(run, full = false) {
  const thread = node("div", null, "thread");
  const earlier = node("details");
  earlier.append(node("summary", "Earlier replies"));
  if (!full && run.thread.length > 4) thread.append(earlier);
  run.thread.forEach(({ action, at, message, sourceEntryId, speaker }, index) => {
    const turn = node("div", null, "turn");
    const heading = node("div", null, "turn-heading");
    const who = run.job?.agentName ?? run.agent;
    const label = who && ["request-review", "question", "replace-report"].includes(action)
      ? who + (action === "replace-report" ? " · Revised report" : "") : turns[action];
    heading.append(node("strong", speaker ?? label ?? "Workflow update"));
    if (at) {
      const date = new Date(at);
      const time = node("time", date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
      time.dateTime = at;
      heading.append(time);
    }
    turn.append(heading);
    if (message) turn.append(node("p", message, "note"));
    if (!run.privateDraft && ["request-review", "replace-report"].includes(action)) {
      const link = boardActivity(run, sourceEntryId);
      if (link) {
        link.textContent = "Report entry " + sourceEntryId;
        turn.append(link);
      }
    }
    (!full && index < run.thread.length - 4 ? earlier : thread).append(turn);
  });
  if (run.handoffEntryId) {
    const link = boardActivity(run, run.handoffEntryId);
    if (link) {
      link.textContent = "View completed handoff";
      thread.append(link);
    }
  }
  return thread;
}

function disclosureHistory(parent, job) {
  if (!job?.disclosures?.length) return;
  const history = node("details");
  history.append(node("summary", "Disclosure history"));
  const time = value => new Date(value).toLocaleString();
  for (const entry of job.disclosures) {
    if (entry.proposal) {
      const { purpose, materialBytes, files } = entry.proposal;
      history.append(node("p", "Scope discussion · " + entry.label),
        node("p", "Operator offered " + time(entry.attemptedAt) + " · " + purpose),
        node("p", "Description only · " + materialBytes + " bytes of pasted text", "hint"));
      for (const file of files) {
        const counts = file.rows ? " · " + file.rows + " rows, " + file.columns + " columns" : "";
        history.append(node("p", "@" + file.name + " · " + file.size + " bytes" + counts, "hint"));
      }
      history.append(node("p", "Worker key · " + entry.instance, "hint"),
        node("p", entry.repliedAt ? "Reply received " + time(entry.repliedAt) : "No confirmed reply.", "hint"));
      continue;
    }
    const scope = entry.scope === "once" ? "one attempt" : "this request";
    history.append(node("p", entry.purpose + " · attempt " + entry.attempt + " · " + entry.label),
      node("p", "Workspace operator allowed " + scope + (entry.grantedAt ? " on " + time(entry.grantedAt) : "") + ".", "hint"),
      node("p", "Attempted " + time(entry.attemptedAt) + " · " + entry.fields.join(", "), "hint"));
    if (entry.digest) {
      history.append(node("p", "Agreed purpose · " + entry.task), node("p", "Agreement · " + entry.digest, "hint"));
      if (entry.limitation) history.append(node("p", entry.limitation));
    }
    if (entry.instance) history.append(node("p", "Worker key · " + entry.instance, "hint"));
    for (const file of entry.files) history.append(node("p", "@" + file.name + " · SHA-256 " + file.sha256, "hint"));
    if (entry.files.length && entry.instance) {
      const state = entry.receivedAt ? "Files received " + time(entry.receivedAt) :
        entry.releasedAt ? "File transfer started " + time(entry.releasedAt) + " · receipt unconfirmed" : "File contents not released";
      history.append(node("p", state, "hint"));
    }
    history.append(node("p", entry.repliedAt ? "Reply received " + time(entry.repliedAt) : "No confirmed reply.", "hint"));
  }
  parent.append(history);
}

const historyDialog = get("history-dialog");

function outcomeLabel(job) {
  if (job.handoff === "outcome-unknown") return job.status === "stopped" ? "Stopped · uncertain" : "Uncertain";
  if (job.hold === "cancelled") return "Cancelled";
  if (job.hold === "paused") return "Paused";
  if (["challenged", "paused", "stopped", "completed", "needs-retry"].includes(job.status)) return runStates[job.status];
  if (job.error) return "Interrupted";
  if (job.refusal) return "Declined";
  if (job.disputed) return "Disputed";
  if (job.permission === "denied") return "Sharing declined";
  if (job.permission === "ask") return "Awaiting permission";
  if (job.question) return "Awaiting answer";
  return runStates[job.status] ?? "In progress";
}

function timing(job) {
  if (!job.startedAt) return "Start time unavailable";
  const stopped = job.thread?.find(turn => ["stop", "uphold", "veto"].includes(turn.action));
  const end = job.cancelledAt ?? stopped?.at ?? job.publishedAt;
  const seconds = Math.max(0, Math.floor(((end ? Date.parse(end) : Date.now()) - Date.parse(job.startedAt)) / 1000));
  const duration = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return new Date(job.startedAt).toLocaleString() + " · " + duration + (end ? "" : " elapsed");
}

function runAgain(job) {
  if ((get("goal").value || get("material").value) && !confirm("Replace your unsent request with these inputs?")) return;
  historyDialog.close();
  get("new-request").open = true;
  get("goal").value = job.goal;
  get("material").value = job.material;
  get("local-only").checked = !!job.localOnly;
  get("independent").checked = !!job.independent;
  get("agent").value = "";
  get("local-only").onchange();
  if (job.invited) {
    const select = get("agent");
    if (!Array.from(select.options).some(option => option.value === job.invited)) {
      select.add(new Option("Previous agent unavailable · choose another", job.invited));
    }
    select.value = job.invited;
  }
  get("goal").dispatchEvent(new Event("input", { bubbles: true }));
  get("file-status").textContent = "";
  message("Review the original inputs before starting. Permissions and answers have been cleared.");
  get("goal").focus();
}

function historyDetails(parent, job) {
  const again = node("button", "Run again");
  again.onclick = () => runAgain(job);
  parent.append(node("p", job.limited ? "This run used a limited selection. Run again opens the original, full inputs for review." :
    "Run again opens a new request for review. It carries over no permissions.", "hint"), again);
  const roles = { operator: "Operator", observer: "Observer", approver: "Approver", external: "Reviewer", requester: "Requester" };
  const participants = new Set([job.agent, ...(job.disclosures ?? []).map(entry => entry.label),
    ...(job.thread ?? []).map(turn => roles[turn.role])].filter(Boolean));
  if (participants.size) parent.append(node("p", "Participants · " + [...participants].join(", "), "hint"));
  const inputs = node("details");
  inputs.append(node("summary", "Original inputs"), node("p", job.goal));
  if (job.material) inputs.append(node("pre", job.material));
  for (const file of job.files) inputs.append(previewButton(file));
  parent.append(inputs);
  for (const [index, report] of job.reports.entries()) {
    const output = node("details");
    output.append(node("summary", "Report version " + (index + 1) + " · entry " + report.entry), node("pre", report.text));
    parent.append(output);
  }
  for (const objection of job.objections ?? []) {
    const evidence = node("details");
    evidence.append(node("summary", "Objection evidence · entry " + objection.sourceEntryId),
      node("p", objection.reason), node("pre", objection.evidence));
    if (objection.resolution) evidence.append(node("p", turns[objection.resolution] + " · " + objection.rationale));
    parent.append(evidence);
  }
  disclosureHistory(parent, job);
  const timeline = [...job.events, ...(job.thread ?? [])];
  if (job.trigger) {
    timeline.push({ at: new Date(job.trigger.at).toISOString(), speaker: originLabel(job.trigger),
      message: "Rule " + job.trigger.ruleId + (job.trigger.proposedBy ? " · proposed by " + job.trigger.proposedBy.actor : "") +
        " · approved " + new Date(job.trigger.approvedAt).toLocaleString() });
    const link = boardActivity(job, job.trigger.entryId);
    if (job.trigger.entryId && link) {
      link.textContent = "View triggering entry " + job.trigger.entryId;
      parent.append(link);
    }
  }
  if (job.startedAt) timeline.unshift({ at: job.startedAt, speaker: "Request started" });
  for (const entry of job.disclosures ?? []) {
    timeline.push({ at: entry.attemptedAt, speaker: entry.label, message: entry.proposal ? "Scope discussion" : entry.purpose + " requested" });
    if (entry.repliedAt) timeline.push({ at: entry.repliedAt, speaker: entry.label, message: "Reply received" });
  }
  if (job.handoffEntryId) timeline.push({ at: job.publishedAt, speaker: "Handoff recorded" });
  timeline.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  parent.append(node("h3", "Timeline"));
  if (timeline.some(event => !event.at)) parent.append(node("p", "Undated events appear first. Their exact order is unknown.", "hint"));
  parent.append(conversation({ ...job, privateDraft: true, thread: timeline }, true));
  if (job.error) parent.append(node("p", job.error));
}

function showHistory(jobs) {
  const asOf = new Date().toLocaleTimeString();
  const list = get("history-list");
  const search = get("history-search");
  jobs.sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.name.localeCompare(a.name, undefined, { numeric: true }));
  const records = jobs.map(job => {
    const item = node("li", null, "card");
    const details = node("details");
    const summary = node("summary");
    const outcome = outcomeLabel(job);
    summary.append(node("span", outcome, "tag"), job.name, node("p", [job.agent, timing(job), originLabel(job.trigger)].filter(Boolean).join(" · "), "hint"));
    details.append(summary);
    details.ontoggle = () => {
      if (details.open && details.childElementCount === 1) historyDetails(details, job);
    };
    item.append(details);
    const terms = [job.name, job.goal, job.agent, job.invited, outcome, originLabel(job.trigger), job.trigger?.ruleId, ...job.files.map(file => file.name),
      ...job.events.map(event => event.speaker ?? event.message), ...(job.thread ?? []).flatMap(turn => [turn.role, turns[turn.action]]),
      ...(job.disclosures ?? []).map(entry => entry.label)];
    return { item, text: terms.join(" ").toLowerCase() };
  });
  list.replaceChildren(...records.map(record => record.item));
  search.oninput = () => {
    const term = search.value.trim().toLowerCase();
    let count = 0;
    for (const { item, text } of records) {
      item.hidden = !text.includes(term);
      if (!item.hidden) count++;
    }
    get("history-count").textContent = count + " of " + records.length + " runs · snapshot at " + asOf;
  };
  search.oninput();
}

get("history").onclick = async () => {
  const controller = new AbortController();
  historyDialog.onclose = () => {
    controller.abort();
    get("history-list").replaceChildren();
    get("history-search").oninput = null;
  };
  get("history-search").value = "";
  get("history-count").textContent = "Loading runs…";
  historyDialog.showModal();
  try {
    const response = await call("/history", { signal: controller.signal });
    if (!response.ok) throw new Error();
    const jobs = await response.json();
    if (!controller.signal.aborted) showHistory(jobs);
  } catch {
    if (!controller.signal.aborted) get("history-count").textContent = "Couldn’t load runs. Close and reopen history to retry.";
  }
};

export { historyDialog, boardActivity, runStates, sharedThread, conversation, disclosureHistory, turns };
