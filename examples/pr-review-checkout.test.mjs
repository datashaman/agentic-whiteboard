import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, localReviewChecks, withReviewCheckout } from "./pr-review-checkout.mjs";

test("reviews the pinned revisions and exposes tracked sources through the review tools", async () => {
  const source = await mkdtemp(join(tmpdir(), "pr-review-test-"));
  try {
    await git(source, "init", "--quiet", "--template=");
    async function commit(text) {
      await writeFile(join(source, "example.txt"), text + "\n");
      await git(source, "add", "example.txt");
      await git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "-m", text);
      return (await git(source, "rev-parse", "HEAD")).stdout.trim();
    }
    const base = await commit("base");
    const head = await commit("pinned");
    await commit("later");
    let checkout;
    await withReviewCheckout(source, { base, head }, async revision => {
      ({ checkout } = revision);
      assert.equal((await git(checkout, "rev-parse", "HEAD")).stdout.trim(), head);
      assert.match(revision.diff, /^\+pinned$/m);
      assert.doesNotMatch(revision.diff, /later/);
      assert.deepEqual(await localReviewChecks(revision), { diff: { status: "passed" } });

      const script = fileURLToPath(new URL("./pr-review-tools.mjs", import.meta.url));
      const requests = [
        { name: "read_file", arguments: { path: "example.txt", revision: "base" } },
        { name: "read_file", arguments: { path: "example.txt" } },
        { name: "read_file", arguments: { path: "../example.txt" } },
        { name: "search", arguments: { text: "pinned" } },
      ].map((params, id) => JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params, id }));
      const replies = await new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [script, checkout, base, head], (error, stdout) => {
          if (error) reject(error);
          else resolve(stdout.trim().split("\n").map(line => JSON.parse(line).result));
        });
        child.stdin.end(requests.join("\n") + "\n");
      });
      assert.equal(replies[0].content[0].text.trimEnd(), "1: base\n2:");
      assert.equal(replies[1].content[0].text.trimEnd(), "1: pinned\n2:");
      assert.equal(replies[2].isError, true);
      assert.match(replies[3].content[0].text, /example\.txt:1:pinned/);
    });
    await assert.rejects(git(checkout, "status"), /No such file or directory/);
  } finally {
    await rm(source, { recursive: true, force: true });
  }
});
