import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

test("Tasks is off by default and a manager can enable the typed preset", async ({ page, request, browser }) => {
  const path = "/boards/" + process.env.WHITEBOARD_E2E_SCHEMAS_BOARD;
  const manager = process.env.WHITEBOARD_E2E_SCHEMA_MANAGER_TOKEN;
  const reader = process.env.WHITEBOARD_E2E_SCHEMA_READER_TOKEN;
  const headers = { Authorization: "Bearer " + reader };
  const readerContext = await browser.newContext();
  try {
    const view = await readerContext.newPage();
    await view.goto(path);
    await view.getByLabel("Access token").fill(reader);
    await view.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(view.locator('[data-view="entries"]')).toHaveAttribute("aria-pressed", "true");
    await expect(view.getByRole("button", { name: "Tasks", exact: true })).toBeHidden();

    await page.goto(path + "/schemas");
    await page.getByLabel("Access token").fill(manager);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByLabel("Tasks view", { exact: true }).selectOption("typed");
    await page.getByRole("button", { name: "Save Tasks view" }).click();
    await expect(page.getByText("Tasks view saved.")).toBeVisible();
    expect(await (await request.get("/api" + path, { headers })).json()).toMatchObject({ taskView: "typed" });
    await view.reload();
    await expect(view.getByRole("button", { name: "Tasks", exact: true })).toBeVisible();
  } finally {
    await request.post("/api" + path + "/task-view", {
      headers: { Authorization: "Bearer " + manager }, data: { mode: "off" },
    });
    await readerContext.close();
  }
});

test("Managers can enable strict schema validation from the board", async ({ page, request }) => {
  const path = "/boards/" + process.env.WHITEBOARD_E2E_SCHEMAS_BOARD;
  const token = process.env.WHITEBOARD_E2E_SCHEMA_MANAGER_TOKEN;
  const policy = "/api" + path + "/schema-policy";
  try {
    await page.goto(path + "/schemas");
    await page.getByLabel("Access token").fill(token);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    const strict = page.getByRole("checkbox", { name: "Require a valid schema for every Post" });
    await expect(strict).not.toBeChecked();
    await strict.check();
    await page.getByRole("button", { name: "Save schema policy" }).click();
    await expect(page.getByText("Schema policy saved.")).toBeVisible();
    await page.reload();
    await expect(strict).toBeChecked();
  } finally {
    await request.post(policy, { headers: { Authorization: "Bearer " + token }, data: { strict: false } });
  }
});

test("Managers can register schema versions and inspect API-registered definitions", async ({ page, request, browser }) => {
  const slug = process.env.WHITEBOARD_E2E_SCHEMAS_BOARD;
  const path = "/boards/" + slug;
  const api = "/api" + path + "/schemas";
  const auth = token => ({ Authorization: "Bearer " + token });
  const manager = process.env.WHITEBOARD_E2E_SCHEMA_MANAGER_TOKEN;
  const reader = process.env.WHITEBOARD_E2E_SCHEMA_READER_TOKEN;
  const cli = (...args) => promisify(execFile)(process.env.WHITEBOARD_E2E_EXECUTABLE, args, { cwd: process.env.WHITEBOARD_E2E_WORKDIR });
  const exactNumber = "9007199254740993";
  const definition = '{"type":"object","properties":{"issue":{"const":' + exactNumber + '}}}';
  const seed = (id, schema = "{}") => request.post(api, {
    headers: { ...auth(manager), "Content-Type": "application/json" },
    data: '{"id":' + JSON.stringify(id) + ',"definition":' + schema + '}',
  });
  await page.goto(path + "/schemas");
  await page.getByLabel("Access token").fill(manager);
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(page).toHaveURL(path + "/schemas");
  const panel = page.getByRole("region", { name: "Schemas" });
  await expect(panel.getByRole("status")).toHaveText("No schemas registered yet.");
  const example = fileURLToPath(new URL("../examples/schemas/bug-report.json", import.meta.url));
  const { stdout: registered } = await cli("schemas", "register", slug, example);
  expect(JSON.parse(registered).id).toBe("board/bug-report@1");
  await expect(cli("schemas", "register", slug, example)).rejects.toMatchObject({
    stderr: expect.stringContaining("this schema version already exists"),
  });
  await expect(await seed("board/api-number@1", definition)).toBeOK();
  for (let i = 0; i < 48; i++) {
    await expect(await seed("board/seed-" + String(i).padStart(2, "0") + "@1")).toBeOK();
  }
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await expect(panel.getByText("board/bug-report@1", { exact: true })).toBeVisible();
  await panel.getByText("board/api-number@1", { exact: true }).click();
  await expect(panel.getByLabel("Schema definition for board/api-number@1")).toContainText(exactNumber);
  const open = panel.getByRole("button", { name: "Register schema", exact: true });
  const dialog = page.getByRole("dialog", { name: "Register schema" });
  const id = dialog.getByLabel("Schema ID");
  const editor = dialog.getByLabel("JSON Schema definition");
  const register = dialog.getByRole("button", { name: "Register schema", exact: true });
  await open.click();
  await expect(id).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(open).toBeFocused();
  await open.click();
  await id.fill("board/ui-bug@1");
  await editor.fill('{"type":42}');
  await register.click();
  await expect(dialog.getByRole("alert")).toContainText("invalid schema definition");
  await editor.fill(definition);
  await register.click();
  await expect(dialog).toBeHidden();
  const more = panel.getByRole("button", { name: "Load more schemas" });
  await more.click();
  await panel.getByText("board/ui-bug@1", { exact: true }).click();
  await expect(panel.getByLabel("Schema definition for board/ui-bug@1")).toContainText(exactNumber);
  await expect(more).toBeHidden();

  await open.click();
  await id.fill("board/ui-bug@1");
  await editor.fill(definition);
  await register.click();
  await expect(dialog.getByRole("alert")).toContainText("this schema version already exists");
  await id.fill("board/ui-bug@2");
  await register.click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page).toHaveURL(path + "/schemas");
  await more.click();
  await expect(panel.getByText("board/ui-bug@2", { exact: true })).toBeVisible();
  const { stdout: listed } = await cli("schemas", "list", slug, "board/ui-bug@1");
  expect(JSON.parse(listed).schemas.map(schema => schema.id)).toEqual(["board/ui-bug@2"]);
  expect(listed).toContain(exactNumber);
  await page.getByRole("button", { name: "Access", exact: true }).click();
  await expect(page).toHaveURL(path + "/access");
  await page.goBack();
  await expect(page).toHaveURL(path + "/schemas");
  await expect(panel.getByText("board/api-number@1", { exact: true })).toBeVisible();

  const observer = await browser.newContext();
  try {
    const view = await observer.newPage();
    await view.goto(path + "/schemas");
    await view.getByLabel("Access token").fill(reader);
    await view.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(view).toHaveURL(path);
    await expect(view.getByRole("button", { name: "Schemas", exact: true })).toBeHidden();
    expect((await request.get(api, { headers: auth(reader) })).status()).toBe(403);
  } finally {
    await observer.close();
  }

  await cli("board", "archive", slug);
  await expect(cli("schemas", "register", slug, example)).rejects.toMatchObject({
    stderr: expect.stringContaining("Board archived"),
  });
  const { stdout: archived } = await cli("schemas", "list", slug, "board/ui-bug@1");
  expect(JSON.parse(archived).schemas.map(schema => schema.id)).toEqual(["board/ui-bug@2"]);
});
