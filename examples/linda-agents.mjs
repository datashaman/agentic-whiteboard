import { setTimeout as delay } from "node:timers/promises";
import { exchange } from "./linda-exchange.mjs";
import { randomUUID } from "node:crypto";

const expires = seconds => new Date(Date.now() + seconds * 1000).toISOString();

// An invitation addresses one incarnation of an agent. A restart must not pick up old work.
export async function serveAgent(board, profile, respond, signal, negotiate) {
  const worker = exchange();
  const instance = worker.publicKey;
  const advertise = () => board.post({ ...profile, kind: "agent-available", instance }, { expiresAt: expires(75), signal });
  await advertise();
  const timer = setInterval(() => advertise().catch(() => {}), 30_000);
  async function listen() {
    while (!signal.aborted) {
      try {
        const entry = await board.take({ pattern: { kind: "agent-invitation", instance }, waitMs: 10_000 }, { signal });
        if (!entry || Date.parse(entry.expiresAt) <= Date.now()) continue;
        const { sender, turn } = entry.payload;
        let channel, context;
        try {
          channel = worker.channel(sender, turn);
          context = await channel.open("context", entry.payload.context);
        } catch { continue; }
        const cancelled = () => board.read({ kind: "agent-cancelled", turn }, { signal });
        if (await cancelled()) continue;
        let answer;
        try {
          if (context.proposal) answer = await negotiate(context.proposal, signal);
          else {
            if (context.sourceTicket) await receiveSources(board, channel, context, signal);
            answer = await respond(context, signal, turn);
          }
        } catch {
          answer = { error: "The agent couldn’t finish this draft. Check its configuration or try again." };
        }
        if (signal.aborted || await cancelled()) continue;
        await board.post({ kind: "agent-response", turn, instance, answer: await channel.seal("answer", answer) }, { expiresAt: expires(90), signal });
      } catch (error) {
        if (signal.aborted) return;
        if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) throw error;
        // Resume listening without repeating a writer call whose reply was lost.
        await delay(1000, undefined, { signal });
      }
    }
  }
  listen().catch(() => {
    if (!signal.aborted) console.error(profile.name + " disconnected.");
  }).finally(() => clearInterval(timer));
  return instance;
}

export async function discoverAgents(board) {
  const newest = new Map();
  let cursor;
  do {
    const page = await board.browse({ kind: "agent-available" }, { cursor });
    for (const { id, payload, expiresAt } of page.entries) {
      const { agent, instance, name, capability, description, scopeRequest } = payload;
      if (![agent, instance, name, description].every(value => typeof value === "string" && value.trim() && value.length <= 200) ||
          !/^[A-Za-z0-9_-]{44}$/.test(instance) || !["report", "table"].includes(capability) || !(Date.parse(expiresAt) > Date.now())) continue;
      if (scopeRequest !== undefined && (typeof scopeRequest !== "string" || !scopeRequest.trim() || scopeRequest.length > 1000)) continue;
      if (!newest.has(agent) || BigInt(id) > BigInt(newest.get(agent).id)) {
        newest.set(agent, { id, agent, instance, name, capability, description, scopeRequest, expiresAt });
      }
    }
    cursor = page.nextCursor;
  } while (cursor);
  return newest;
}

// The invitation conceals the ticket until redemption. Only the sealed bundle contains the receipt.
// Split the sealed bundle below the board's 4 MiB request limit.
const partSize = 3 * 1024 * 1024;
export async function receiveSources(board, channel, context, signal) {
  const ticket = context.sourceTicket;
  delete context.sourceTicket;
  if (typeof ticket !== "string" || ticket.length !== 36) throw new Error("Invalid source ticket.");
  await board.post({ kind: "source-request", ticket }, { expiresAt: expires(60), signal });
  let bundle = "";
  for (let index = 0; index < 4; index++) {
    const entry = await board.take({ pattern: { kind: "source-part", ticket, index }, waitMs: 10_000 }, { signal });
    if (!entry) throw new Error("Source access expired.");
    bundle += entry.payload.data;
    if (entry.payload.last) break;
  }
  const { contents, receipt } = await channel.open("sources", bundle);
  if (!Array.isArray(contents) || contents.length !== context.files.length ||
      !contents.every(value => typeof value === "string") || typeof receipt !== "string" || receipt.length !== 36) {
    throw new Error("Incomplete source delivery.");
  }
  context.files.forEach((file, i) => { file.content = contents[i]; });
  await board.post({ kind: "source-received", receipt }, { expiresAt: expires(60), signal });
}

