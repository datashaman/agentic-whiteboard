import { get, node, call, message, validOffer, token, sessionKey } from "./linda-inbox-ui.mjs";
import { setupUploads, previewButton, library, extractText } from "./linda-inbox-files.mjs";
import { setupTriggers, originLabel } from "./linda-inbox-triggers.mjs";
import { historyDialog, boardActivity, runStates, sharedThread, conversation, disclosureHistory, turns } from "./linda-inbox-history.mjs";

const duties = {
  "propose-terms": "Suggest different terms",
  "accept-terms": "Agree as requester",
  "agree-duty": "Agree to review",
  "counter-terms": "Make a counteroffer",
  "reject-terms": "Decline proposal",
  "accept-duty": "I’ll review it later",
  "decline-duty": "I can’t help",
  delegate: "Ask someone else",
  "escalate-duty": "Ask an operator to step in",
};
const oversight = { challenge: "Raise an objection", veto: "Veto this report" };
const recovery = {
  accommodate: "Ask for a revision",
  dismiss: "Dismiss objection",
  uphold: "Uphold and stop",
  "record-evidence": "Verify prerequisite",
  "publish-report": "Preview publication",
  retry: "Retry",
  "sync-activity": "Sync Activity",
  pause: "Pause run",
  resume: "Resume run",
  stop: "Stop run",
};
const explanations = {
  challenge: "This suspends review and handoff. Your reason goes to board Activity. Only the operator and observer see the evidence.",
  veto: "This permanently stops the run. Your reason goes to board Activity. Only the operator and observer see the evidence.",
  accommodate: "Tell the writer what to change. This goes to board Activity and the writer. The new report needs a fresh review.",
  dismiss: "Explain in board Activity why work can continue. This won’t send the report.",
  uphold: "This permanently stops the run. Explain why in board Activity.",
  "record-evidence": "Only proceed if the prerequisite is met. Record what you checked. The report still requires review.",
  "propose-terms": "Write the complete review instructions you can agree to. The requester must agree before review can start.",
  "counter-terms": "You’re answering as the requester. Write the complete review instructions for the reviewer to consider.",
  "decline-duty": "Someone else can take this on. Your reason is optional and stays private.",
  delegate: "Create a private, one-use link for yourself or another reviewer. A new link replaces the previous invitation for this duty.",
  "escalate-duty": "This pauses work and shares your reason on the board for an operator to review.",
  stop: "Stopping blocks future work on this run. A handoff already in progress may still complete.",
};
const dutyStates = {
  conditional: "Waiting for verification", negotiating: "Review terms", pending: "New request", accepted: "Review saved for later", delegated: "Awaiting a reply",
  declined: "Declined", escalated: "Escalated", expired: "Delegation expired",
};
const recoveryStates = { uncertain: "Uncertain", challenged: "Objection raised", overdue: "Review overdue", condition: "Verification needed", disputed: "Disputed", stalled: "Stalled", ready: "Ready to publish" };
const refreshButton = get("refresh");
const actionDialog = get("action-dialog");
const actionForm = get("action-form");
const validToken = /^[A-Za-z0-9_-]{32,256}$/.test(token);
let busy = false;
let selected;

