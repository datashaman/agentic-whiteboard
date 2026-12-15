import { get, node, call } from "./linda-inbox-ui.mjs";

function fileLocation(file) {
  if (file.content) return "Selected extract";
  return file.uri ? "Shared on board" : file.uploading ? "Board copy unconfirmed" : "Workspace only";
}

const extractText = file => new TextDecoder().decode(Uint8Array.from(atob(file.content), c => c.charCodeAt(0)));

function previewButton(file) {
  const button = node("button", "Preview @" + file.name);
  button.type = "button";
  button.onclick = () => preview(file);
  return button;
}

async function preview(file) {
  get("file-title").textContent = "@" + file.name;
  get("file-digest").textContent = fileLocation(file) + " · " + file.size + " bytes · SHA-256 " + file.sha256;
  const content = get("file-content");
  const picture = get("file-image");
  picture.hidden = true;
  picture.removeAttribute("src");
  content.textContent = "Checking file…";
  const dialog = get("file-dialog");
  dialog.showModal();
  const controller = new AbortController();
  dialog.onclose = () => controller.abort();
  try {
    if (file.content) {
      content.textContent = extractText(file);
      return;
    }
    const response = await call("/work", { method: "POST", signal: controller.signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "preview", name: file.name }) });
    if (!response.ok) throw new Error();
    const { text, image } = await response.json();
    if (controller.signal.aborted) return;
    content.textContent = text ?? "";
    if (image) {
      picture.src = image;
      picture.hidden = false;
    }
  } catch {
    if (!controller.signal.aborted) content.textContent = "Couldn’t verify this file. Check the original upload.";
  }
}
get("close-file").onclick = () => get("file-dialog").close();

function addReference(name) {
  const goal = get("goal");
  const value = (goal.value.trimEnd() + " @" + name).trimStart();
  if (value.length > goal.maxLength) throw new Error("Shorten your goal to add @" + name + ".");
  goal.value = value;
  goal.dispatchEvent(new Event("input", { bubbles: true }));
  get("file-status").textContent = "Remove an @filename from the goal to leave it out of this request.";
}

function library(files) {
  const select = get("saved-file");
  const current = select.value;
  get("library").hidden = !files.length;
  select.replaceChildren(...files.map(file => new Option("@" + file.name + " · " + fileLocation(file) + " · " + file.size + " bytes", file.name)));
  if (files.some(file => file.name === current)) select.value = current;
  get("preview-file").onclick = () => preview(files[select.selectedIndex]);
  get("insert-file").onclick = () => {
    try { addReference(select.value); }
    catch (error) { get("file-status").textContent = error.message; }
  };
}

function setupUploads(compose, start, refresh) {
  async function uploadFiles(files) {
    if (!files.length || !start("Uploading files…")) return;
    for (const input of compose.elements) input.disabled = true;
    let last;
    try {
      for (const file of files) {
        if (file.size > 5 * 1024 * 1024) throw new Error("Choose a file up to 5 MiB.");
        const name = file.name.replace(/\s+/g, "_");
        const response = await call("/attachments/" + encodeURIComponent(name), { method: "PUT", body: file });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error);
        last = result.name;
        addReference(result.name);
      }
    } catch (error) {
      get("file-status").textContent = error.message;
    } finally {
      get("upload").value = "";
      await refresh();
      if (last) get("saved-file").value = last;
      for (const input of compose.elements) input.disabled = false;
    }
  }

  get("upload").onchange = event => uploadFiles([...event.target.files]);
  compose.onpaste = event => {
    const clipboard = event.clipboardData;
    const files = [...clipboard.files];
    const text = clipboard.getData("text/plain");
    const pasted = extension => "paste-" + crypto.randomUUID().slice(0, 8) + "." + extension;
    if (files.length) {
      event.preventDefault();
      void uploadFiles(files.map(file => {
        if (!file.name || /^(image|screenshot)\.(png|jpe?g)$/i.test(file.name)) {
          return new File([file], pasted(file.type === "image/jpeg" ? "jpg" : "png"), { type: file.type });
        }
        return file;
      }));
    } else if (text && (event.target === get("paste-file") || event.target === get("goal") && text.length > 500)) {
      event.preventDefault();
      void uploadFiles([new File([text], pasted("txt"), { type: "text/plain" })]);
    }
  };
  compose.ondragover = event => {
    if (event.dataTransfer.types.includes("Files")) event.preventDefault();
  };
  compose.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    void uploadFiles([...event.dataTransfer.files]);
  };
}

export { setupUploads, previewButton, library, extractText };
