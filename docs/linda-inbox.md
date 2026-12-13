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

## Rehearse a lost reply

Try this from a checkout with Node.js 24, Go and npm, or use a downloaded Linda binary in the second command.

```sh
make standalone-linda
node examples/linda-rehearsal.mjs dist/whiteboard-linda
```

The rehearsal uses a temporary local board, fresh credentials, a sample report and its own coordinator database. Keep the terminal open and its output private. It waits for you to make each decision.

1. Open the printed **Private inbox** link. Accept responsibility for the regional report. Select **Delegate review** and enter instructions for checking the total.
2. Copy the one-shot link and open it in a second tab. Download the report. Check that 12 plus 18 equals 30 and confirm the review.
3. Watch the terminal. The agent requests a handoff. After the board commits it, the rehearsal exits the coordinator before it can save the reply. It restarts the coordinator on the same database and port.
4. Refresh the original inbox. Under **Uncertain**, open board Activity and paste the temporary read-only board token from the terminal. Find the handoff and check its source against the printed acceptance ID.
5. Return to the inbox and select **Retry**. The coordinator sends the saved request with its original key. The rehearsal checks the recovered ID and counts handoffs in Activity. Expect `Recovered exactly one handoff`.

You can also decline and reassign, or escalate and resume from the operator queue. A request for changes or a Stop ends this exercise. Stopping after the interruption leaves the committed handoff in place until cleanup. Completion or Ctrl+C shuts down the temporary services and deletes their files. Downloaded copies in your browser remain on your machine.
