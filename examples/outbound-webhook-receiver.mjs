import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";

const secret = process.env.WHITEBOARD_WEBHOOK_SECRET;
if (!secret) throw new Error("Set WHITEBOARD_WEBHOOK_SECRET to the subscription's secret.");

const inbox = new DatabaseSync(process.env.WHITEBOARD_INBOX_DB || "webhook-inbox.db");
inbox.exec("CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
const save = inbox.prepare("INSERT INTO inbox (id, body) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
const maxBytes = (4 << 20) + 4096; // Entry request limit plus the delivery envelope.

createServer(async (request, response) => {
  const reply = status => response.writeHead(status).end();
  if (request.method !== "POST" || request.url !== "/inbox") return reply(404);
  const signature = request.headers["x-whiteboard-signature"];
  if (typeof signature !== "string" || !/^sha256=[0-9a-f]{64}$/.test(signature)) return reply(401);

  let raw, delivery;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > maxBytes) return reply(413);
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks, size);
    const expected = createHmac("sha256", secret).update(raw).digest();
    if (!timingSafeEqual(Buffer.from(signature.slice(7), "hex"), expected)) return reply(401);
    delivery = JSON.parse(raw);
    if (typeof delivery?.deliveryId !== "string" || !delivery.deliveryId) return reply(400);
  } catch {
    return reply(400);
  }

  try {
    save.run(delivery.deliveryId, raw.toString("utf8"));
  } catch {
    return reply(503);
  }
  return reply(204);
}).listen(8768, "127.0.0.1");
