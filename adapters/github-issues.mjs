export function githubIssuePost(event, data, { repository }) {
  const slug = repository.toLowerCase();
  if (event !== "issues" || data?.action !== "opened" ||
      typeof data.repository?.full_name !== "string" || data.repository.full_name.toLowerCase() !== slug) return null;

  const { number, title } = data.issue ?? {};
  if (!Number.isSafeInteger(number) || number < 1 || typeof title !== "string" || !title.trim()) {
    throw new TypeError("Invalid GitHub issue.");
  }
  return {
    payload: {
      schema: "board/github-issue-triage@1",
      kind: "work", action: "issue-triage", repository: slug, issue: number,
      task: `${slug}#${number}`, title, url: `https://github.com/${slug}/issues/${number}`,
    },
    key: `github-issue-opened:${slug}:${number}`,
  };
}
