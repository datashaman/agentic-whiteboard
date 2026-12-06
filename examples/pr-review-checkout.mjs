import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { promisify } from "node:util";
import { isCommitSHA } from "./github-review-event.mjs";

const exec = promisify(execFile);
const gitEnv = {
  PATH: env.PATH, HOME: env.HOME, GH_CONFIG_DIR: env.GH_CONFIG_DIR,
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
};
const maxOutput = 150_000;

export function git(checkout, ...args) {
  return exec("git", ["--no-pager", "-C", checkout, ...args], {
    env: gitEnv, timeout: 60_000, maxBuffer: maxOutput,
  });
}

export async function withReviewCheckout(remote, { base, head }, useCheckout) {
  if (!isCommitSHA(base) || !isCommitSHA(head)) throw new Error("Review needs full base and head commit IDs.");
  const checkout = await mkdtemp(join(tmpdir(), "whiteboard-review-"));
  try {
    await git(checkout, "init", "--quiet", "--template=");
    await git(checkout, "-c", "credential.helper=!gh auth git-credential", "fetch", "--quiet", "--no-tags", remote, base, head);
    await git(checkout, "checkout", "--quiet", "--detach", head);
    const mergeBase = (await git(checkout, "merge-base", base, head)).stdout.trim();
    const { stdout: diff } = await git(checkout, "diff", "--no-ext-diff", "--no-textconv", mergeBase, head, "--");
    if (!diff) throw new Error("The pinned commits have no changes to review.");
    return await useCheckout({ checkout, mergeBase, head, diff });
  } finally {
    await rm(checkout, { recursive: true, force: true });
  }
}

export async function localReviewChecks({ checkout, mergeBase, head }) {
  const checks = {};
  try {
    await git(checkout, "diff", "--check", mergeBase, head, "--");
    checks.diff = { status: "passed" };
  } catch (error) {
    checks.diff = { status: "failed", output: (error.stdout || "Unable to complete git diff --check").slice(0, 2000) };
  }

  const tracked = (await git(checkout, "ls-tree", "-r", "--name-only", head, "--", "shared", "examples")).stdout.split("\n");
  const files = ["shared/whiteboard.test.mjs", "examples/github-review-event.test.mjs"].filter(file => tracked.includes(file));
  if (!files.length) return checks;
  try {
    const { stdout } = await exec("bwrap", [
      "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-net", "--unshare-ipc",
      "--ro-bind", "/usr", "/usr", "--ro-bind", "/lib", "/lib", "--ro-bind", "/lib64", "/lib64",
      "--ro-bind", process.execPath, "/node", "--ro-bind", checkout, "/checkout", "--tmpfs", "/checkout/.git",
      "--tmpfs", "/tmp", "--dev", "/dev", "--proc", "/proc", "--chdir", "/checkout", "--clearenv",
      "--setenv", "HOME", "/tmp", "--setenv", "TMPDIR", "/tmp", "--", "/node", "--test", ...files,
    ], { timeout: 45_000, maxBuffer: 64_000 });
    checks.node = { status: "passed", files, output: stdout.slice(-1500) };
  } catch (error) {
    checks.node = {
      status: error.code === "ENOENT" || error.stderr?.startsWith("bwrap:") ? "unavailable" : "failed",
      files, output: (error.stderr || error.stdout || error.message).slice(-1500),
    };
  }
  return checks;
}
