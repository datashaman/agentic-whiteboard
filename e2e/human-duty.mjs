import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { Whiteboard } from "../shared/whiteboard.mjs";

const secret = () => randomBytes(32).toString("base64url");
const example = name => fileURLToPath(new URL("../examples/" + name + ".mjs", import.meta.url));

export async function testHumanDuty({ cli, origin, scratch, env }) {
  const boardURL = origin + "/api/boards/handoff";
  cli("board", "create", "handoff", "Human handoff");
  const issue = name => JSON.parse(cli("access", "issue", "handoff", name, "read,post")).token;
  const agentToken = issue("Report agent");
  const boardToken = issue("File coordinator");
  const board = new Whiteboard(boardURL, agentToken);
  const reportURL = origin + "/files/handoff/report.txt";
  const reportText = "Quarterly report verified against the draft.\n";
  const upload = await fetch(reportURL, {
    method: "PUT", body: reportText, headers: { Authorization: "Bearer " + agentToken },
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(upload.status, 201);
  const report = await board.post({
    kind: "result", task: "quarterly-report", title: "Quarterly report", report: { uri: reportURL },
  });
  const requester = secret();
  const approver = secret();
  const statePath = join(scratch, "human-duty.db");
  const coordinatorEnv = {
    ...env, BOARD_URL: boardURL, BOARD_TOKEN: boardToken, LINDA_OPERATOR_TOKEN: secret(),
    LINDA_APPROVER_TOKEN: approver, LINDA_REQUESTER_TOKEN: requester,
  };

  let address;
  async function withCoordinator(port, work) {
    const child = spawn(process.execPath, [example("linda-file-acceptance"), statePath, report.id, port], {
      cwd: scratch, env: coordinatorEnv, stdio: ["ignore", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout });
    try {
      const [line] = await once(lines, "line", { signal: AbortSignal.timeout(5_000) });
      address = new URL(line.match(/http:\/\/[^ ]+/)[0]);
      return await work();
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    }
  }

  async function call(path, token, status, { method = "GET", body } = {}) {
    const response = await fetch(new URL(path, address), {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", "Idempotency-Key": "browser-demo" },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  const runAgent = (...args) => execFileSync(process.execPath, [example("linda-report-agent"), ...args], {
    cwd: scratch, encoding: "utf8", timeout: 15_000,
    env: { ...env, BOARD_URL: boardURL, BOARD_TOKEN: agentToken, LINDA_ACTION_URL: address.origin, LINDA_REQUESTER_TOKEN: requester },
  });

  const instruction = "Check that the report matches the quarterly draft.";
  const invitation = await withCoordinator("0", async () => {
    const before = await call("/run", requester, 200);
    assert.deepEqual(before.actions.map(action => action.action), ["request-review"]);
    assert.match(runAgent("request", instruction), /Waiting for a person/);
    assert.match(runAgent("resume"), /Waiting for a person/);
    const review = await call("/run", approver, 200);
    assert.equal(review.reviewRequest, instruction);
    const [confirm, delegate] = review.actions;
    await call(confirm.href, requester, 403, { method: "POST" });
    await call(delegate.href, requester, 403, { method: "POST", body: { instruction } });
    return call(delegate.href, approver, 201, { method: "POST", body: { instruction } });
  });

  await withCoordinator(address.port, async () => {
    await call("/duty/report", requester, 403);
    await call("/duty/report?path=secret.txt", invitation.token, 404);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ acceptDownloads: true });
      const pageURL = new URL(invitation.pageHref, address).href;
      await page.goto(pageURL);
      await expect(page.getByRole("heading", { name: "Review requested" })).toBeVisible();
      await expect(page.getByText(instruction)).toBeVisible();
      await expect(page).toHaveURL(new URL("/duty-page", address).href);
      assert.equal((await board.browse({ kind: "acceptance", sourceEntryId: report.id })).entries.length, 0);

      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: "Download report" }).click();
      const file = await download;
      assert.equal(file.suggestedFilename(), "report.txt");
      assert.equal(await readFile(await file.path(), "utf8"), reportText);
      await page.getByLabel("Note").fill("The report matches.");
      await page.getByRole("button", { name: "Confirm review" }).click();
      await expect(page.getByRole("heading", { name: "Confirmation recorded" })).toBeVisible();
      await expect(page.getByText(/^Receipt /)).toBeVisible();
      const repeat = await browser.newPage();
      await repeat.goto(pageURL);
      await expect(repeat.getByRole("status")).toContainText("already used");

      const [acceptance] = (await board.browse({ kind: "acceptance", sourceEntryId: report.id })).entries;
      assert.equal(acceptance.payload.note, "The report matches.");
      assert.equal(acceptance.payload.report.uri, reportURL);
      assert.match(runAgent("resume"), /Report cleared for handoff/);
      assert.match(runAgent("resume"), /Report cleared for handoff/);
      const history = (await board.history()).events;
      const accepts = history.filter(event => event.operation === "post" && event.entry.payload.kind === "acceptance");
      const continued = history.filter(event => event.operation === "post" && event.entry.payload.kind === "handoff-ready");
      assert.equal(accepts.length, 1);
      assert.equal(continued.length, 1);
      assert.equal(continued[0].entry.payload.sourceEntryId, acceptance.id);
    } finally {
      await browser.close();
    }
  });
  console.log("An agent requested review and stopped. A fresh browser confirmed the report, and the agent resumed exactly once.");
}