function card(run, labels, state, kind) {
  const item = node("li");
  const article = node("article", null, "card");
  const head = node("header");
  head.append(node("h3", run.name), node("span", state, "tag " + kind));
  article.append(head);
  const inspector = node("details");
  inspector.append(node("summary", "Inspect run"));
  for (const event of run.job?.events ?? []) inspector.append(node("p", event, "hint"));
  if (run.sha256) article.append(node("p", "Report SHA-256 · " + run.sha256, "hint"));
  if (run.objection) {
    const { reason, evidence, resolution, rationale, sourceEntryId } = run.objection;
    const panel = node(resolution ? "details" : "div");
    if (resolution) panel.append(node("summary", "Last objection · entry " + sourceEntryId));
    panel.append(node("p", reason, "note"), node("p", "Evidence · " + evidence, "hint"));
    if (resolution) panel.append(node("p", turns[resolution] + " · " + rationale, "hint"));
    article.append(panel);
  }
  if (run.status === "challenged") article.append(node("p", "Review and handoff are suspended until an operator resolves the objection.", "hint"));
  if (run.job?.trigger) article.append(node("p", originLabel(run.job.trigger), "hint"));
  if (run.task) inspector.append(node("p", run.task, "hint"));
  if (run.thread?.length) article.append(conversation(run));
  else if (run.reviewRequest) article.append(node("p", run.reviewRequest, "note"));
  if (run.job) {
    for (const file of run.job.files ?? []) article.append(previewButton(file));
    if (run.job.permission && !["completed", "stopped"].includes(run.status) &&
        (run.status === "changes-requested" || ["once", "request"].includes(run.job.permission.scope))) {
      article.append(permissionPanel(run.job));
    }
    const latest = run.job.reports.at(-1);
    if (run.job.dispute && run.status === "changes-requested" && !run.publishing) article.append(disagreement(run.job));
    if (latest?.check && !run.job.dialogue) article.append(node("p", "Table checker · " + latest.check, "note"));
    for (const [index, report] of run.job.reports.entries()) {
      const version = node("details");
      version.append(node("summary", "Read report · version " + (index + 1)), node("pre", report.text));
      article.append(version);
    }
  }
  const details = node("dl", null, "facts");
  const fact = (label, value) => {
    if (!value) return;
    const description = node("dd");
    description.append(value);
    details.append(node("dt", label), description);
  };
  if (kind !== "duty") fact("Run state", runStates[run.status]);
  for (const [title, id] of [["Source entry", run.sourceEntryId], ["Acceptance entry", run.acceptanceEntryId],
    ["Handoff entry", run.handoffEntryId], ["Result entry", run.resultEntryId]]) {
    if (id && (!run.privateDraft || title === "Handoff entry")) fact(title, boardActivity(run, id) ?? String(id));
  }
  if (run.activeDelegation?.expiresAt) fact("Link expires", new Date(run.activeDelegation.expiresAt).toLocaleString());
  if (details.childElementCount) inspector.append(details);
  const activity = boardActivity(run);
  if (activity && run.handoff !== "outcome-unknown") inspector.append(activity);

  if (run.recovery === "ready") {
    article.append(node("p", run.privateDraft ? "The reviewer confirmed this version. It’s still private. Check what everyone on the work board will see." :
      "The reviewer confirmed this version. This older report is already on the board. You can publish the handoff now.", "hint"));
  }
  if (run.handoff === "outcome-unknown") {
    const summary = node("p", "The handoff started. We don’t yet know whether the board received it. Check Activity for a handoff before retrying. A retry uses the same request so the board can recognise it.", "hint");
    const link = boardActivity(run);
    if (link) summary.append(" ", link);
    article.append(summary);
  }
  if (run.activityPending || run.actions?.some(action => action.action === "sync-activity")) {
    article.append(node("p", "An intervention is saved locally and still needs to be published to Activity.", "hint"));
  }
  if (run.status !== "challenged" && !run.thread?.length && kind !== "duty" && (run.holdReason || run.changesReason)) {
    article.append(node("p", run.holdReason || run.changesReason, "note"));
  }
  if (kind !== "duty" && run.terms?.status !== "unresolved" && (run.dutyDisposition === "declined" || run.disposition === "declined")) {
    article.append(node("p", "The reviewer couldn’t take this on. An approver can ask someone else.", "hint"));
  }
  if (kind !== "duty" && run.dutyDisposition === "expired") {
    article.append(node("p", "The delegated review link has expired.", "hint"));
  }
  if (run.deadline) {
    const when = new Date(run.terms.dueAt).toLocaleString();
    const label = run.deadline === "overdue" ? "Overdue" : run.deadline === "soon" ? "Due within 24 hours" : "Due";
    article.append(node("p", label + " · " + when, "note"));
  }
  if (run.terms?.condition && ["proposed", "agreed"].includes(run.terms.status)) {
    article.append(node("p", "Prerequisite · " + run.terms.condition, "note"));
    if (run.terms.evidence) article.append(node("p", "Verified · " + run.terms.evidence, "hint"));
  }
  const negotiating = run.terms?.status === "proposed";
  const reopen = run.terms?.status === "unresolved" || run.deadline === "overdue";
  if (reopen && run.status === "awaiting-confirmation") {
    article.append(node("p", "Review is blocked. Both sides must agree on new terms before anyone can confirm.", "hint"));
  } else if (kind === "duty" && negotiating) {
    const answering = run.actions.some(action => action.action === "accept-terms");
    const hint = answering ? "Answer on behalf of the requester. Agreeing sets the review instructions. It won’t approve the report." :
      run.terms.by === "approver" ? "Waiting for the requester to respond." :
      "The requester suggested different terms. You can agree, suggest another change or decline.";
    if (run.thread?.at(-1)?.message !== run.terms.text) article.append(node("p", run.terms.text, "note"));
    article.append(node("p", hint, "hint"));
  } else if (kind === "duty") {
    const story = {
      conditional: "An operator must verify the prerequisite before you can review.",
      pending: "An agent is waiting for your review. Opening the report won’t approve it.",
      accepted: "You took this on. The agent will wait until someone confirms the report.",
      delegated: "A private link is active until " + new Date(run.activeDelegation?.expiresAt).toLocaleString() + ". A new link cancels it.",
      expired: "The link expired without a reply. You can review the report or invite someone else.",
      declined: "The request is still open for another reviewer.",
    };
    article.append(node("p", story[run.dutyDisposition] ?? "The agent is waiting for a review.", "hint"));
  }
  if (run.status === "paused") article.append(node("p", "Work is on hold until an operator resumes or stops it.", "hint"));
  if (run.status === "changes-requested") article.append(node("p", "The agent needs to send a revised report.", "hint"));
  if (run.status === "stopped") article.append(node("p", "Work has stopped. Anything already sent may still arrive.", "hint"));
  if (run.publishing) article.append(node("p", "The coordinator is publishing.", "hint"));

  const controls = node("div", null, "controls");
  const more = node("details");
  more.append(node("summary", "More options"));
  const alternatives = node("div", null, "controls");
  for (const offer of run.actions) {
    const { action, inputs } = offer;
    const primary = ["challenge", "accommodate", "record-evidence", "agree-duty", "accept-terms", "publish-report", "retry", "resume", "sync-activity"].includes(action) && !controls.childElementCount;
    let label = action === "delegate" && run.activeDelegation ? "Replace review link" : labels[action];
    if (!negotiating || reopen) {
      if (action === "counter-terms") label = "Revise as requester";
      if (action === "propose-terms" && run.dutyDisposition !== "pending") label = "Renegotiate review";
    }
    const button = node("button", label, primary ? "primary" : ["stop", "veto", "uphold"].includes(action) ? "danger" : "");
    button.type = "button";
    button.onclick = () => choose({ run, offer, label });
    (primary || ((negotiating || reopen) && ["counter-terms", "propose-terms"].includes(action)) ? controls : alternatives).append(button);
    if (action === "delegate" && !run.activeDelegation && inputs.length === 1 && inputs[0].name === "instruction") {
      const review = node("button", "Review now", "primary");
      review.onclick = () => submit({ run, offer, label: review.textContent, personal: true }, { instruction: run.reviewRequest });
      controls.append(review);
    }
  }
  if (controls.childElementCount) article.append(controls);
  if (alternatives.childElementCount) {
    more.append(alternatives);
    article.append(more);
  }
  disclosureHistory(article, run.job);
  article.append(inspector);
  item.append(article);
  return item;
}

