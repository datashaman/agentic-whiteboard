const get = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);

const duties = {
  "accept-duty": "Accept responsibility",
  "decline-duty": "Decline duty",
  delegate: "Delegate review",
  "escalate-duty": "Escalate to operator",
};
const recovery = {
  retry: "Retry",
  "sync-activity": "Sync Activity",
  pause: "Pause run",
  resume: "Resume run",
  stop: "Stop run",
};
const explanations = {
  "decline-duty": "Your reason is optional and stays private.",
  delegate: "Create a private, one-use link for yourself or another reviewer. A new link replaces the previous invitation for this duty.",
  "escalate-duty": "This pauses the run and shares your reason with the operator.",
  retry: "Retry asks the coordinator to reconcile or finish the pending work.",
  "sync-activity": "Sync Activity publishes the recorded interventions to the board.",
  stop: "Stopping blocks future work on this run. A handoff already in progress may still complete.",
};
const dutyStates = {
  pending: "Awaiting response", accepted: "Responsibility accepted", delegated: "Delegated",
  declined: "Declined", escalated: "Escalated", expired: "Delegation expired",
};
const runStates = {
  "awaiting-confirmation": "Awaiting review", "awaiting-approval": "Awaiting approval",
  "needs-retry": "Needs retry", "changes-requested": "Changes requested",
  paused: "Paused", stopped: "Stopped", completed: "Completed", accepted: "Report accepted", approved: "Approved",
};
const recoveryStates = { uncertain: "Uncertain", disputed: "Disputed", stalled: "Stalled" };
const refreshButton = get("refresh");
const actionDialog = get("action-dialog");
const actionForm = get("action-form");
const validToken = /^[A-Za-z0-9_-]{32,256}$/.test(token);
let busy = false;
let selected;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function message(text, error = false) {
  const status = get("status");
  status.textContent = text;
  status.classList.toggle("error", error);
}

function call(path, options = {}) {
  return fetch(path, {
    ...options, cache: "no-store", redirect: "error",
    headers: { Authorization: "Bearer " + token, ...options.headers },
  });
}

