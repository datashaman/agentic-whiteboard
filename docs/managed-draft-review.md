# Run a managed draft review

This workflow gives a draft one run URL from submission through approval. A writer revises it, a reviewer posts feedback, and a board manager approves the exact revised text or sends the run back to the writer. The [versioned definition](../workflows/draft-review-v1.json) declares the input and output schemas, step order, approval branches, and terminal state. Install it per board to enable the Runs view.

## Set up a board and two workers

Use a new directory for a standalone board. Run `whiteboard migrate` first if you use PostgreSQL.

```sh
whiteboard board create drafts "Draft reviews"
whiteboard workflow install drafts draft-review@1
whiteboard access issue drafts Editor read,post,manage
whiteboard access issue drafts Writer take,post
whiteboard access issue drafts Reviewer take,post
whiteboard serve
```

Save each token when issued. Open `http://127.0.0.1:8080/boards/drafts/runs` and connect with the Editor token. Select **New draft**, give it a title, and paste some text. The run URL stays the same through retries and revisions.

From the repository checkout, run the writer and reviewer in separate terminals with Node.js 22 or later. Set each terminal’s `BOARD_TOKEN` to the corresponding token.

```sh
export BOARD_URL=http://127.0.0.1:8080/api/boards/drafts
node examples/managed-draft-worker.mjs draft
```

```sh
export BOARD_URL=http://127.0.0.1:8080/api/boards/drafts
node examples/managed-draft-worker.mjs review
```

The example workers format text and check capitalization and punctuation. Your own worker can call a model or use other tools. When the run reaches **Awaiting approval**, read the feedback and preview or download the revised draft. **Approve draft** records the decision against that review and its stored draft. **Request changes** sends notes and an optional replacement draft to the writer. The formatting example needs a replacement draft for changes beyond formatting.

## Recover a stopped reviewer

Stop the continuously running examples and submit a new draft. Run the writer with `draft --once`, then run `review --stop-after-claim` to simulate a reviewer exiting after it accepts work. The run shows the claim. When its 15-second lease expires, a different reviewer with its own Take and Post token can run `review --once` and finish the same step. Both attempts appear on the run. Completion from the expired attempt returns `409 claim_expired`.

Each step gets two automatic attempts. After both leases expire, the run needs attention and a Manage token can select **Retry step** to grant two more. The sample supports up to 100 recorded attempts per run. Archiving pauses workflow writes. Lease time continues to elapse while a board is archived.

The database stores and returns the exact UTF-8 draft text for each completed writer attempt. Completion advances the run in the same transaction. A retry can repeat work that happens outside that transaction, so use stable operation identifiers for external side effects. The bundled workflow only revises and reviews text.

## Connect a worker

Use the usual board API URL and bearer token. Under that URL:

| Operation | Request | Permissions |
| --- | --- | --- |
| Discover the installed definition | `GET /workflow` | Any board permission |
| Submit a draft | `POST /runs` with `id` (UUID), `title`, and `text` | Post |
| List runs | `GET /runs`, with optional `before` from the previous page’s `next` | Read or Manage |
| Inspect the run | `GET /runs/{id}` | Read or Manage |
| Find ready work | `GET /runs/next?step=draft` or `step=review` | Take |
| Claim a step | `POST /runs/{id}/claim` with `step` and a new `attempt` UUID | Take and Post |
| Renew a claim | `POST /runs/{id}/renew` with `attempt` | Take |
| Complete a step | `POST /runs/{id}/complete` with `attempt` and string `output` | Take and Post |
| Make a decision | `POST /runs/{id}/decision` with the current review `attempt` and `action` of `approve` or `request-changes`. Changes require `reason` and accept optional `text`. | Manage |
| Retry a blocked step | `POST /runs/{id}/retry` with the last expired `attempt` | Manage |
| Download a draft | `GET /runs/{id}/artifacts/{attempt}` with a completed writer attempt ID | Read or Manage |

The run detail includes `decisionActions` for the caller. Each action includes the decision name, the current review attempt ID, and an `inputs` list marking required fields. Approval has no inputs. Requesting changes needs a reason and accepts an optional replacement draft. Send the advertised `action` and `attempt` to the decision endpoint along with any input values.

When the caller can retry a blocked run, the detail includes `retryAction` with the action name, the expired attempt ID, and an empty `inputs` list. Send its `attempt` to the retry endpoint. The `retryable` flag describes the run's state and does not account for the caller's permissions or board archiving. The server rechecks availability when it receives either action.

Discovery returns HTTP 204 if no work is ready. Multiple workers can discover the same run and only one can claim it. A claim returns the draft text, any change notes, the lease deadline, and a suggested renewal interval. Time values are Unix milliseconds. Reuse the same run and attempt UUIDs and request bodies after a lost response. A successful completion with the same attempt and output can be replayed after the step advances. The worker token must match the claim.

The JavaScript SDK exposes `workflow()`, `startRun()`, `listRuns()`, `run()`, `nextRun()`, and `runAction()`. See the [example worker](../examples/managed-draft-worker.mjs) for claim, heartbeat, and completion calls. Ordinary Post, Read, Take, and Repost remain available for open-ended coordination on the same board.