export async function invite(board, instance, context, signal, turn = randomUUID(), sources) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    async function wait(pattern) {
      for (;;) {
        const entry = await board.read(pattern, { waitMs: 10_000, signal: deadline });
        if (entry) return entry.payload;
      }
    }
    const sender = exchange();
    const channel = sender.channel(instance, turn);
    const ticket = sources && randomUUID();
    if (ticket) context = { ...context, sourceTicket: ticket };
    const expiresAt = expires(60);
    await board.post({ kind: "agent-invitation", instance, turn, sender: sender.publicKey,
      context: await channel.seal("context", context) }, { signal: deadline, expiresAt });
    if (ticket) {
      await wait({ kind: "source-request", ticket });
      const receipt = randomUUID();
      const bundle = await channel.seal("sources", { contents: await sources.load(), receipt });
      deadline.throwIfAborted();
      await sources.releasing();
      deadline.throwIfAborted();
      for (let offset = 0; offset < bundle.length; offset += partSize) {
        await board.post({ kind: "source-part", ticket, index: offset / partSize,
          data: bundle.slice(offset, offset + partSize), last: offset + partSize >= bundle.length },
        { signal: deadline, expiresAt });
      }
      await wait({ kind: "source-received", receipt });
      sources.received();
    }
    const response = await wait({ kind: "agent-response", instance, turn });
    const answer = await channel.open("answer", response.answer);
    if (answer.error) throw new Error(answer.error);
    return answer;
  } catch (error) {
    if (deadline.aborted) {
      void board.post({ kind: "agent-cancelled", turn }, { expiresAt: expires(90) }).catch(() => {});
    }
    throw error;
  }
}

export function checkTable(context) {
  if (context.files?.length > 1) {
    if (!context.independent) return { refusal: "I can draft from one table. Choose a report writer to compare files." };
    return { counts: context.files.map(file => checkTable({ material: file.text, clarifications: [], independent: true })) };
  }
  if (context.files?.[0]?.image) return { refusal: "I need a text table. Invite the live report writer to read an image." };
  const data = context.files?.[0]?.text || context.clarifications.at(-1)?.answer || context.material;
  if (!data) return { report: "", instruction: "Could you paste a two-column table with a heading and label,amount rows?" };
  const [header, ...rows] = data.trim().split(/\r?\n/).map(line => line.split(",").map(field => field.trim()));
  if (header.length !== 2 || !header.every(Boolean) || !rows.length || rows.some(row =>
    row.length !== 2 || !row[0] || !/^-?\d{1,10}(\.\d{1,2})?$/.test(row[1]))) {
    return { refusal: "I need two comma-separated columns with a header and numeric amounts. The report agent can work with plain notes." };
  }
  const seen = new Set(), repeated = new Set();
  let cents = 0n;
  for (const [label, amount] of rows) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
    const [whole, fraction = ""] = amount.split(".");
    cents += BigInt(whole + fraction.padEnd(2, "0"));
  }
  const digits = String(cents < 0n ? -cents : cents).padStart(3, "0");
  const total = (cents < 0n ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
  if (context.independent) return { total, rows: String(rows.length), repeated: String(repeated.size) };
  const lines = [header.join(" · "), "Rows: " + rows.length, "Total (all rows): " + total,
    "Repeated labels: " + ([...repeated].join(", ") || "none")];
  if (context.feedback) lines.push("Review note: " + context.feedback, "Checked again against the original rows.", data);
  return { report: lines.join("\n"), instruction: "I counted every row once. Please check the total and any repeated labels." };
}

function comparison(report, result) {
  if (result.refusal || !result.total) return { message: "Couldn’t check the total. Supply a two-column table with a header and numeric amounts." };
  const lines = report.split(/\r?\n/).filter(line => /^\s*Total\s*:/i.test(line));
  const claim = lines.length === 1 && lines[0].match(/^\s*Total\s*:\s*(-?\d{1,16})(?:\.(\d{1,2}))?\s*$/i);
  const { total, rows, repeated } = result;
  const details = " Counted " + rows + " rows. Repeated labels: " + repeated + ".";
  if (!claim) return { message: "No single total to compare. The table adds up to " + total + "." + details };
  const amount = claim[1] + "." + (claim[2] ?? "").padEnd(2, "0");
  const disputed = BigInt(amount.replace(".", "")) !== BigInt(total.replace(".", ""));
  const message = disputed ? "Totals differ. The draft says " + amount + ". The table adds up to " + total + "."
    : "Totals agree at " + total + ".";
  return { disputed, message: message + details };
}

export function compareTotals(report, result, files = []) {
  if (files.length < 2) return comparison(report, result);
  const findings = files.map(({ name }, index) => {
    const prefix = "Total @" + name + ":";
    const lines = report.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith(prefix));
    const finding = comparison(lines.map(line => "Total:" + line.slice(prefix.length)).join("\n"), result.counts[index]);
    return { ...finding, message: "@" + name + " · " + finding.message };
  });
  return { disputed: findings.some(item => item.disputed), message: findings.map(item => item.message).join("\n") };
}

export function totalFormat(files) {
  return files?.length > 1
    ? "For each file include its sum on a separate line as Total @filename: 123.45 using its actual name and sum."
    : "Include the sum of all rows on its own line as Total: 123.45 using the actual total.";
}

// The built-in writer can ask for one local check. No model-supplied destinations or credentials.
export function consultingWriter(write) {
  return async (context, signal, images) => {
    const sources = context.files?.length ? context.files.map(file => file.text) :
      [context.material || context.clarifications.at(-1)?.answer];
    const consult = sources.some(text => text && /^[^,\n]+,[^,\n]+\r?\n[^,\n]+,-?\s*\d/m.test(text));
    const answer = await write(consult ? { ...context, format: totalFormat(context.files) } : context, signal, images);
    return consult && answer.report ? { ...answer, delegate: "table" } : answer;
  };
}
