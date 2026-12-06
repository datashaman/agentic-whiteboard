import { createInterface } from "node:readline";
import { git } from "./pr-review-checkout.mjs";

const [, , checkout, base, head] = process.argv;
const tools = [
  {
    name: "list_files", description: "List tracked files beneath a path in the reviewed commit.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false },
  },
  {
    name: "read_file", description: "Read a tracked text file from the base or head commit with line numbers.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, revision: { enum: ["base", "head"] }, start: { type: "integer", minimum: 1 } },
      required: ["path"], additionalProperties: false,
    },
  },
  {
    name: "search", description: "Search the reviewed commit for literal text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  },
].map(tool => ({ ...tool, annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }));

async function call({ name, arguments: args = {} }) {
  if (name === "list_files") {
    if (args.path !== undefined && typeof args.path !== "string") throw new Error("Provide a path string.");
    const { stdout } = await git(checkout, "--literal-pathspecs", "ls-tree", "-r", "--name-only", head, "--", args.path || ".");
    return stdout.trim().split("\n").slice(0, 200).join("\n");
  }
  if (name === "read_file") {
    const { path, revision = "head", start = 1 } = args;
    if (typeof path !== "string" || !path || path.startsWith("/") || path.split("/").includes("..") ||
        !["base", "head"].includes(revision) || !Number.isSafeInteger(start) || start < 1) {
      throw new Error("Provide a tracked path, a base or head revision, and a positive line number.");
    }
    const blob = (revision === "base" ? base : head) + ":" + path;
    const { stdout } = await git(checkout, "cat-file", "blob", blob);
    return stdout.split("\n").slice(start - 1, start + 119).map((line, i) => `${start + i}: ${line}`).join("\n");
  }
  if (name === "search") {
    if (typeof args.text !== "string" || !args.text.trim() || args.text.length > 200) throw new Error("Provide a short search string.");
    try {
      const { stdout } = await git(checkout, "grep", "-n", "-F", "-e", args.text, head, "--");
      return stdout.trim().split("\n").slice(0, 80).join("\n");
    } catch (error) {
      if (error.code === 1) return "No matches.";
      throw error;
    }
  }
  throw new Error("Unknown review tool.");
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }
  if (request?.id === undefined) continue;
  const reply = data => console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...data }));
  switch (request.method) {
    case "initialize":
      reply({ result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "review-checkout", version: "1" } } });
      break;
    case "tools/list":
      reply({ result: { tools } });
      break;
    case "tools/call":
      try {
        reply({ result: { content: [{ type: "text", text: (await call(request.params)).slice(0, 12_000) }] } });
      } catch {
        reply({ result: { isError: true, content: [{ type: "text", text: "Could not read that selection from the checkout." }] } });
      }
      break;
    case "ping":
      reply({ result: {} });
      break;
    default:
      reply({ error: { code: -32601, message: "Method not found." } });
  }
}