function boardActivity(run, entryId) {
  const url = URL.parse(run.boardUrl);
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

function card(run, labels, state, kind) {
  const item = node("li");
  const article = node("article", null, "card");
  const head = node("header");
  head.append(node("h3", run.name), node("span", state, "tag " + kind));
  article.append(head);
  if (run.task) article.append(node("p", run.task, "hint"));
  if (run.reviewRequest) article.append(node("p", run.reviewRequest, "note"));
  const details = node("dl", null, "facts");
  const fact = (label, value) => {
    if (value) details.append(node("dt", label), node("dd"));
    if (value) details.lastChild.append(value);
  };
  if (kind !== "duty") fact("Run state", runStates[run.status]);
  for (const [title, id] of [["Source entry", run.sourceEntryId], ["Acceptance entry", run.acceptanceEntryId],
    ["Handoff entry", run.handoffEntryId], ["Result entry", run.resultEntryId]]) {
    if (id) fact(title, boardActivity(run, id) ?? String(id));
  }
  if (run.activeDelegation?.expiresAt) fact("Link expires", new Date(run.activeDelegation.expiresAt).toLocaleString());
  if (details.childElementCount) article.append(details);

  if (run.handoff === "outcome-unknown") {
    const summary = node("p", "The handoff started and its outcome is unknown. Check Activity for a handoff record before taking further action.", "hint");
    const link = boardActivity(run);
    if (link) summary.append(" ", link);
    article.append(summary);
  }
  if (run.activityPending || run.actions?.some(action => action.action === "sync-activity")) {
    article.append(node("p", "An intervention is saved locally and still needs to be published to Activity.", "hint"));
  }
  if (kind !== "duty" && (run.holdReason || run.changesReason)) {
    article.append(node("p", run.holdReason || run.changesReason, "note"));
  }
  if (kind !== "duty" && (run.dutyDisposition === "declined" || run.disposition === "declined")) {
    article.append(node("p", "The reviewer declined the duty.", "hint"));
  }
  if (kind !== "duty" && run.dutyDisposition === "expired") {
    article.append(node("p", "The delegated review link has expired.", "hint"));
  }
  if (kind === "duty" && run.dutyDisposition === "accepted") {
    article.append(node("p", "Use Delegate review to create a private link so you or another reviewer can inspect and confirm the report.", "hint"));
  }
  if (run.publishing) article.append(node("p", "The coordinator is publishing.", "hint"));

  const controls = node("div", null, "controls");
  for (const offer of run.actions ?? []) {
    const { action, href, method, inputs } = offer;
    if (!Object.hasOwn(labels, action) || method !== "POST" || !Array.isArray(inputs) ||
        !/^\/inbox\/\d+\/run\/[\da-f-]+\/[a-z-]+$/.test(href) || !href.endsWith("/" + action)) continue;
    const button = node("button", labels[action],
      action === "accept-duty" || action === "retry" ? "primary" : action === "stop" ? "danger" : "");
    button.type = "button";
    button.onclick = () => choose({ run, offer, label: labels[action] });
    controls.append(button);
  }
  if (controls.childElementCount) article.append(controls);
  else if (!run.publishing) article.append(node("p", "The coordinator offers no actions for this state.", "hint"));
  item.append(article);
  return item;
}

function render(runs) {
  const unavailable = [...new Set(runs.filter(run => run.unavailable).map(run => run.name))];
  const human = runs.filter(run => !run.unavailable && run.role === "approver" && run.reviewRequest);
  const operators = runs.filter(run => !run.unavailable && run.role === "operator" && Object.hasOwn(recoveryStates, run.recovery));
  const priority = Object.keys(recoveryStates);
  operators.sort((a, b) => priority.indexOf(a.recovery) - priority.indexOf(b.recovery));
  get("unavailable-list").replaceChildren(...unavailable.map(name => node("li", name)));
  get("unavailable").hidden = unavailable.length === 0;
  get("duty-items").replaceChildren(...human.map(run => card(run, duties, dutyStates[run.dutyDisposition] ?? "Review requested", "duty")));
  get("recovery-items").replaceChildren(...operators.map(run => card(run, recovery, recoveryStates[run.recovery], run.recovery)));
  for (const [queue, items] of [["duty", human], ["recovery", operators]]) {
    get(queue + "-empty").hidden = items.length > 0;
    get(queue + "-count").textContent = items.length;
  }
  get("queues").hidden = false;
}

function start(text) {
  busy = true;
  refreshButton.disabled = true;
  for (const button of get("queues").querySelectorAll("button")) button.disabled = true;
  message(text);
}

async function refresh(outcome) {
  const keepFocus = document.activeElement === refreshButton;
  if (!busy) start("Refreshing inbox…");
  try {
    const response = await call("/inbox");
    if ([401, 403].includes(response.status)) throw new Error("Open the original inbox link to connect.");
    if (!response.ok) throw new Error("Could not load the inbox. Refresh to try again.");
    const { runs } = await response.json();
    render(runs);
    message(outcome?.text ?? "Inbox up to date.", outcome?.error);
  } catch (error) {
    get("queues").hidden = true;
    get("unavailable").hidden = true;
    message((outcome ? outcome.text + " " : "") + (error instanceof TypeError
      ? "Could not load the inbox. Refresh to try again." : error.message), true);
  } finally {
    busy = false;
    refreshButton.disabled = false;
    if (keepFocus) refreshButton.focus();
  }
}

function choose(choice) {
  if (busy) return;
  const { run, offer, label } = choice;
  if (!offer.inputs.length && !explanations[offer.action]) {
    void submit(choice, {});
    return;
  }
  selected = choice;
  get("action-title").textContent = label;
  get("action-context").textContent = run.name;
  get("action-hint").textContent = explanations[offer.action] ?? "";
  get("action-hint").hidden = !explanations[offer.action];
  get("action-fields").replaceChildren(...offer.inputs.map(({ name, required }, index) => {
    const field = node("div");
    const title = node("label", (name === "instruction" ? "Instructions for the reviewer" : "Reason") + (required ? "" : " (optional)"));
    const input = node("textarea");
    input.name = name;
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
  button.className = offer.action === "stop" ? "danger" : "primary";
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
  const expires = node("p", "Expires " + new Date(data.expiresAt).toLocaleString() + ".", "hint");
  const value = node("input");
  value.id = previous?.querySelector("input").id ?? (get("delegated-link") ? "delegated-link-" + crypto.randomUUID() : "delegated-link");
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
  entry.append(node("h3", choice.run.name), expires, label, value, controls, result);
  if (previous) previous.replaceWith(entry);
  else container.append(entry);
  get("delegation").hidden = false;
}

async function submit(choice, body) {
  if (busy) return;
  start("Sending “" + choice.label + "”…");
  const { offer } = choice;
  let outcome;
  try {
    const response = await call(offer.href, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(offer.idempotencyKey && { "Idempotency-Key": crypto.randomUUID() }) },
      body: JSON.stringify(body),
    });
    if (response.status >= 500) throw new Error("The action outcome is uncertain.");
    const data = await response.json();
    if (!response.ok) outcome = { text: data.error ?? "The coordinator rejected this action.", error: true };
    else if (offer.action === "delegate") {
      showDelegation(choice, data);
      outcome = { text: "Review link created." };
    } else if (response.status === 202) {
      outcome = { text: "Action saved. Publication is still pending." };
    } else {
      outcome = { text: "Action completed." };
    }
  } catch {
    outcome = {
      text: offer.action === "delegate"
        ? "Could not confirm that the review link was created. Check the duty before issuing another link."
        : "Could not confirm the action outcome. Check the updated run before acting again.",
      error: true,
    };
  }
  await refresh(outcome);
}

get("cancel-action").onclick = () => actionDialog.close();
actionForm.onsubmit = event => {
  event.preventDefault();
  const fields = Array.from(actionForm.querySelectorAll("textarea"));
  const empty = fields.find(field => field.required && !field.value.trim());
  if (empty) {
    empty.setCustomValidity("Enter a value before continuing.");
    empty.reportValidity();
    return;
  }
  const body = Object.fromEntries(fields.filter(field => field.value.trim()).map(field => [field.name, field.value.trim()]));
  actionDialog.close();
  void submit(selected, body);
};
refreshButton.onclick = () => void refresh();

if (validToken) void refresh();
else message("Open the original inbox link to connect.", true);
