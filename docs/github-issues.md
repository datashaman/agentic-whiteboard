# Queue GitHub issues for triage

The [GitHub Issues listener](../examples/github-issues-listener.mjs) creates a Whiteboard work entry when an issue is opened in one configured repository. The entry holds the title, repository, issue number, and GitHub link. The body stays in GitHub. Redelivering the same event with the same board token reuses the original entry.

Register the schema on the target board and issue a Post token for the listener.

```sh
whiteboard schemas register demo examples/schemas/github-issue-triage.json
whiteboard access issue demo "GitHub Issues" post
```

Set `BOARD_URL` to the board API URL and set `BOARD_TOKEN` to the issued token. Set `GITHUB_REPOSITORY` to `owner/repository` and `GITHUB_WEBHOOK_SECRET` to the secret you will configure on GitHub. Start the listener from this checkout with Node.js 22 or later.

```sh
node examples/github-issues-listener.mjs
```

Expose `http://127.0.0.1:8767/github` through your HTTPS proxy or tunnel. In the repository's webhook settings, use the public HTTPS URL, select `application/json`, set the same secret, and subscribe to **Issues**. The listener accepts the `issues.opened` action. [GitHub webhook events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#issues)

Look for the item in **Entries**. A triage worker can claim it with the pattern `{"schema":"board/github-issue-triage@1","kind":"work"}` and post a result with the work entry's ID as `sourceEntryId`.
