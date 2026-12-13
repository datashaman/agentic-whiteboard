# Human duties and operator recovery

Use the local inbox to follow several running [file coordinators](file-handoff.md#run-an-agent-to-human-handoff) and [draft coordinators](worker-integration.md#follow-the-coordinators-actions). The coordinator owns each decision and its SQLite database. The inbox reads the current offers without opening any database or taking work from the board.

## Open a private inbox

Run the following in a trusted terminal with Node.js 24 and the coordinator credentials. Use one entry per coordinator. Each entry needs a unique name, an HTTPS origin or loopback HTTP origin, and at least one role token. Omit the operator field for an approver-only inbox, or omit the approver field for an operator-only inbox.

```sh
node examples/linda-inbox.mjs <<EOF_INBOX
[
  {
    "name": "Quarterly report",
    "url": "http://127.0.0.1:8082",
    "operator": "$LINDA_OPERATOR_TOKEN",
    "approver": "$LINDA_APPROVER_TOKEN"
  }
]
EOF_INBOX
```

Open the printed link on the same machine. Anyone with that link can exercise the configured inbox actions until the process exits. Keep the terminal output private. The page removes the secret from the address bar. Reopen the original link after a reload. Use **Refresh** to check for changes. Stop the inbox with Ctrl+C. Restart it to change credentials or coordinators.

## Respond to an agent

Use `node examples/linda-report-agent.mjs request 'Check the figures against the draft.'` in the configured agent terminal. A file coordinator with a pending request appears under **Human duties**.

- **Accept responsibility** records who will handle the request. Report confirmation remains a separate step.
- **Decline duty** leaves the request for reassignment. The coordinator keeps the optional reason private.
- **Delegate review** creates a one-hour link. Open it yourself to review the bytes or share it privately with one reviewer. A replacement invalidates the previous unused link. If delivery of the link is uncertain, issue a replacement explicitly. A remote reviewer needs a reachable HTTPS coordinator.
- **Escalate to operator** pauses the run and shares the reason. An operator must decide whether to resume or stop.

## Investigate a run

| Recovery | Evidence and next step |
| --- | --- |
| Stalled | Publication needs a retry, an invitation expired, or intervention records still need to reach Activity. Check the cause before retrying, ask an approver to reassign an expired invitation, or sync Activity. |
| Disputed | A reviewer declined, requested changes or raised a concern, or an operator paused work. Check the reason and use the available role actions. The agent supplies a revised report when changes are required. |
| Uncertain | A handoff started without a recorded reply. Check Activity for a handoff linked to the acceptance entry. Retry only through the coordinator so it reuses its saved request identity. A stopped run cannot send another handoff. |
| Unavailable | Check the coordinator process, URL and role token. Other coordinators remain accessible. |

The inbox shows explicit coordinator state. An ordinary Take does not tell the inbox when a worker should finish. A successful Stop cannot recall work already sent. If a reply is lost, refresh before deciding what to do. Closing the page never retries an action.
