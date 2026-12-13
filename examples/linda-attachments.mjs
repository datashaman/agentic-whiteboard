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

export function attachments(settings, save, boardURL) {
  const files = settings.files ??= [];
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
    const uri = new URL("/files/work/" + randomUUID() + "-" + name, boardURL).href;
    const response = await fetch(uri, { method: "PUT", body: bytes, redirect: "error",
      headers: { Authorization: "Bearer " + settings.human }, signal: AbortSignal.timeout(15000) });
    await response.body?.cancel();
    if (response.status !== 201) throw new Error("Upload failed.");
    if (existing()) return duplicate();
    const file = { name, uri, sha256, size: bytes.length, image };
    files.push(file);
    save(settings);
    return json(201, file);
  }
  return { files, upload };
}

// Each worker downloads its own verified copy. Never forward board credentials to a supplied host.
export async function readSource(file, boardURL, token) {
  const bytes = await verifiedReport(file, boardURL, token, {});
  if (file.image && ["image/png", "image/jpeg"].includes(file.image) && bytes.length <= imageLimit) {
    return { image: "data:" + file.image + ";base64," + bytes.toString("base64") };
  }
  if (bytes.length > 12000) throw new Error("Source file exceeds 12,000 bytes.");
  return { text: decode(bytes) };
}

export function withSources(boardURL, token, respond) {
  return async (context, signal) => {
    if (!context.files?.length) return respond(context, signal);
    const files = [], images = [];
    for (const file of context.files) {
      signal.throwIfAborted();
      const { text, image } = await readSource(file, boardURL, token);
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
