import { createHash, randomUUID } from "node:crypto";
import { verifiedReport } from "./linda-report.mjs";

const filename = /^[a-z0-9][a-z0-9._-]{0,79}\.(csv|txt|md|png|jpe?g)$/i;
export const imageLimit = 5 * 1024 * 1024;
const decode = bytes => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

export function references(goal, files) {
  const names = new Set(Array.from(goal.matchAll(/(?<![\w@])@([\w.-]+\.[a-z0-9]+)(?![\w-])/gi), match => match[1]));
  return [...names].map(name => {
    const file = files.find(item => item.name === name);
    if (!file) throw new Error("Upload @" + name + " before starting this request.");
    return file;
  });
}

export function attachments(settings, db, boardURL) {
  // Older uploads already have board URLs. New source bytes stay in the private workspace.
  db.exec("CREATE TABLE IF NOT EXISTS uploads (name TEXT PRIMARY KEY, metadata TEXT NOT NULL, content BLOB NOT NULL)");
  const files = [...(settings.files ?? []), ...db.prepare("SELECT metadata FROM uploads ORDER BY rowid").all().map(row => JSON.parse(row.metadata))];
  const get = db.prepare("SELECT content FROM uploads WHERE name = ?");
  const update = db.prepare("UPDATE uploads SET metadata = ? WHERE name = ?");
  function bytesFor(file) {
    const data = get.get(file.name)?.content;
    if (!data || createHash("sha256").update(data).digest("hex") !== file.sha256) {
      throw new Error("Workspace source differs from the uploaded file.");
    }
    return Buffer.from(data);
  }
  function read(file) {
    return file.local ? decodeSource(file, bytesFor(file)) : readSource(file, boardURL, settings.human);
  }
  async function share(selected, signal) {
    const shared = [];
    for (const ref of selected) {
      signal.throwIfAborted();
      const file = files.find(item => item.name === ref.name && item.sha256 === ref.sha256);
      if (!file) throw new Error("Unknown workspace source.");
      if (file.local && !file.uri) {
        const bytes = bytesFor(file);
        // Persist the destination before PUT. A lost reply must never create a second copy.
        const retry = !!file.uploading;
        if (!retry) {
          file.uploading = randomUUID() + "-" + file.name;
          update.run(JSON.stringify(file), file.name);
        }
        const root = new URL("/files/work", boardURL);
        const uri = root.href + "/" + encodeURIComponent(file.uploading);
        const options = { redirect: "error", headers: { Authorization: "Bearer " + settings.human },
          signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) };
        let exists = false;
        if (retry) {
          const list = await fetch(root, options);
          if (!list.ok) throw new Error("Could not check the previous board copy.");
          exists = (await list.json()).includes(file.uploading);
        }
        if (!exists) {
          const response = await fetch(uri, { ...options, method: "PUT", body: bytes });
          await response.body?.cancel();
          if (![201, 409].includes(response.status)) throw new Error("Could not share the source file.");
        }
        await verifiedReport({ uri, sha256: file.sha256 }, boardURL, settings.human, {});
        file.uri = uri;
        delete file.uploading;
        update.run(JSON.stringify(file), file.name);
      }
      const { name, uri, sha256, size, image } = file;
      shared.push({ name, uri, sha256, size, image });
    }
    return shared;
  }
  async function upload(name, bytes, json) {
    if (!filename.test(name)) return json(400, { error: "Choose a CSV, TXT, MD, PNG or JPEG file. Use letters, numbers, dots, dashes or underscores in the name." });
    const image = /\.png$/i.test(name) ? "image/png" : /\.jpe?g$/i.test(name) ? "image/jpeg" : undefined;
    if (image) {
      const signature = Buffer.from(image === "image/png" ? "89504e470d0a1a0a" : "ffd8ff", "hex");
      if (bytes.length > imageLimit || !bytes.subarray(0, signature.length).equals(signature)) {
        return json(400, { error: "Choose a PNG or JPEG up to 5 MiB." });
      }
    } else {
      if (!bytes.length || bytes.length > 12000 || bytes.includes(0)) return json(400, { error: "Choose a nonempty text file up to 12,000 bytes." });
      try { decode(bytes); } catch { return json(400, { error: "Save the file as UTF-8 text." }); }
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existing = () => files.find(file => file.name === name);
    const duplicate = () => existing().sha256 === sha256 ? json(200, existing()) :
      json(409, { error: "@" + name + " already has different content. Rename the new file." });
    if (existing()) return duplicate();
    const file = { name, sha256, size: bytes.length, image, local: true };
    db.prepare("INSERT INTO uploads VALUES (?, ?, ?)").run(name, JSON.stringify(file), bytes);
    files.push(file);
    return json(201, file);
  }
  return { files, upload, read, share };
}

// Each worker downloads its own verified copy. Never forward board credentials to a supplied host.
export async function readSource(file, boardURL, token) {
  return decodeSource(file, await verifiedReport(file, boardURL, token, {}));
}

function decodeSource(file, bytes) {
  if (file.image && ["image/png", "image/jpeg"].includes(file.image) && bytes.length <= imageLimit) {
    return { image: "data:" + file.image + ";base64," + bytes.toString("base64") };
  }
  if (bytes.length > 12000) throw new Error("Source file exceeds 12,000 bytes.");
  return { text: decode(bytes) };
}

export function withSources(boardURL, token, respond, read = file => readSource(file, boardURL, token)) {
  return async (context, signal) => {
    if (!context.files?.length) return respond(context, signal);
    const files = [], images = [];
    for (const file of context.files) {
      signal.throwIfAborted();
      const { text, image } = await read(file);
      if (image) images.push({ name: file.name, image });
      files.push(image ? { name: file.name, image: file.image } : { name: file.name, text });
    }
    const input = { ...context, files };
    if (Buffer.byteLength(JSON.stringify(input)) > 32768) throw new Error("Source context exceeds 32 KiB.");
    return respond(input, signal, images);
  };
}

export function sourcesNote(files) {
  if (!files?.length) return "";
  return "\n\nSource files (SHA-256)\n" + files.map(file => "@" + file.name + "  " + file.sha256).join("\n");
}
