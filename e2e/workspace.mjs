import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const file = resolve(process.argv[2]);
const live = process.argv[3] === "--live";
const script = fileURLToPath(new URL("../examples/linda-workspace.mjs", import.meta.url));
const cwd = await mkdtemp(join(tmpdir(), "linda-workspace-"));
const { OPENAI_API_KEY, ...browserEnv } = process.env;
const browser = await chromium.launch({ env: browserEnv });
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const timeout = live ? 60_000 : 15_000;
let child, step;
async function stop() {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const done = once(child, "exit");
  child.kill();
  await done;
}
async function restart() {
  await stop();
  child = spawn(process.execPath, [script, file, ...(live ? ["--live"] : [])], {
    cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...(live && { OPENAI_API_KEY }) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
  lines.close();
  const link = new URL(line.split(" ").at(-1));
  assert.equal((await fetch(link.origin + "/work", { method: "POST" })).status, 401);
  await page.goto(link.href);
  await expect(page.getByText("New request", { exact: true }).first()).toBeVisible();
}
try {
  step = "opening a new workspace";
  await restart();
  const goal = "Summarise sales by region from the figures I provide and show the total.";
  await page.getByLabel(/What would you like/).fill(goal);
  await button(page, "Start request").click();
  step = "waiting for clarification";
  await expect(page.getByLabel("Your answer")).toBeVisible({ timeout });
  step = "restoring the question";
  await restart();
  await page.getByLabel("Your answer").fill("North 12, South 18. These are all the regions. Please draft now.");
  await button(page, "Send answer").click();
  step = "preparing a report";
  await expect(button(page, "Prepare my review")).toBeVisible({ timeout });
  await button(page, "Prepare my review").click();
  const link = page.getByRole("link", { name: "Open review" });
  await expect(link).toBeVisible();
  const invitation = await link.getAttribute("href");
  step = "restoring a one-shot invitation";
  await restart();
  let review = await browser.newPage();
  await review.goto(invitation);
  await expect(review.locator("#preview")).toContainText(live ? "30" : "North 12");
  if (!live) {
    step = "revising a restored report";
    await review.getByLabel("What do you think?").fill("Check the northern figure.");
    await button(review, "Request changes").click();
    await expect(review.getByText("Changes requested")).toBeVisible();
    await page.bringToFront();
    await expect(page.getByText("Read report · version 2")).toBeVisible({ timeout });
    await button(page, "Prepare my review").click();
    await expect(link).toBeVisible();
    review = await browser.newPage();
    await review.goto(await link.getAttribute("href"));
    await expect(review.locator("#preview")).toContainText("Check the northern figure.");
  }
  await button(review, "Looks good").click();
  await expect(review.getByText("Confirmation recorded")).toBeVisible();
  step = "completing the handoff";
  await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible({ timeout });
  step = "reopening the completed thread";
  await restart();
  await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible();
  await page.getByText("Read report · version 1").click();
  await expect(page.locator("pre").first()).toContainText(live ? "30" : "North 12");
  if (!live) {
    await page.getByText("Read report · version 2").click();
    await expect(page.locator("pre").last()).toContainText("Check the northern figure.");
    step = "starting another request alongside completed work";
    await page.locator("#new-request summary").click();
    await page.getByLabel(/What would you like/).fill("Summarise expenses");
    await page.getByLabel(/Source material/).fill("Travel 11, Hosting 23");
    await button(page, "Start request").click();
    await expect(button(page, "Prepare my review")).toBeVisible({ timeout });
    await expect(page.locator(".tag", { hasText: "Completed" })).toBeVisible();
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  console.log("Workspace retained the question, invitation, report and completed handoff across restarts.");
} catch (error) {
  console.error("Workspace test failed while " + step + " (" + error.name + ").");
  process.exitCode = 1;
} finally {
  await stop();
  await browser.close();
  await rm(cwd, { recursive: true, force: true });
}
