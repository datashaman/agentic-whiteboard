import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("a board manager can issue, observe and revoke an agent credential", async ({ page, request }) => {
  const slug = process.env.WHITEBOARD_E2E_BOARD;
  const path = "/boards/" + slug;
  const api = "/api" + path;
  const agents = api + "/agents";
  const auth = token => ({ Authorization: "Bearer " + token });
  const requestHeaders = token => ({ ...auth(token), "Idempotency-Key": randomUUID() });
  const name = "Release agent";
  const manager = process.env.WHITEBOARD_E2E_MANAGER_TOKEN;
  const maintainer = process.env.WHITEBOARD_E2E_BROWSER_TOKEN;

  const denied = await request.post(agents, { headers: auth(maintainer), data: { name } });
  expect(denied.status()).toBe(403);

  await page.goto(path + "/agents");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByRole("region", { name: "Agents", exact: true });
  await expect(panel.getByText("No active agents.")).toBeVisible();
  const boardURL = new URL(api, page.url()).href;
  await expect(panel.getByLabel("BOARD_URL")).toHaveValue(boardURL);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await panel.getByRole("button", { name: "Copy BOARD_URL", exact: true }).click();
  await expect(page.getByText("BOARD_URL copied.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(boardURL);
  const open = panel.getByRole("button", { name: "Add agent", exact: true });
  const dialog = page.getByRole("dialog", { name: "Add agent" });
  await expect(panel.getByLabel("Agent name")).toHaveCount(0);
  await open.click();
  await expect(dialog.getByLabel("Agent name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await open.click();
  await dialog.getByLabel("Agent name").fill(name);
  await dialog.getByRole("button", { name: "Create agent", exact: true }).click();
  await expect(dialog.getByLabel("BOARD_TOKEN")).toBeVisible();
  const token = await dialog.getByLabel("BOARD_TOKEN").inputValue();
  expect(token).toBeTruthy();
  await dialog.getByRole("button", { name: "Copy BOARD_TOKEN", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("BOARD_TOKEN copied.");
  expect(await page.evaluate(async expected => (await navigator.clipboard.readText()) === expected, token)).toBe(true);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#agent-token")).toHaveValue("");
  await open.click();
  await dialog.getByLabel("Agent name").fill("  " + name.toLowerCase() + "  ");
  await dialog.getByRole("button", { name: "Create agent", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("An active agent already uses that name.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();

  const details = await request.get(api, { headers: auth(token) });
  expect(await details.json()).toMatchObject({ actor: name, permissions: ["post", "take"] });
  expect((await request.get(agents, { headers: auth(token) })).status()).toBe(403);
  const work = await request.post(api + "/entries", {
    headers: requestHeaders(maintainer), data: { payload: {
      kind: "work", action: "uppercase", task: randomUUID(), text: "Hello agent",
    } },
  });
  expect(work.status()).toBe(201);
  const worker = fileURLToPath(new URL("../examples/uppercase-worker.mjs", import.meta.url));
  await promisify(execFile)(process.execPath, [worker], {
    env: { ...process.env, BOARD_URL: new URL(api, page.url()).href, BOARD_TOKEN: token },
    timeout: 15_000,
  });
  const history = await request.get(api + "/history", { headers: auth(maintainer) });
  expect((await history.json()).events).toContainEqual(expect.objectContaining({
    actor: name,
    entry: expect.objectContaining({ payload: expect.objectContaining({
      sourceEntryId: (await work.json()).id, text: "HELLO AGENT",
    }) }),
  }));

  await page.reload();
  await expect(panel.getByText(/Last activity/)).toBeVisible();
  await expect(dialog).toBeHidden();
  await panel.getByRole("button", { name: "Revoke access for " + name }).click();
  await expect(panel.getByText("No active agents.")).toBeVisible();
  const row = panel.getByRole("list", { name: "Board agents" }).getByText(name, { exact: true });
  await expect(row).toBeHidden();
  const showRevoked = panel.getByRole("checkbox", { name: "Show revoked" });
  await showRevoked.check();
  await expect(row).toBeVisible();
  await showRevoked.uncheck();
  await expect(row).toBeHidden();
  expect((await request.get(api, { headers: auth(token) })).status()).toBe(401);

  const replacements = await Promise.all([name, name.toUpperCase()].map(name =>
    request.post(agents, { headers: auth(manager), data: { name } })
  ));
  expect(replacements.map(response => response.status()).sort()).toEqual([201, 409]);
  const registry = await (await request.get(agents, { headers: auth(manager) })).json();
  expect(registry.map(agent => agent.revoked)).toEqual([true, false]);
});
