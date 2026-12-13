import { createHash } from "node:crypto";

// Only operator-configured roots may receive credentials. A result supplies one filename.
export async function readReport(uri, boardURL, boardToken, download = false, storage = process.env) {
  const url = new URL(uri);
  const board = new URL(boardURL);
  const local = new URL("/files/" + board.pathname.split("/").at(-1) + "/", board);
  const { FILE_STORE_URL, FILE_STORE_USER, FILE_STORE_PASSWORD } = storage;
  const root = FILE_STORE_URL ? new URL(FILE_STORE_URL) : local;
  if (!root.pathname.endsWith("/")) root.pathname += "/";
  const name = decodeURIComponent(url.pathname.slice(root.pathname.length));
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) ||
      url.username || url.password || url.search || url.hash || !name || name.startsWith(".") || /[/\\\0]/.test(name)) {
    throw new Error("Choose a report directly inside the configured file directory.");
  }
  let authorization = "Bearer " + boardToken;
  if (FILE_STORE_URL) {
    if (root.protocol !== "https:" || root.username || root.password || root.search || root.hash ||
        !FILE_STORE_USER || FILE_STORE_USER.includes(":") || !FILE_STORE_PASSWORD) {
      throw new Error("Configure an HTTPS FILE_STORE_URL and read-only filestore credentials.");
    }
    authorization = "Basic " + Buffer.from(FILE_STORE_USER + ":" + FILE_STORE_PASSWORD).toString("base64");
  }
  const response = await fetch(url, {
    headers: { Authorization: authorization }, redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Could not read the report.");
  }
  const hash = createHash("sha256");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 64 * 1024 * 1024) throw new Error("Report exceeds 64 MiB.");
    hash.update(chunk);
    if (download) chunks.push(chunk);
  }
  return { sha256: hash.digest("hex"), bytes: download ? Buffer.concat(chunks) : undefined };
}

// Consumers must use these verified bytes without fetching the mutable URL again.
export async function verifiedReport(report, boardURL, boardToken, storage) {
  const { sha256, bytes } = await readReport(report.uri, boardURL, boardToken, true, storage);
  if (sha256 !== report.sha256) throw new Error("Report differs from the reviewed content.");
  return bytes;
}
