export function isPullRequestNumber(number) {
  return /^[1-9]\d{0,9}$/.test(number ?? "");
}

export function isCommitSHA(value) {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

export function reviewPost(repository, number, base, head) {
  if (!isPullRequestNumber(number)) throw new TypeError("Provide a pull request number.");
  if (!isCommitSHA(base) || !isCommitSHA(head)) throw new TypeError("Provide full base and head commit IDs.");
  return {
    payload: {
      kind: "work", action: "pr-review", repository, task: `${repository}#${number}`,
      title: `Review ${repository} #${number}`, number: String(number), base, head,
    },
    key: `pr-review:${repository}:${number}:${base}:${head}`,
  };
}

export function githubReviewPost(event, data, { repository, reviewer }) {
  if (event !== "pull_request" || data?.action !== "review_requested" ||
      data.repository?.full_name !== repository || data.requested_reviewer?.login !== reviewer) return null;
  const { number, pull_request: pr } = data;
  if (pr?.draft === true) return null;
  if (pr?.draft !== false || !Number.isSafeInteger(number)) throw new TypeError("Invalid pull request event.");
  return reviewPost(repository, number, pr.base?.sha, pr.head?.sha);
}