const compose = get("compose");
setupUploads(compose, start, refresh);
let requestId = crypto.randomUUID();
compose.oninput = () => { requestId = crypto.randomUUID(); };
compose.onsubmit = event => {
  event.preventDefault();
  void sendWork({ action: "start", id: requestId, agent: get("agent").value,
    localOnly: get("local-only").checked, independent: get("independent").checked, goal: get("goal").value.trim(), material: get("material").value });
};

const ruleForm = get("rule-form");
const { renderTriggers, resetTrigger } = setupTriggers(ruleForm, sendWork);

async function sendWork(body, path = "/work") {
  if (busy) return;
  start("Saving your request…");
  for (const input of [...compose.elements, ...ruleForm.elements]) input.disabled = true;
  let outcome;
  try {
    const response = await call(path, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    if (!response.ok) outcome = { text: (await response.json()).error, error: true };
    else {
      if (body.action === "start") {
        compose.reset();
        get("file-status").textContent = "";
        get("new-request").open = false;
        requestId = crypto.randomUUID();
      }
      if (path === "/triggers") resetTrigger();
      outcome = { text: path === "/work" ? "Request saved." : path === "/triggers" ? "Proposal saved. Approve it to enable future starts." : "Trigger updated." };
    }
  } catch {
    outcome = { text: "Couldn’t confirm the request. Check the inbox before sending again.", error: true };
  }
  for (const input of [...compose.elements, ...ruleForm.elements]) input.disabled = false;
  await refresh(outcome);
}

function choices(select, agents) {
  const current = select.value;
  const options = agents.map(agent => new Option(agent.name + " · " + agent.status, agent.id));
  select.replaceChildren(new Option("Any available match", ""), ...options);
  if (current && !agents.some(agent => agent.id === current)) select.add(new Option("Offline agent", current));
  select.value = current;
}

function scopeEditor(job) {
  const form = node("form", null, "scope-editor");
  function field(label, value, type = "textarea") {
    const input = node(type);
    input.value = value;
    const title = node("label", label);
    title.append(input);
    form.append(title);
    return input;
  }
  const purpose = field("Purpose for the agent", job.permission.offer?.purpose ?? "");
  purpose.required = true;
  purpose.maxLength = 500;
  const material = job.material && field("Pasted text to share · leave blank to omit", job.permission.offer?.material ?? "");
  if (material) form.append(node("pre", job.material));
  const selections = [];
  for (const file of job.files ?? []) {
    const include = field("Include @" + file.name, "", "input");
    include.type = "checkbox";
    include.parentElement.className = "check-total";
    const pick = node("div");
    pick.hidden = true;
    form.append(pick);
    include.onchange = async () => {
      pick.hidden = !include.checked;
      if (!include.checked || pick.childElementCount) return;
      include.disabled = true;
      try {
        const response = await call("/work", { method: "POST", body: JSON.stringify({ action: "preview", name: file.name }) });
        if (!response.ok) throw new Error();
        const { text, image } = await response.json();
        if (image) {
          const img = node("img");
          img.src = image;
          img.alt = file.name;
          pick.append(img);
          selections.push(() => include.checked && { name: file.name });
        } else if (/\.csv$/i.test(file.name) && !text.includes('"')) {
          pick.append(node("pre", text), node("p", "Number from 1. Skip the header when counting rows. Use 1,3-5 or leave blank for all.", "hint"));
          const rows = field("Data rows", "", "input");
          const columns = field("Columns", "", "input");
          pick.append(rows.parentElement, columns.parentElement);
          selections.push(() => include.checked && { name: file.name, rows: rows.value, columns: columns.value });
        } else {
          const excerpt = field("Text excerpt · keep one continuous passage", text);
          pick.append(excerpt.parentElement);
          selections.push(() => include.checked && { name: file.name, excerpt: excerpt.value });
        }
      } catch {
        include.checked = false;
        message("Could not load @" + file.name + ".", true);
      } finally {
        include.disabled = false;
      }
    };
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (form.querySelector("input:disabled")) return;
    void sendWork({ action: "select", id: job.id, revision: job.revision, purpose: purpose.value,
      material: material?.value ?? "", selections: selections.map(select => select()).filter(Boolean) });
  };
  form.append(node("button", "Preview selection"));
  return form;
}

function scopePreview(panel, offer) {
  panel.append(node("p", "Purpose · " + offer.purpose, "note"));
  for (const file of offer.files) {
    if (file.image) panel.append(previewButton(file));
    else {
      panel.append(node("strong", "@" + file.name), node("pre", extractText(file)));
    }
  }
  for (const [label, value] of [["Pasted text", offer.material], ["Earlier draft", offer.previousReport],
    ["Feedback", offer.feedback], ["Questions and answers", offer.answers && JSON.stringify(offer.answers)]]) {
    if (value) panel.append(node("strong", label), node("pre", value));
  }
}

function permissionPanel(job) {
  const { scope, label, request, offer, reply, limitation, digest } = job.permission;
  const panel = node("section", null, "permission");
  const row = node("div", null, "controls");
  function choice(action, text) {
    const button = node("button", text);
    button.type = "button";
    button.onclick = () => sendWork({ id: job.id, revision: job.revision, action, digest });
    row.append(button);
  }
  if (scope === "ask" && job.permission.discussing) {
    panel.append(node("p", "Waiting for " + label + " to respond to the scope. No source contents sent."));
    choice("deny", "Don’t share");
  } else if (scope === "ask" && (request || offer)) {
    panel.append(node("strong", label), node("p", request || "Only the previewed material will be sent."));
    if (!offer && !job.selectable) panel.append(node("p", "Start a new request to change the sources for this report."));
    if (offer) {
      scopePreview(panel, offer);
      if (reply) panel.append(node("p", reply, "note"));
      if (request && !limitation) {
        panel.append(node("p", "Asking sends only the purpose, filenames, sizes and row and column counts. No file contents or pasted text.", "hint"));
        choice("discuss", "Ask about this scope");
      } else {
        panel.append(node("p", "Consent covers this attempt only. The recipient can retain the material.", "hint"));
        choice("agree", "Agree and send once");
      }
    }
    choice("deny", "Don’t share");
  } else if (scope === "ask") {
    const purpose = job.reports.length || job.dispute ? "revise the report" : "draft the report";
    panel.append(node("strong", "May I share this with " + label + " to " + purpose + "?"));
    panel.append(node("p", "This includes your goal, source text, answers, earlier draft and feedback when available."));
    if (job.files?.length) panel.append(node("p", "Files and their contents · " + job.files.map(file => "@" + file.name).join(", ")));
    if (job.permission.key !== "openai") {
      panel.append(node("p", "This connected worker receives the draft and feedback. Its name is self-reported. Only share with workers you trust."));
      if (job.files?.length) panel.append(node("p", "Only this worker can fetch the listed files once per attempt, within 60 seconds. It can keep what it receives."));
    }
    panel.append(node("p", "Request access covers later answers and revisions with this recipient. You can revoke it.", "hint"));
    choice("once", "Allow once");
    choice("request", "Allow for this request");
    choice("deny", "Don’t share");
  } else if (scope === "denied") {
    panel.append(node("strong", "Sharing with " + label + " was declined. Work is on hold."));
    choice("reconsider", "Reconsider");
  } else {
    panel.append(node("p", "Sharing with " + label + (scope === "once" ? " for one attempt." : " for this request.")));
    panel.append(node("p", "Revoking prevents future sends. It cannot recall data already sent.", "hint"));
    choice("revoke", "Revoke permission");
  }
  if (scope === "ask" && job.selectable && !job.permission.discussing) {
    const editor = node("details");
    editor.append(node("summary", offer ? "Change selection" : "Choose what to share"), scopeEditor(job));
    panel.append(editor);
  }
  panel.append(row);
  return panel;
}

function disagreement(job) {
  const form = node("form", null, "disagreement");
  const draft = node("details");
  draft.append(node("summary", "Read disputed draft"), node("pre", job.dispute));
  form.append(node("strong", "Which figures should the reviewer see?"), draft);
  const input = node("textarea");
  if (job.calls < 4) {
    input.maxLength = 1000;
    input.required = true;
    input.placeholder = "What should the writer change?";
    input.setAttribute("aria-label", "Correction for the writer");
    form.append(input, node("button", "Ask for a correction", "primary"));
    form.onsubmit = event => {
      event.preventDefault();
      void sendWork({ id: job.id, revision: job.revision, action: "revise", note: input.value.trim() });
    };
  } else form.append(node("p", "The writer has used all four attempts.", "hint"));
  const keep = node("button", "Send both totals to review");
  keep.type = "button";
  keep.onclick = () => sendWork({ id: job.id, revision: job.revision, action: "keep" });
  form.append(keep, node("p", "Neither choice approves the report.", "hint"));
  return form;
}

function pendingCard(job, agents) {
  const item = node("li", null, "card");
  const { id, revision, calls, controls, hold, agentName } = job;
  const waiting = ["ask", "denied"].includes(job.permission?.scope) ? "Waiting for your decision." : agentName ? "Waiting for " + agentName + "." : "Waiting for a matching agent.";
  const summary = hold === "paused" ? "Work is paused. Resume when you’re ready." :
    job.refusal || job.error || job.question || (job.dispute ? "The totals disagree." : job.checking ? "The table checker is checking the figures." : job.writing ? agentName + " is writing." : waiting);
  item.append(node("h3", job.name), node("p", summary));
  if (job.trigger) item.append(node("p", originLabel(job.trigger), "hint"));
  for (const file of job.files ?? []) item.append(previewButton(file));
  if (job.permission && (!hold || ["once", "request"].includes(job.permission.scope))) item.append(permissionPanel(job));
  disclosureHistory(item, job);
  if (job.events?.length) {
    const history = node("details");
    history.append(node("summary", "Request history"), ...job.events.map(event => node("p", event, "hint")));
    item.append(history);
  }
  if (job.dialogue?.length) item.append(conversation({ job, thread: sharedThread(job) }));
  if (job.dispute && !hold) item.append(disagreement(job));
  if (job.refusal) item.append(node("p", agentName + " declined. You can invite someone else.", "hint"));
  if (job.question && !hold) {
    const form = node("form");
    const input = node("textarea");
    input.maxLength = 2000;
    input.required = true;
    input.setAttribute("aria-label", "Your answer");
    form.append(input, node("button", "Send answer", "primary"));
    form.onsubmit = event => {
      event.preventDefault();
      void sendWork({ id, revision, action: "answer", answer: input.value.trim() });
    };
    item.append(form);
  } else if (!hold && job.error && job.canRetry) {
    const retry = node("button", "Try again");
    retry.onclick = () => sendWork({ id, revision, calls, action: "retry" });
    item.append(retry);
  }
  if (controls.length) {
    const options = node("details");
    options.open = !!hold || !!job.refusal;
    options.append(node("summary", "Manage request"));
    if (controls.includes("assign")) {
      const row = node("div", null, "controls");
      const select = node("select");
      select.setAttribute("aria-label", "Reassign to");
      choices(select, agents.filter(agent => agent.id !== job.agent && (!job.localOnly || agent.local) && (!job.independent || agent.capability === "report")));
      const assign = node("button", "Reassign");
      assign.onclick = () => sendWork({ id, revision, action: "assign", agent: select.value });
      row.append(select, assign);
      options.append(row);
    }
    const row = node("div", null, "controls");
    for (const action of controls.filter(item => item !== "assign")) {
      const label = { pause: "Pause", resume: "Resume", cancel: "Cancel request" }[action];
      const button = node("button", label, action === "cancel" ? "danger" : "");
      button.onclick = () => {
        if (action !== "cancel" || confirm("Cancel this request? You won’t be able to resume it.")) {
          void sendWork({ id, revision, action });
        }
      };
      row.append(button);
    }
    options.append(row);
    item.append(options);
  }
  return item;
}

let watching;
function render(snapshot) {
  const signature = JSON.stringify(snapshot);
  const { runs, workspace } = snapshot;
  renderTriggers(workspace?.triggers ?? snapshot.oversight, !!snapshot.oversight);
  if (workspace) {
    if (get("new-request").hidden) {
      get("history").hidden = false;
      get("new-request").hidden = false;
      get("new-request").open = !workspace.finished && !workspace.jobs.length;
      document.querySelector(".wordmark span").textContent = workspace.live ? "Live · OpenAI" : "Offline";
      document.querySelector("h1").textContent = "Your workspace";
      document.title = "Linda · Your workspace";
    }
    library(workspace.files);
    get("directory").hidden = false;
    get("agents").replaceChildren(...workspace.agents.map(agent => {
      const item = node("li", null, "card");
      const header = node("header");
      header.append(node("strong", agent.name), node("span", agent.status, "tag"));
      item.append(header, node("p", agent.description, "hint"));
      return item;
    }));
    const updateChoices = () => {
      const writers = workspace.agents.filter(agent => (!get("local-only").checked || agent.local) &&
        (!get("independent").checked || agent.capability === "report"));
      const select = get("agent");
      if (workspace.agents.some(agent => agent.id === select.value && !writers.includes(agent))) {
        select.value = "";
      }
      choices(select, writers);
    };
    get("independent").onchange = get("local-only").onchange = updateChoices;
    updateChoices();
    get("mode").textContent = (workspace.live ? "The live report agent asks before sending to OpenAI. " :
      "The offline report agent collects notes and cannot read images. ") +
      "Connected workers require consent. Publication shares the goal and confirmed report with all board readers.";
    get("finished").hidden = !workspace.finished;
    get("finished").textContent = workspace.finished + (workspace.finished === 1 ? " finished request" : " finished requests") + " in Run history.";
    const pending = workspace.jobs.filter(job => job.error || !runs.some(run => run.name === job.name));
    get("pending").hidden = !pending.length;
    get("pending-items").replaceChildren(...pending.map(job => pendingCard(job, workspace.agents)));
    for (const run of runs) {
      run.job = workspace.jobs.find(job => job.name === run.name);
      if (!run.job || !run.thread) continue;
      run.thread = sharedThread(run.job, run.thread);
    }
  }
  // Approval and a coordinator restart can both precede a recovery offer.
  watching = { signature };
  const unavailable = [...new Set(runs.filter(run => run.unavailable).map(run => run.name))];
  // Check each source before merging requester and reviewer offers on one card.
  for (const run of runs) {
    const labels = run.role === "operator" ? recovery : run.role === "observer" ? oversight : duties;
    run.actions = Array.isArray(run.actions) ? run.actions.filter(offer =>
      validOffer(offer, labels) && /^\/inbox\/\d+\/run\/[\da-f-]+\/[a-z-]+$/.test(offer.href) &&
      offer.href.startsWith("/inbox/" + run.sourceIndex + "/")) : [];
  }
  const reviews = runs.filter(run => !run.unavailable && run.role === "approver" && run.reviewRequest);
  const human = reviews.filter(run => run.status === "awaiting-confirmation");
  for (const request of runs.filter(run => run.role === "requester" && !run.unavailable)) {
    const review = human.find(run => run.name === request.name && run.terms?.id === request.terms?.id);
    if (review) review.actions.push(...request.actions);
    else if (!reviews.some(run => run.name === request.name)) human.push(request);
  }
  const operators = runs.filter(run => !run.unavailable && run.role === "operator" && Object.hasOwn(recoveryStates, run.recovery));
  const sameRun = (a, b) => a.name === b.name && a.roundId === b.roundId && a.status === b.status;
  const following = reviews.filter(run => run.status !== "awaiting-confirmation" &&
    !operators.some(operator => sameRun(operator, run)));
  following.push(...runs.filter(run => run.role === "observer" && !run.unavailable));
  get("following").hidden = !following.length;
  get("following-items").replaceChildren(...following.map(run => card(run, oversight, runStates[run.status], "following")));
  const priority = Object.keys(recoveryStates);
  operators.sort((a, b) => priority.indexOf(a.recovery) - priority.indexOf(b.recovery));
  get("unavailable-list").replaceChildren(...unavailable.map(name => node("li", name)));
  get("unavailable").hidden = unavailable.length === 0;
  get("duty-items").replaceChildren(...human.map(run => card(run, duties, dutyStates[run.dutyDisposition] ?? "Review requested", "duty")));
  get("recovery-items").replaceChildren(...operators.map(run => {
    const review = reviews.find(item => sameRun(item, run));
    return card({ ...run, thread: review?.thread }, recovery, recoveryStates[run.recovery], run.recovery);
  }));
  for (const [queue, items] of [["duty", human], ["recovery", operators]]) {
    get(queue + "-empty").hidden = items.length > 0;
    get(queue + "-count").textContent = items.length;
  }
  get("queues").hidden = false;
  get("human-duties").hidden = !human.length && (!!workspace || operators.length > 0 || following.length > 0);
  get("operator-recovery").hidden = !operators.length;
  for (const entry of Array.from(get("delegation-links").children)) {
    const run = runs.find(run => run.name === entry.dataset.name && run.role === "approver");
    if (!run?.unavailable && run?.activeDelegation?.expiresAt !== entry.dataset.expires) entry.remove();
  }
  get("delegation").hidden = !get("delegation-links").childElementCount;
}

// A late background read must never replace a newer response or interrupt a decision.
async function checkReplies() {
  const previous = watching;
  const idle = () => previous && previous === watching && !busy && !document.hidden &&
    !historyDialog.open && !actionDialog.open && !get("queues").querySelector(".disagreement textarea:focus, details[open] > .scope-editor");
  if (!idle()) return;
  try {
    const response = await call("/inbox");
    if (!response.ok) throw new Error();
    const snapshot = await response.json();
    if (!idle() || previous.signature === JSON.stringify(snapshot)) return;
    if (get("queues").querySelector("details[open]:not(#pending details), :focus") || get("delegation").querySelector("input:focus")) {
      message("New activity is waiting. Choose Refresh to see it.");
      return;
    }
    render(snapshot);
    message(snapshot.runs.some(run => run.recovery === "uncertain")
      ? "A handoff needs your attention. Check Activity before retrying."
      : "Your inbox has new activity.");
  } catch {
    if (idle()) message("Couldn’t check for replies. Refresh to try again.", true);
  }
}

function start(text) {
  if (busy) return false;
  watching = undefined;
  busy = true;
  get("history").disabled = true;
  refreshButton.disabled = true;
  for (const button of document.querySelectorAll("#queues button, #rules button")) button.disabled = true;
  message(text);
  return true;
}

async function refresh(outcome) {
  const keepFocus = document.activeElement === refreshButton;
  if (!busy) start("Refreshing inbox…");
  let refreshError = "Could not load the inbox. Refresh to try again.";
  try {
    const response = await call("/inbox");
    if ([401, 403].includes(response.status)) {
      refreshError = "Open the original inbox link to connect.";
      get("directory").hidden = true;
      get("triggers").hidden = true;
      get("history").hidden = true;
      get("new-request").hidden = true;
      get("queues").hidden = true;
      get("unavailable").hidden = true;
      get("delegation").hidden = true;
      try { sessionStorage.removeItem(sessionKey); } catch {}
    }
    if (!response.ok) throw new Error(refreshError);
    const snapshot = await response.json();
    render(snapshot);
    try { sessionStorage.setItem(sessionKey, token); } catch {}
    message(outcome?.text ?? "Updated at " + new Date().toLocaleTimeString(), outcome?.error);
  } catch {
    // start() disabled the old offers. Keep their context until a fresh read succeeds.
    if (!get("queues").hidden) refreshError = "Showing the last update. Refresh to reconnect before acting.";
    message((outcome ? outcome.text + " " : "") + refreshError, true);
  } finally {
    busy = false;
    get("history").disabled = false;
    refreshButton.disabled = false;
    if (keepFocus) refreshButton.focus();
    else if (outcome && document.activeElement === document.body) get("status").focus();
  }
}

function choose(choice) {
  if (busy) return;
  const { run, offer, label } = choice;
  if (offer.action === "publish-report") {
    const report = run.job?.reports.find(item => item.entry === run.sourceEntryId);
    if (!report || offer.inputs.length !== 1 || offer.inputs[0].name !== "reportText") {
      message("Refresh to load the confirmed report before publishing.", true);
      return;
    }
    selected = { ...choice, reportText: report.text };
    get("action-title").textContent = "Publish to the work board?";
    get("action-context").textContent = "Goal · " + run.task;
    get("action-hint").hidden = false;
    get("action-hint").textContent = "All board readers will see the goal, report below and its checksum. You cannot take back copies they save.";
    get("action-fields").replaceChildren(node("pre", report.text), node("p", "SHA-256 " + run.report.sha256));
    get("submit-action").textContent = "Publish to board";
    get("submit-action").className = "primary";
    actionDialog.showModal();
    return;
  }
  if (!offer.inputs.length && offer.action !== "stop") {
    void submit(choice, {});
    return;
  }
  selected = choice;
  get("action-title").textContent = label;
  get("action-context").textContent = run.name;
  get("action-hint").textContent = explanations[offer.action] ?? "";
  get("action-hint").hidden = !explanations[offer.action];
  if (["propose-terms", "counter-terms"].includes(offer.action) && run.dutyDisposition !== "pending") {
    get("action-hint").textContent += " Sending new terms suspends review and invalidates any active link. Existing conditions and deadlines carry over if left blank.";
  }
  if (offer.action === "record-evidence") get("action-context").textContent = run.terms.condition;
  get("action-fields").replaceChildren(...offer.inputs.map(({ name, required }, index) => {
    const field = node("div");
    const label = { terms: "Proposed review instructions", instruction: "Instructions for the reviewer",
      condition: "Prerequisite for review", evidence: "Evidence checked", dueAt: "Review deadline in local time" }[name] ?? "Reason";
    const title = node("label", label + (required ? "" : " (optional)"));
    const input = node(name === "dueAt" ? "input" : "textarea");
    if (name === "dueAt") input.type = "datetime-local";
    if (name === "terms") input.value = run.terms?.text ?? run.reviewRequest;
    if (name === "condition") input.value = run.terms?.condition ?? "";
    input.name = name;
    if (name === "instruction") {
      input.value = run.reviewRequest;
      input.readOnly = run.terms?.status === "agreed";
    }
    input.id = "action-input-" + index;
    input.rows = 3;
    input.maxLength = 4000;
    input.required = required;
    input.autofocus = index === 0 && offer.action !== "stop";
    title.htmlFor = input.id;
    input.oninput = () => input.setCustomValidity("");
    field.append(title, input);
    return field;
  }));
  const button = get("submit-action");
  button.textContent = label;
  button.className = ["stop", "veto", "uphold"].includes(offer.action) ? "danger" : "primary";
  actionDialog.showModal();
}

function showDelegation(choice, data) {
  const link = URL.parse(data.pageHref);
  if (!link || !["http:", "https:"].includes(link.protocol) || link.username || link.password ||
      link.pathname !== "/duty-page" || link.search || !/^#[A-Za-z0-9_-]{43}$/.test(link.hash) ||
      !Number.isFinite(Date.parse(data.expiresAt))) throw new Error("Invalid review link");
  const container = get("delegation-links");
  const key = choice.offer.href;
  const previous = Array.from(container.children).find(entry => entry.dataset.offer === key);
  const entry = node("div", null, "delegation-entry");
  entry.dataset.offer = key;
  entry.dataset.name = choice.run.name;
  entry.dataset.expires = data.expiresAt;
  const expires = node("p", "Expires " + new Date(data.expiresAt).toLocaleString() + ".", "hint");
  const open = node("a", "Open review");
  open.href = link.href;
  open.target = "_blank";
  open.rel = "noreferrer";
  entry.append(node("h3", choice.run.name), expires, open);
  if (!choice.personal) appendSharing(entry, previous, link);
  if (previous) previous.replaceWith(entry);
  else container.append(entry);
  get("delegation").hidden = false;
  return link.href;
}

function appendSharing(entry, previous, link) {
  const container = get("delegation-links");
  const value = node("input");
  value.id = previous?.querySelector("input")?.id ?? (get("delegated-link") ? "delegated-link-" + crypto.randomUUID() : "delegated-link");
  value.readOnly = true;
  value.value = link.href;
  const label = node("label", "One-shot review link");
  label.htmlFor = value.id;
  const copy = node("button", "Copy link");
  const dismiss = node("button", "Dismiss");
  copy.type = dismiss.type = "button";
  const result = node("p", null, "hint");
  result.setAttribute("role", "status");
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value.value);
      result.textContent = "Link copied.";
    } catch {
      value.focus();
      value.select();
      result.textContent = "Use your keyboard to copy the selected link.";
    }
  };
  dismiss.onclick = () => {
    entry.remove();
    get("delegation").hidden = container.childElementCount === 0;
    (container.querySelector("button") ?? refreshButton).focus();
  };
  const controls = node("div", null, "controls");
  controls.append(copy, dismiss);
  entry.append(label, value, controls, result);
}

