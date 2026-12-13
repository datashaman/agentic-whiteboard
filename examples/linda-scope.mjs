import { createHash } from "node:crypto";

const hash = data => createHash("sha256").update(data).digest("hex");
const valid = text => typeof text === "string" && !text.includes("\0");

function indexes(value, count) {
  if (value === "") return Array.from({ length: count }, (_, i) => i);
  if (typeof value !== "string" || value.length > 500) throw new Error("Use numbers or ranges such as 1,3-5.");
  const result = new Set();
  for (const range of value.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(range.trim());
    const start = Number(match?.[1]), end = Number(match?.[2] ?? start);
    if (!match || start < 1 || start > end || end > count) throw new Error("Choose numbers between 1 and " + count + ".");
    for (let i = start; i <= end; i++) result.add(i - 1);
  }
  return [...result];
}

export function selectText(text, selection) {
  if (selection.excerpt !== undefined) {
    if (!valid(selection.excerpt) || !selection.excerpt.trim() || !text.replace(/\r\n?/g, "\n").includes(selection.excerpt.replace(/\r\n?/g, "\n"))) {
      throw new Error("Choose a continuous excerpt from the original text.");
    }
    return { text: selection.excerpt };
  }
  // Match the table checker’s simple CSV dialect. Never guess boundaries inside quoted fields.
  if (text.includes('"')) throw new Error("Quoted CSV needs a prepared extract. Upload a simple CSV or select a text excerpt.");
  const [header, ...rows] = text.replace(/\r?\n$/, "").split(/\r?\n/).map(line => line.split(","));
  if (/\r(?!\n)/.test(text) || !rows.length || rows.some(row => row.length !== header.length)) {
    throw new Error("Use a header and the same number of columns on each row.");
  }
  const columns = indexes(selection.columns, header.length);
  const selected = indexes(selection.rows, rows.length);
  return { rows: selected.length, columns: columns.length,
    text: [header, ...selected.map(i => rows[i])].map(row => columns.map(i => row[i]).join(",")).join("\n") };
}

export async function selectScope(job, input, read) {
  const { purpose, material, selections } = input;
  if (!valid(purpose) || !purpose.trim() || purpose.length > 500 || !valid(material) || !job.material.includes(material) ||
      !Array.isArray(selections) || selections.length > 5) throw new Error("Choose a purpose and excerpts from this request.");
  const files = [];
  for (const selection of selections) {
    const file = job.files.find(item => item.name === selection?.name);
    if (!file || files.some(item => item.name === file.name)) throw new Error("Choose each referenced file at most once.");
    if (file.image) {
      files.push(file);
      continue;
    }
    const { text } = await read(file);
    if (selection.excerpt === undefined && !/\.csv$/i.test(file.name)) throw new Error("Choose an excerpt for text files.");
    const selected = selectText(text, selection);
    const bytes = Buffer.from(selected.text);
    files.push({ name: file.name, rows: selected.rows, columns: selected.columns,
      size: bytes.length, sha256: hash(bytes), content: bytes.toString("base64") });
  }
  return { purpose: purpose.trim(), material, files, ...(job.clarifications?.length && { answers: job.clarifications }) };
}

// Only this description is released during negotiation. Never include samples or headings.
export function describeScope({ purpose, material, files }) {
  return { purpose, materialBytes: Buffer.byteLength(material), files: files.map(({ name, rows, columns, size }) =>
    ({ name, rows, columns, size })) };
}

export function scopeDigest(key, scope, limitation) {
  return hash(JSON.stringify([key, scope, limitation]));
}
