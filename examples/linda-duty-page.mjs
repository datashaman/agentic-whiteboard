const element = id => document.getElementById(id);
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const status = element("status");
const details = element("details");
const form = element("confirmation");
const confirm = element("confirm");
const note = element("note");
let action, download, submitted, key;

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
  [action] = duty.actions;
  if (!["approve", "confirm"].includes(action?.action) || action.method !== "POST") {
    throw new Error("This review has no available confirmation.");
  }

  element("instruction").textContent = duty.instruction;
  element("expires").textContent = "Link expires " + new Date(duty.expiresAt).toLocaleString() + ".";
  element("note-field").hidden = !action.inputs.some(input => input.name === "note");
  if (action.action === "approve") confirm.textContent = "Approve revision";
  if (duty.artifact?.filename) {
    download = duty.artifact;
    element("download").hidden = false;
  } else if (duty.artifact) {
    const url = new URL(duty.artifact.href);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) {
      const link = element("open-report");
      link.href = url.href;
      link.hidden = false;
    }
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
  if (confirm.disabled) return;
  key ??= crypto.randomUUID();
  submitted ??= note.value.trim() ? { note: note.value.trim() } : {};
  confirm.disabled = true;
  note.disabled = true;
  status.textContent = "Recording your confirmation…";
  try {
    const response = await call(action.href, {
      method: action.method,
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(submitted),
    });
    if (response.status === 401 || response.status === 409) {
      details.hidden = true;
      status.textContent = "This review link can no longer be used.";
      return;
    }
    if (!response.ok) throw new Error("Your confirmation could not be recorded.");
    const { receipt } = await response.json();
    details.hidden = true;
    element("title").textContent = "Confirmation recorded";
    status.textContent = response.status === 202
      ? "The confirmation is saved. The coordinator will still need to publish it."
      : "Your confirmation is available to the workflow.";
    element("receipt").textContent = "Receipt " + receipt.roundId;
    element("receipt").hidden = false;
  } catch {
    status.textContent = "We couldn't confirm the outcome. Try the same confirmation again.";
    confirm.textContent = "Try confirmation again";
    confirm.disabled = false;
  }
};

openDuty().catch(error => { status.textContent = error.message; });