async function submit(choice, body) {
  if (busy) return;
  // Reserve the tab during the click, before waiting for the one-shot link.
  const tab = choice.personal ? window.open("about:blank", "_blank") : null;
  if (tab) {
    tab.opener = null;
    try { tab.sessionStorage.removeItem(sessionKey); } catch {}
    tab.document.body.textContent = "Opening review…";
  }
  start("Sending “" + choice.label + "”…");
  const { offer } = choice;
  let outcome;
  try {
    const response = await call(offer.href, {
      method: "POST",
      headers: { "Content-Type": "application/json",
        ...(offer.action === "delegate" && { "If-Delegation-Expires": choice.run.activeDelegation?.expiresAt ?? "none" }),
        ...(offer.idempotencyKey && { "Idempotency-Key": crypto.randomUUID() }) },
      body: JSON.stringify(body),
    });
    if (response.status >= 500) throw new Error("The action outcome is uncertain.");
    const data = await response.json();
    if (!response.ok) outcome = { text: data.error ?? "The coordinator rejected this action.", error: true };
    else if (offer.action === "delegate") {
      const href = showDelegation(choice, data);
      if (tab && !tab.closed) {
        tab.location.replace(href);
        outcome = { text: "Review opened in a new tab." };
      } else {
        outcome = { text: choice.personal ? "Choose Open review to continue." : "Review link created." };
      }
    } else if (response.status === 202) {
      outcome = { text: "Action saved. Publication is still pending." };
    } else {
      const replies = {
        challenge: "Work is suspended for an operator to review.",
        veto: "The report was vetoed. Work has stopped.",
        accommodate: "A new report and fresh review are required.",
        dismiss: "Objection dismissed. Work can continue.",
        uphold: "Objection upheld. Work has stopped.",
        "record-evidence": "Prerequisite verified. The report still needs review.",
        "propose-terms": "Proposal sent to the requester.",
        "counter-terms": "Counteroffer sent to the reviewer.",
        "accept-terms": "Instructions agreed. The report still needs review.",
        "agree-duty": "You agreed to the review instructions. The report still needs review.",
        "reject-terms": "Proposal declined. Check the current terms before continuing.",
        "accept-duty": "You can come back to this review later.",
        "decline-duty": "You declined this duty.",
        "escalate-duty": "Work is paused for an operator to review.",
        pause: "Work is paused.", resume: "Work can continue.", stop: "Work has stopped.",
        "publish-report": "Report published to the work board.",
        retry: "The retry finished.", "sync-activity": "Activity is up to date.",
      };
      outcome = { text: replies[offer.action] };
    }
  } catch {
    outcome = {
      text: offer.action === "delegate"
        ? "Could not confirm that the review link was created. Check the duty before issuing another link."
        : "Could not confirm the action outcome. Check the updated run before acting again.",
      error: true,
    };
  }
  if (outcome?.error) tab?.close();
  await refresh(outcome);
}

get("cancel-action").onclick = () => actionDialog.close();
actionForm.onsubmit = event => {
  event.preventDefault();
  const fields = Array.from(actionForm.querySelectorAll("textarea, input"));
  const empty = fields.find(field => field.required && !field.value.trim());
  if (empty) {
    empty.setCustomValidity("Enter a value before continuing.");
    empty.reportValidity();
    return;
  }
  const body = Object.fromEntries(fields.filter(field => field.value.trim()).map(field => [field.name, field.value.trim()]));
  if (body.dueAt) body.dueAt = new Date(body.dueAt).toISOString();
  if (selected.offer.action === "publish-report") body.reportText = selected.reportText;
  actionDialog.close();
  void submit(selected, body);
};
refreshButton.onclick = () => void refresh();

if (validToken) {
  void refresh();
  async function poll() {
    await checkReplies();
    setTimeout(poll, 3000);
  }
  setTimeout(poll, 3000);
} else message("Open the original inbox link to connect.", true);
