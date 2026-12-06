import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

const maxBytes = 64 * 1024 * 1024;
const sha256 = value => createHash("sha256").update(value).digest("hex");

async function readDrop(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    if (!before.isFile()) throw new Error("Expected a regular file.");
    if (before.size > maxBytes) throw new Error("File exceeds 64 MiB.");
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat();
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error("File changed while being read. Retry after it is complete.");
    }
    return bytes.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function ingestDrops(directory, board, token) {
  if (typeof constants.O_NOFOLLOW !== "number") throw new Error("File drop requires a filesystem that supports O_NOFOLLOW.");
  const boardURL = new URL(board.url);
  const slug = /^\/api\/boards\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(boardURL.pathname)?.[1];
  if (!slug) throw new Error("Use a board API URL ending in /api/boards/SLUG.");
  const headers = { Authorization: "Bearer " + token.trim() };
  const options = () => ({ headers, redirect: "error", signal: AbortSignal.timeout(60_000) });
  const failures = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (!item.isFile() || item.name.startsWith(".")) continue;
    try {
      const bytes = await readDrop(join(directory, item.name));
      const digest = sha256(bytes);
      const uri = new URL(`/files/${slug}/drop-${digest}`, boardURL).href;
      const uploaded = await fetch(uri, { ...options(), method: "PUT", body: bytes });
      if (uploaded.status === 409) {
        const error = await uploaded.json();
        if (error.code !== "file_exists") throw new Error(error.message ?? "Upload returned HTTP 409.");
        const saved = await fetch(uri, options());
        if (!saved.ok || Number(saved.headers.get("content-length")) !== bytes.length) {
          await saved.body?.cancel();
          throw new Error("Could not verify the stored file.");
        }
        if (sha256(Buffer.from(await saved.arrayBuffer())) !== digest) throw new Error("Stored file does not match the drop.");
      } else {
        await uploaded.body?.cancel();
        if (!uploaded.ok) throw new Error("Upload returned HTTP " + uploaded.status + ".");
      }
      const key = "file-drop:" + sha256(JSON.stringify([item.name, digest]));
      await board.post({
        schema: "board/file-drop@1", kind: "work", action: "file-drop",
        task: key, title: item.name, file: { uri, name: item.name, sha256: digest, bytes: bytes.length },
      }, { key });
    } catch (error) {
      failures.push(new Error(JSON.stringify(item.name) + " " + error.message, { cause: error }));
    }
  }
  if (failures.length) throw new AggregateError(failures, "Some files could not be submitted.");
}
