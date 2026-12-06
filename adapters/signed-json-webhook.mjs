import { createHmac, timingSafeEqual } from "node:crypto";

const maxBodyBytes = 1_048_576;

export function signedJSONWebhook({ secret, toPost, post, path, signatureHeader, signaturePrefix = "",
  successStatus, isFresh = () => true }) {
  if (typeof secret !== "string" || !secret.trim()) throw new TypeError("Provide a webhook secret.");

  if (typeof toPost !== "function" || typeof post !== "function") {
    throw new TypeError("Provide an event mapper and a Whiteboard Post function.");
  }

  return async (request, response) => {
    const reply = status => response.writeHead(status).end();
    if (request.method !== "POST" || request.url !== path) return reply(404);
    const length = Number(request.headers["content-length"]);
    if (!Number.isInteger(length) || length < 1 || length > maxBodyBytes) return reply(413);

    let entry;
    try {
      const signature = request.headers[signatureHeader];
      if (typeof signature !== "string" || !signature.startsWith(signaturePrefix)) return reply(401);
      const digest = signature.slice(signaturePrefix.length);
      if (!/^[0-9a-f]{64}$/.test(digest)) return reply(401);
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) return reply(413);
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks, size);
      const expected = createHmac("sha256", secret).update(body).digest();
      if (!timingSafeEqual(Buffer.from(digest, "hex"), expected)) return reply(401);

      const payload = JSON.parse(body);
      if (!isFresh(payload)) return reply(401);
      entry = toPost(payload, request.headers);
      if (entry != null && (typeof entry.key !== "string" || !entry.key.trim())) return reply(400);
    } catch {
      return reply(400);
    }
    if (entry) {
      try {
        await post(entry.payload, { key: entry.key });
      } catch {
        console.error("Could not post webhook event to Whiteboard.");
        return reply(503);
      }
    }
    return reply(successStatus);
  };
}
