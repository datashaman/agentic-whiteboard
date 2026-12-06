import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";

test("a manager configures a shared Entries view and a reader can follow the underlying records", async ({ page, request, browser }) => {
  const slug = process.env.WHITEBOARD_E2E_BOARD + "-entry-view";
  const path = "/boards/" + slug;
  const cli = (...args) => promisify(execFile)(process.env.WHITEBOARD_E2E_EXECUTABLE, args, { cwd: process.env.WHITEBOARD_E2E_WORKDIR });
  await cli("board", "create", slug, "Intake board");
  const { token: manager } = JSON.parse((await cli("access", "issue", slug, "Manager", "manage")).stdout);
  const { token: writer } = JSON.parse((await cli("access", "issue", slug, "Writer", "post")).stdout);
  const { token: reader } = JSON.parse((await cli("access", "issue", slug, "Reader", "read")).stdout);
  const connect = async (tab, url, token) => {
    await tab.goto(url);
    await tab.getByLabel("Access token").fill(token);
    await tab.getByRole("button", { name: "Connect", exact: true }).click();
  };
  const post = async (key, payload) => {
    const response = await request.post("/api" + path + "/entries", {
      headers: { Authorization: "Bearer " + writer, "Idempotency-Key": key }, data: { payload },
    });
    await expect(response).toBeOK();
    return response.json();
  };
  const work = await post("work", {
    schema: "whiteboard/uppercase-file-work@1", kind: "work", action: "uppercase-file",
    task: "Transcript 42", title: "Transcribe interview", document: { transcript: "https://files.example.test/raw.txt" },
  });
  const reply = await post("reply", {
    schema: "whiteboard/uppercase-file-result@1", kind: "result", task: "Transcript 42", sourceEntryId: work.id,
    report: { uri: "https://files.example.test/result.txt" },
  });
  const crossGroup = await post("cross-group", {
    schema: "whiteboard/uppercase-file-result@1", kind: "result", task: "Other transcript", sourceEntryId: work.id,
    report: { uri: "https://files.example.test/other.txt" },
  });
  await post("legacy", { title: "Older entry" });

  await connect(page, path + "/schemas", manager);
  await page.getByRole("button", { name: "Configure Entries view" }).click();
  const editor = page.getByLabel("View JSON");
  const save = page.getByRole("button", { name: "Save view" });
  await expect(editor).toHaveValue("null");
  await editor.fill(JSON.stringify({ name: "Broken", rules: { "board/missing@1": {} } }));
  await save.click();
  await expect(page.getByText("unknown view schema: board/missing@1")).toBeVisible();
  await editor.fill(JSON.stringify({
    name: "Transcript intake", columns: ["Stage", "Artifact"], rules: {
      "whiteboard/uppercase-file-work@1": { title: "/title", groupBy: ["/task"], cells: { Stage: { text: "Requested" } } },
      "whiteboard/uppercase-file-result@1": { groupBy: ["/task"], cells: { Stage: { text: "Finished" }, Artifact: { path: "/report/uri" } } },
    },
  }));
  await save.click();
  await expect(page.getByRole("dialog", { name: "Configure Entries view" })).toBeHidden();

  const observer = await browser.newContext();
  try {
    const view = await observer.newPage();
    await connect(view, path, reader);
    await expect(view.getByRole("heading", { name: "Transcript intake" })).toBeVisible();
    const group = view.getByRole("region", { name: "Transcript 42" });
    await expect(group.getByText("Transcribe interview")).toBeVisible();
    await expect(group.getByText("https://files.example.test/result.txt")).toBeVisible();
    await expect(view.getByText("Older entry")).toBeVisible();
    await expect(group.getByText("Entry " + reply.id, { exact: true })).toBeVisible();
    await view.getByRole("region", { name: "Other transcript" }).getByText("Entry " + crossGroup.id, { exact: true }).click();
    await view.getByRole("link", { name: "View source work (entry " + work.id + ")" }).click();
    await expect(view).toHaveURL(url => url.searchParams.get("entry") === work.id);
    await expect(view.getByRole("region", { name: "Activity" }).getByText("Transcribe interview", { exact: true })).toBeVisible();
  } finally {
    await observer.close();
  }
});
