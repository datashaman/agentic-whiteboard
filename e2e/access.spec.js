import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";

test("Access manages both UI-issued and CLI-issued credentials", async ({ page, request }) => {
  const slug = process.env.WHITEBOARD_E2E_BOARD;
  const path = "/boards/" + slug;
  const api = "/api" + path;
  const tokens = api + "/tokens";
  const permissions = ["post", "take"];
  const auth = token => ({ Authorization: "Bearer " + token });
  const requestHeaders = token => ({ ...auth(token), "Idempotency-Key": randomUUID() });
  const name = "Release agent";
  const manager = process.env.WHITEBOARD_E2E_MANAGER_TOKEN;
  const maintainer = process.env.WHITEBOARD_E2E_BROWSER_TOKEN;

  const denied = await request.post(tokens, { headers: auth(maintainer), data: { name, permissions } });
  expect(denied.status()).toBe(403);

  await page.goto(path + "/agents");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByRole("region", { name: "Access", exact: true });
  await expect(page).toHaveURL(path + "/access");
  await expect(panel.getByText("Maintainer", { exact: true })).toBeVisible();

  const cli = promisify(execFile);
  const executable = process.env.WHITEBOARD_E2E_EXECUTABLE;
  const options = { cwd: process.env.WHITEBOARD_E2E_WORKDIR };
  const { stdout } = await cli(executable, ["access", "issue", slug, "CLI observer", "read"], options);
  const cliToken = JSON.parse(stdout);
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(panel.getByText("CLI observer", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Revoke token " + cliToken.id + " for CLI observer" }).click();
  await expect(panel.getByText("CLI observer", { exact: true })).toBeHidden();
  expect((await request.get(api, { headers: auth(cliToken.token) })).status()).toBe(401);
  const managerRecord = (await (await request.get(tokens, { headers: auth(manager) })).json())
    .find(record => record.current);
  await expect(panel.getByRole("button", { name: "Revoke token " + managerRecord.id + " for " + managerRecord.name })).toHaveCount(0);
  const deleteManager = await request.delete(tokens + "/" + managerRecord.id, { headers: auth(manager) });
  expect(deleteManager.status()).toBe(409);
  const boardURL = new URL(api, page.url()).href;
  await expect(panel.getByLabel("BOARD_URL")).toHaveValue(boardURL);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await panel.getByRole("button", { name: "Copy BOARD_URL", exact: true }).click();
  await expect(page.getByText("BOARD_URL copied.", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(boardURL);
  const open = panel.getByRole("button", { name: "Issue token", exact: true });
  const dialog = page.getByRole("dialog", { name: "Issue token" });
  await expect(panel.getByLabel("Name")).toHaveCount(0);
  await open.click();
  await expect(dialog.getByLabel("Name")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await open.click();
  await dialog.getByLabel("Name").fill(name);
  await dialog.getByRole("checkbox", { name: "Post entries and files" }).check();
  await dialog.getByRole("checkbox", { name: "Take entries" }).check();
  await dialog.getByRole("button", { name: "Create token", exact: true }).click();
  await expect(dialog.getByLabel("BOARD_TOKEN")).toBeVisible();
  const token = await dialog.getByLabel("BOARD_TOKEN").inputValue();
  expect(token).toBeTruthy();
  await dialog.getByRole("button", { name: "Copy BOARD_TOKEN", exact: true }).click();
  await expect(dialog.getByRole("status")).toHaveText("BOARD_TOKEN copied.");
  expect(await page.evaluate(async expected => (await navigator.clipboard.readText()) === expected, token)).toBe(true);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(page.locator("#issued-token-value")).toHaveValue("");
  await open.click();
  await dialog.getByLabel("Name").fill("  " + name.toLowerCase() + "  ");
  await dialog.getByRole("checkbox", { name: "Read entries and files" }).check();
  await dialog.getByRole("button", { name: "Create token", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText("An active token already uses that name.");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();

  const details = await request.get(api, { headers: auth(token) });
  expect(await details.json()).toMatchObject({ actor: name, permissions: ["post", "take"] });
  expect((await request.get(tokens, { headers: auth(token) })).status()).toBe(403);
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
  await expect(panel.getByRole("listitem").filter({ hasText: name }).getByText(/Last activity/)).toBeVisible();
  await expect(dialog).toBeHidden();
  await panel.getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: /Revoke token/ }).click();
  const row = panel.getByRole("list", { name: "Board tokens" }).getByText(name, { exact: true });
  await expect(row).toBeHidden();
  const showRevoked = panel.getByRole("checkbox", { name: "Show revoked" });
  await showRevoked.check();
  await expect(row).toBeVisible();
  await showRevoked.uncheck();
  await expect(row).toBeHidden();
  expect((await request.get(api, { headers: auth(token) })).status()).toBe(401);

  const replacements = await Promise.all([name, name.toUpperCase()].map(name =>
    request.post(tokens, { headers: auth(manager), data: { name, permissions } })
  ));
  expect(replacements.map(response => response.status()).sort()).toEqual([201, 409]);
  const registry = await (await request.get(tokens, { headers: auth(manager) })).json();
  expect(registry.filter(record => record.name.toUpperCase() === name.toUpperCase())
    .map(record => record.revoked)).toEqual([true, false]);
  const replacement = await replacements.find(response => response.status() === 201).json();
  await cli(executable, ["access", "revoke", slug, replacement.id], options);
  expect((await request.get(api, { headers: auth(replacement.token) })).status()).toBe(401);
  const legacy = await request.post(api + "/agents", { headers: auth(manager), data: { name: "Legacy worker" } });
  expect(legacy.status()).toBe(201);
  const legacyToken = await legacy.json();
  const active = await (await request.get(tokens, { headers: auth(manager) })).json();
  expect(active).toContainEqual(expect.objectContaining({ id: legacyToken.id, name: "Legacy worker" }));
  expect((await request.delete(api + "/agents/" + legacyToken.id, { headers: auth(manager) })).status()).toBe(204);
  const { stdout: list } = await cli(executable, ["access", "list", slug], options);
  expect(JSON.parse(list)).toContainEqual(expect.objectContaining({ id: cliToken.id, revoked: true }));

  await open.click();
  await dialog.getByLabel("Name").fill("Second manager");
  await dialog.getByRole("checkbox", { name: "Manage access" }).check();
  await dialog.getByRole("button", { name: "Create token", exact: true }).click();
  await expect(dialog.getByLabel("BOARD_TOKEN")).toBeVisible();
  const secondManager = await dialog.getByLabel("BOARD_TOKEN").inputValue();
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  const secondRegistry = await (await request.get(tokens, { headers: auth(secondManager) })).json();
  const secondRecord = secondRegistry.find(record => record.current);
  expect(secondRecord).toMatchObject({ name: "Second manager", permissions: ["manage"] });
  await expect(panel.getByRole("button", { name: "Revoke token " + secondRecord.id + " for Second manager" })).toBeVisible();

  const competing = await Promise.all([
    request.delete(tokens + "/" + secondRecord.id, { headers: auth(manager) }),
    request.delete(tokens + "/" + managerRecord.id, { headers: auth(secondManager) }),
  ]);
  expect(competing.map(response => response.status()).sort()).toEqual([204, 401]);

});

test("a board manager manages outbound webhooks from Access", async ({ page, request }) => {
  const path = "/boards/" + process.env.WHITEBOARD_E2E_BOARD;
  const manager = process.env.WHITEBOARD_E2E_WEBHOOK_MANAGER_TOKEN;
  const headers = { Authorization: "Bearer " + manager };
  const url = "https://relay.example.com/inbox";
  const pattern = '{"priority":9007199254740993}';

  await page.goto(path + "/access");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const panel = page.getByRole("region", { name: "Outbound webhooks" });
  await expect(panel.getByRole("status")).toHaveText("No outbound webhooks.");
  await panel.getByRole("button", { name: "Add webhook" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Destination URL")).toBeFocused();
  await dialog.getByLabel("Destination URL").fill("https://127.0.0.1/inbox");
  await dialog.getByRole("button", { name: "Add webhook" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("webhook URL must use a public address");
  await dialog.getByLabel("Destination URL").fill(url);
  await dialog.getByLabel("Entry pattern (optional)").fill(pattern);
  await dialog.getByRole("button", { name: "Add webhook" }).click();

  const secretField = dialog.getByLabel("Signing secret", { exact: true });
  await expect(secretField).not.toHaveValue("");
  const firstSecret = await secretField.inputValue();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await dialog.getByRole("button", { name: "Copy signing secret" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Signing secret copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(firstSecret);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.locator("#subscription-secret")).toHaveValue("");

  await page.reload();
  await page.setViewportSize({ width: 390, height: 844 });
  const row = panel.getByRole("listitem").filter({ hasText: url });
  await expect(row.getByText(pattern, { exact: true })).toBeVisible();
  const listed = await request.get("/api" + path + "/subscriptions", { headers });
  expect(listed.status()).toBe(200);
  expect(await listed.text()).not.toContain(firstSecret);
  page.once("dialog", prompt => prompt.accept());
  await row.getByRole("button", { name: "Rotate secret for " + url }).click();
  await expect(secretField).not.toHaveValue("");
  await expect(secretField).not.toHaveValue(firstSecret);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.locator("#subscription-secret")).toHaveValue("");

  page.once("dialog", prompt => prompt.accept());
  await row.getByRole("button", { name: "Delete webhook for " + url }).click();
  await expect(panel.getByRole("status")).toHaveText("No outbound webhooks.");
  expect(await (await request.get("/api" + path + "/subscriptions", { headers })).json()).toEqual([]);
});
