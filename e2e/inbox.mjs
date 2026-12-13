import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const script = fileURLToPath(new URL("../examples/linda-inbox.mjs", import.meta.url));

export async function withInbox(sources, check) {
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout });
  try {
    child.stdin.end(JSON.stringify(sources));
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(5000) });
    const link = new URL(line.split(" ").at(-1));
    const headers = { Authorization: "Bearer " + link.hash.slice(1) };
    const request = (path = "/inbox", options = {}) => fetch(link.origin + path, { headers, ...options });
    await check(link, request);
  } finally {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  }
}

export async function testInbox(url, operator, approver) {
  await withInbox([
    { url, name: "Quarterly report", operator, approver },
    { url, name: "Other coordinator", operator: "x".repeat(43) },
  ], async (link, request) => {
    assert.equal((await request("/inbox", { headers: {} })).status, 401);
    const { runs } = await (await request()).json();
    assert.equal(runs.length, 2);
    assert.equal(runs[1].unavailable, true);
    for (const secret of [operator, approver]) assert(!JSON.stringify(runs).includes(secret));
    const duty = runs[0];
    assert.equal(duty.role, "approver");
    assert(!duty.actions.some(action => action.action === "confirm"));
    const forged = "/inbox/1/run/" + duty.roundId + "/confirm";
    assert.equal((await request(forged, { method: "POST", body: "{}" })).status, 409);
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.goto(link.href);
      const duties = page.locator("#human-duties");
      const recovery = page.locator("#operator-recovery");
      const dialog = page.getByRole("dialog");
      const button = (scope, name) => scope.getByRole("button", { name, exact: true });
      await expect(duties).toContainText(duty.reviewRequest);
      assert.equal(new URL(page.url()).hash, "");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await button(duties, "Accept responsibility").click();
      await expect(button(duties, "Accept responsibility")).toHaveCount(0);
      assert.equal((await (await request()).json()).runs[0].dutyDisposition, "accepted");
      await button(duties, "Delegate review").click();
      await dialog.getByRole("textbox").fill("Check the totals before confirming.");
      await button(dialog, "Delegate review").click();
      const field = page.locator("#delegated-link");
      await expect(field).toBeVisible();
      const invitation = new URL(await field.inputValue());
      assert.equal(invitation.origin, url);
      const response = await fetch(url + "/duty", { headers: { Authorization: "Bearer " + invitation.hash.slice(1) } });
      assert.equal((await response.json()).instruction, "Check the totals before confirming.");
      await button(page, "Dismiss").click();
      await button(duties, "Escalate to operator").click();
      await dialog.getByRole("textbox").fill("Totals disagree.");
      await button(dialog, "Escalate to operator").click();
      await expect(recovery).toContainText("Totals disagree.");
      await expect(duties).not.toContainText(duty.reviewRequest);
      const held = (await (await request()).json()).runs[0];
      assert.equal(held.recovery, "disputed");
      const resume = held.actions.find(item => item.action === "resume");
      await button(recovery, "Resume run").click();
      await dialog.getByRole("textbox").fill("Totals reconciled.");
      await button(dialog, "Resume run").click();
      await expect(duties).toContainText(duty.reviewRequest);
      assert.equal((await request(resume.href, { method: "POST", body: "{}" })).status, 409);
    } finally {
      await browser.close();
    }
  });
}
