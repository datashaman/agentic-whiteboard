import { createHmac, timingSafeEqual } from "node:crypto";

const maxBodyBytes = 1_048_576;

export function githubWebhook({ secret, toPost, post, path = "/github" }) {
  if (typeof secret !== "string" || !secret.trim()) throw new TypeError("Provide a GitHub webhook secret.");

  if (typeof toPost !== "function" || typeof post !== "function") {
    throw new TypeError("Provide a GitHub event mapper and a Whiteboard Post function.");
  }

  return async (request, response) => {
    const reply = status => response.writeHead(status).end();
    if (request.method !== "POST" || request.url !== path) return reply(404);
    const length = Number(request.headers["content-length"]);
    if (!Number.isInteger(length) || length < 1 || length > maxBodyBytes) return reply(413);

    let entry;
    try {
      const signature = request.headers["x-hub-signature-256"];
      if (typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/.test(signature)) return reply(401);
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) return reply(413);
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks, size);
      const expected = createHmac("sha256", secret).update(body).digest();
      if (!timingSafeEqual(Buffer.from(signature.slice(7), "hex"), expected)) return reply(401);

      const event = request.headers["x-github-event"];
      if (typeof event !== "string" || !event) return reply(400);
      entry = toPost(event, JSON.parse(body));
      if (entry != null && (typeof entry.key !== "string" || !entry.key.trim())) return reply(400);
    } catch {
      return reply(400);
    }
    if (entry) {
      try {
        await post(entry.payload, { key: entry.key });
      } catch {
        console.error("Could not post GitHub event to Whiteboard.");
        return reply(503);
      }
    }
    return reply(202);
  };
}
