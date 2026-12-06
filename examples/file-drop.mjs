import { ingestDrops } from "../adapters/file-drop.mjs";
import { Whiteboard } from "../shared/whiteboard.mjs";

const { BOARD_URL, BOARD_TOKEN } = process.env;
const [directory, ...extra] = process.argv.slice(2);
if (!directory || extra.length || !BOARD_URL || !BOARD_TOKEN) {
  throw new Error("Set BOARD_URL and BOARD_TOKEN and run file-drop.mjs DIRECTORY.");
}
const board = new Whiteboard(BOARD_URL, BOARD_TOKEN);
try {
  await ingestDrops(directory, board, BOARD_TOKEN);
} catch (error) {
  for (const failure of error.errors ?? [error]) console.error(failure.message);
  process.exitCode = 1;
}
