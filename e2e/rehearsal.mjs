import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const binary = process.argv[2];
if (!binary) throw new Error("Usage: node e2e/rehearsal.mjs <whiteboard-linda>");

const script = fileURLToPath(new URL("../examples/linda-rehearsal.mjs", import.meta.url));
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
let browser, child, closed, lines;
let step = "launching Chromium";

try {
  browser = await chromium.launch({ timeout: 10_000 });
  step = "starting the rehearsal";
  child = spawn(process.execPath, [script, binary], { stdio: ["ignore", "pipe", "ignore"] });
  closed = once(child, "close").catch(() => [null]);
  lines = createInterface({ input: child.stdout });
  const stdout = lines[Symbol.asyncIterator]();

  async function waitForLine(expected) {
    for (;;) {
      const { value, done } = await stdout.next();
      assert(!done, "Rehearsal ended before the expected message");
      if (value.includes(expected)) return;
    }
  }

  async function rehearse() {
    const { value } = await stdout.next();
    const link = /^Private inbox (http:\/\/127\.0\.0\.1:\d+\/#[\w-]+)$/.exec(value)?.[1];
    assert(link, "Expected a private inbox link");

    step = "accepting responsibility";
    const inbox = await browser.newPage();
    inbox.setDefaultTimeout(10_000);
    await inbox.goto(link);
    const duties = inbox.getByRole("region", { name: "Human duties" });
    await button(duties, "Accept responsibility").click();
    await expect(duties.getByText("Responsibility accepted", { exact: true })).toBeVisible();

    step = "delegating review";
    await button(duties, "Delegate review").click();
    const dialog = inbox.getByRole("dialog");
    const instruction = "Check the report before confirming.";
    await dialog.getByRole("textbox").fill(instruction);
    await button(dialog, "Delegate review").click();
    const invitation = inbox.getByLabel("One-shot review link");

    step = "opening the delegated review and downloading the report";
    const review = await browser.newPage();
    review.setDefaultTimeout(10_000);
    await review.goto(await invitation.inputValue());
    await expect(review.getByText(instruction, { exact: true })).toBeVisible();
    const [download] = await Promise.all([
      review.waitForEvent("download"),
      button(review, "Download report").click(),
    ]);
    assert((await readFile(await download.path())).length > 0, "Downloaded report was empty");

    step = "confirming the review";
    await button(review, "Confirm review").click();
    await expect(review.getByRole("heading", { name: "Confirmation recorded" })).toBeVisible();

    step = "waiting for the coordinator to restart";
    await waitForLine("Coordinator restarted");

    step = "retrying the uncertain handoff";
    await button(inbox, "Refresh").click();
    const recovery = inbox.getByRole("region", { name: "Operator recovery" });
    await expect(recovery.getByText("Uncertain", { exact: true })).toBeVisible();
    await button(recovery, "Retry").click();

    step = "verifying the recovered handoff";
    await waitForLine("Recovered exactly one handoff");
    const [code] = await closed;
    assert.equal(code, 0);
  }

  await Promise.race([
    rehearse(),
    delay(60_000, undefined, { ref: false }).then(() => { throw new Error("Rehearsal timed out"); }),
  ]);
  console.log("Recovered exactly one handoff through the browser rehearsal.");
} catch {
  // Playwright errors can contain the private URLs used for navigation.
  console.error(`Browser rehearsal failed while ${step}.`);
  process.exitCode = 1;
} finally {
  lines?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    const stopped = await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]);
    if (!stopped) child.kill("SIGKILL");
  }
  await browser?.close();
}
