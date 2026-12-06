# Queue Linear issues for triage

[Linear's Issue webhook](https://linear.app/developers/webhooks) sends issue create and update events. The example queues a job for one team when an issue is created with the configured label or when the label is added. Unrelated edits and label removals leave the queue alone. The job includes the issue identifier, title, and link. The description stays in Linear.

```sh
whiteboard schemas register demo examples/schemas/linear-issue-triage.json
whiteboard access issue demo "Linear triage" post
```

With Node.js 22 or later, set `BOARD_URL` to the board API URL and `BOARD_TOKEN` to the issued token. Set `LINEAR_TEAM_ID` and `LINEAR_LABEL_ID` to the UUIDs of the team and triage label, and `LINEAR_WEBHOOK_SECRET` to the webhook's signing secret.

```sh
node examples/linear-listener.mjs
```

Publish `http://127.0.0.1:8768/linear` through an HTTPS proxy or tunnel and configure an **Issue** webhook for that team. The listener verifies the signature and the signed timestamp. It acknowledges a matching delivery after Whiteboard confirms the job. Redelivery uses the issue revision to reuse its job key.

A worker can Take with the pattern `{"schema":"board/linear-issue-triage@1","kind":"work"}` and reference the taken entry with `sourceEntryId` when posting its result.
