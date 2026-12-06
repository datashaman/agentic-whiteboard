import { ResourceTemplate } from "@modelcontextprotocol/server";

const maxBytes = 1024 * 1024;
const textTypes = new Map([["txt", "text/plain"], ["md", "text/markdown"], ["json", "application/json"], ["csv", "text/csv"]]);

export function registerFiles(server, boardURL, token) {
  const board = new URL(boardURL);
  const slug = /^\/api\/boards\/([^/]+)$/.exec(board.pathname)?.[1];
  if (!slug) return;
  const root = `whiteboard://files/${slug}/`;
  const path = new URL(`/files/${slug}`, board);

  async function get(url, signal) {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token.trim()}` }, redirect: "error", credentials: "omit",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new Error(`Whiteboard files returned HTTP ${response.status}.`);
  }

  async function list(signal) {
    const names = await (await get(path, signal)).json();
    return names.map(name => {
      const encoded = encodeURIComponent(name);
      return {
        name, uri: root + encoded,
        description: `Download the full file with a Read-capable board token: ${path.href}/${encoded}`,
      };
    });
  }

  const template = new ResourceTemplate(root + "{name}", {
    list: async ({ mcpReq: { signal } }) => ({ resources: await list(signal) }),
  });
  server.registerResource("board-file", template, {
    description: "A file from the configured Whiteboard board. Requires Read access. Files are limited to 1 MiB per resource read.",
  }, async (uri, _variables, { mcpReq: { signal } }) => {
    if (!uri.href.startsWith(root) || uri.search || uri.hash) throw new Error("Use a listed board file URI.");
    const name = decodeURIComponent(uri.href.slice(root.length));
    if (!name || name.startsWith(".") || /[/\\:\u0000]/u.test(name)) throw new Error("Use a listed board file URI.");
    const download = path.href + "/" + encodeURIComponent(name);
    const response = await get(download, signal);
    const chunks = [];
    let size = 0;
    // shortcut: resource reads buffer up to 1 MiB, revisit when clients need larger files.
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) {
        throw new Error(`The file exceeds the 1 MiB MCP resource limit. Download it over HTTP with a Read-capable board token: ${download}`);
      }
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks);
    const mimeType = textTypes.get(name.split(".").at(-1)?.toLowerCase());
    const text = data.toString("utf8");
    if (mimeType && Buffer.from(text).equals(data)) {
      return { contents: [{ uri: uri.href, mimeType, text }] };
    }
    return { contents: [{ uri: uri.href, mimeType: "application/octet-stream", blob: data.toString("base64") }] };
  });

  server.registerTool("whiteboard_list_files", {
    description: "List files in the configured board as MCP resource links. Requires Read access.",
    annotations: { readOnlyHint: true },
  }, async ({ mcpReq: { signal } }) => {
    try {
      const files = await list(signal);
      const content = files.map(file => ({ type: "resource_link", ...file }));
      return { content: content.length ? content : [{ type: "text", text: "No files uploaded." }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error.message }] };
    }
  });
}
