import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lockCoordinator } from "./linda-action-server.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";
import { serveFileControls } from "./linda-file-controls.mjs";

try {
  const [file, sourceId, port = "8082", ...extra] = process.argv.slice(2);
  if (!file || !/^[1-9][0-9]*$/.test(sourceId ?? "") || extra.length || !/^\d{1,5}$/.test(port) || Number(port) > 65535) {
    throw new Error("Usage: node examples/linda-file-acceptance.mjs <run.db> <result-entry-id> [port]");
  }
  const boardToken = process.env.BOARD_TOKEN?.trim();
  if (!boardToken || !process.env.BOARD_URL) throw new Error("Set BOARD_URL and BOARD_TOKEN.");
  const board = new Whiteboard(process.env.BOARD_URL, boardToken);
  const details = await board.details();
  if (!details.permissions.includes("read") || !details.permissions.includes("post")) {
    throw new Error("The file acceptance process needs Read and Post permissions.");
  }
  const path = resolve(file);
  await (await open(path, "a", 0o600)).close();
  const db = new DatabaseSync(path);
  try {
    lockCoordinator(db);
    const owner = createHash("sha256").update(boardToken).digest("hex");
    await serveFileControls(db, board, boardToken, owner, sourceId, Number(port), details);
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
