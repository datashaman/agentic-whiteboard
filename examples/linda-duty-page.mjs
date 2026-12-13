const element = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const status = element("status");
const details = element("details");
const form = element("confirmation");
const note = element("note");
const buttons = element("actions");
const labels = {
  confirm: ["Confirm review", "Confirmation recorded", "The agent can continue when the report is cleared."],
  approve: ["Approve revision", "Confirmation recorded", "Your approval is available to the workflow."],
  decline: ["Decline invitation", "Invitation declined", "The task can now be reassigned."],
  "request-changes": ["Request changes", "Changes requested", "The agent can read your reason and submit a replacement."],
  "raise-concern": ["Raise a concern", "Run paused", "An operator must review the concern before releasing the hold."],
};
let actions, download, submission;

function call(path, options = {}) {
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin) throw new Error("The review request points to a different site.");
  return fetch(url, { ...options, redirect: "error", headers: { Authorization: "Bearer " + token, ...options.headers } });
}

async function openDuty() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Open the original review link to continue.");
  const response = await call("/duty");
  if (!response.ok) throw new Error("This review link is expired, already used, or unavailable.");
  const duty = await response.json();
  actions = duty.actions.filter(action => Object.hasOwn(labels, action.action) && action.method === "POST");
  if (!actions.length) throw new Error("This review has no available actions.");

  element("instruction").textContent = duty.instruction;
  element("expires").textContent = "Link expires " + new Date(duty.expiresAt).toLocaleString() + ".";
  element("note-field").hidden = !actions.some(action => action.inputs.length > 0);
  element("note-hint").textContent = actions.some(action => action.inputs.some(input => input.required))
    ? "Add a reason to request changes or raise a concern. If you decline, the reason is optional and stays private." : "Optional.";
  for (const action of actions) {
    const button = document.createElement("button");
    button.type = "submit";
    button.value = action.action;
    button.textContent = labels[action.action][0];
    if (["confirm", "approve"].includes(action.action)) button.className = "primary";
    buttons.append(button);
  }
  if (duty.artifact?.filename) {
    download = duty.artifact;
    element("download").hidden = false;
    element("fingerprint").textContent = "SHA-256 " + download.sha256;
    element("fingerprint").hidden = false;
  }
  details.hidden = false;
  status.textContent = "";
}

element("download").onclick = async () => {
  try {
    const file = await call(download.href);
    if (!file.ok) throw new Error("The report could not be downloaded.");
    const url = URL.createObjectURL(await file.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = download.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    status.textContent = error.message;
  }
};

form.onsubmit = async event => {
  event.preventDefault();
  const button = event.submitter;
  if (!button || button.disabled) return;
  const action = actions.find(item => item.action === button.value);
  const [field] = action.inputs;
  const text = note.value.trim();
  if (field?.required && !text) {
    status.textContent = "Add a reason before you send this response.";
    note.focus();
    return;
  }
  submission ??= { key: crypto.randomUUID(), body: field && text ? { [field.name]: text } : {} };
  for (const control of buttons.children) control.disabled = true;
  note.disabled = true;
  status.textContent = "Recording your response…";
  try {
    const response = await call(action.href, {
      method: action.method,
      headers: { "Content-Type": "application/json", "Idempotency-Key": submission.key },
      body: JSON.stringify(submission.body),
    });
    if (response.status === 422) {
      submission = undefined;
      for (const control of buttons.children) control.disabled = control.value === "confirm";
      note.disabled = false;
      status.textContent = (await response.json()).error;
      return;
    }
    if (response.status === 401 || response.status === 409) {
      details.hidden = true;
      status.textContent = "This review link can no longer be used.";
      return;
    }
    if (!response.ok) throw new Error("Your response could not be recorded.");
    const { receipt } = await response.json();
    details.hidden = true;
    element("title").textContent = labels[action.action][1];
    status.textContent = response.status === 202
      ? "Your response is saved. The coordinator will still need to publish it."
      : labels[action.action][2];
    element("receipt").textContent = "Receipt " + receipt.roundId + (receipt.sha256 ? " · SHA-256 " + receipt.sha256 : "");
    element("receipt").hidden = false;
  } catch {
    status.textContent = "We couldn't confirm the outcome. Try sending the same response again.";
    button.textContent = "Try response again";
    button.disabled = false;
  }
};

openDuty().catch(error => { status.textContent = error.message; });
