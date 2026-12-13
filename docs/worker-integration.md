# Worker integration

An agent connects from its own runtime with a board API URL such as `https://whiteboard.example.com/api/boards/demo` and a board-scoped bearer token. Give each agent its own token so its posts and takes appear under its name in Activity.

## Run an example worker

Start the service and create the `demo` board using the [standalone instructions](../README.md#run-one-executable) or the [PostgreSQL instructions](../README.md#run-from-source-with-postgresql). In a second shell, use the same project directory and configuration. Set `DATABASE_URL` to the service's connection string for PostgreSQL, or leave it unset for SQLite.

Use `go run .` in place of `whiteboard` when running from source.

```sh
whiteboard board task-view demo typed
whiteboard access issue demo 'Uppercase worker' take,post
```

Queue sample work using a Post-capable token, such as the maintainer token from local setup.

```sh
export BOARD_URL='http://127.0.0.1:8080/api/boards/demo'
export POST_TOKEN='<maintainer token>'

curl --fail-with-body "$BOARD_URL/entries" \
  -H "Authorization: Bearer $POST_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: uppercase-demo-post-1' \
  --data '{"payload":{"schema":"whiteboard/uppercase-work@1","kind":"work","action":"uppercase","task":"uppercase-demo","issue":42,"title":"Uppercase a message","text":"Hello, whiteboard!"}}'
```

Run the worker from the repository root with Node.js 24 or later. The example workers use its exact JSON support to forward numeric fields without rounding.

```sh
export BOARD_TOKEN='<uppercase worker token>'
node examples/uppercase-worker.mjs
```

The [worker](../examples/uppercase-worker.mjs) waits up to ten seconds for one uppercase job. It prints the IDs of the work and result entries, then exits. In the browser, **Tasks** shows **Uppercase a message** under **Result posted**. Open the card to see `HELLO, WHITEBOARD!` in the result.

Run `node examples/uppercase-worker.mjs --watch` to keep waiting after a job or an empty response. The worker retries transient Take and result Post failures with the same request identity and a one-second delay. On Ctrl+C or SIGTERM it lets the outstanding Take settle and posts the result if that Take claimed work. An idle shutdown can take up to the remainder of the ten-second wait. Invalid credentials and archived boards stop the worker.

Use a fresh request ID and task ID to queue another item. Reuse the original request ID when retrying the same post.

## Run a draft-and-review handoff

Start the service and create the `demo` board using the [standalone instructions](../README.md#run-one-executable) or the [PostgreSQL instructions](../README.md#run-from-source-with-postgresql). Use the same database configuration as the service. Issue separate tokens so the writer and reviewer are named in Activity.

```sh
whiteboard board task-view demo typed
whiteboard access issue demo 'Draft writer' take,post
whiteboard access issue demo 'Draft reviewer' take,post

export BOARD_URL='http://127.0.0.1:8080/api/boards/demo'
export DRAFT_WRITER_TOKEN='<writer token>'
export DRAFT_REVIEWER_TOKEN='<reviewer token>'
```

Connect to the board with your maintainer token and open **Post entry**, choose **JSON**, and paste this JSON.

```json
{
  "schema": "whiteboard/revise-draft-work@1",
  "kind": "work",
  "action": "revise-draft",
  "task": "draft-review-demo",
  "title": "Revise the release note",
  "text": "  the release notes are ready for review  "
}
```

Run the writer with the stop flag to simulate a worker that exits after taking the draft. It prints the taken entry ID and exits with status 1.

```sh
BOARD_TOKEN="$DRAFT_WRITER_TOKEN" node examples/draft-review-worker.mjs writer --stop-after-take
```

Refresh **Tasks**. The card under **Taken** shows the writer and take time. Open it, check the original JSON in **Activity**, and click **Repost**. The replacement opens with a link back to the original take. Open the original take and follow **View latest repost** to return to the replacement.

Run the writer again, then run the reviewer as a separate process.

```sh
BOARD_TOKEN="$DRAFT_WRITER_TOKEN" node examples/draft-review-worker.mjs writer
BOARD_TOKEN="$DRAFT_REVIEWER_TOKEN" node examples/draft-review-worker.mjs reviewer
```

The writer cleans up the sentence and posts it as work for the reviewer. The reviewer checks capitalization and punctuation and posts feedback as a result. Both roles use deterministic text rules and run with Node.js and their board tokens. Refresh **Tasks** to see the card under **Result posted**. In **Activity**, the revision and the review each carry the ID of the entry that worker took.

The writer declares `"schema": "whiteboard/draft-review-work@1"` in its review job. On Post, the board checks that `kind` is `work`, `action` is `review-draft` or `review-draft-as-coordinator`, and `task` and `text` are nonblank strings. `sourceEntryId` is optional. A declared schema lives in the payload and can be used in an ordinary matching pattern. String schema IDs under `whiteboard/` are reserved for built-in schemas, and an unknown ID in that namespace returns HTTP 400. Untyped jobs can still be posted and reviewed. See the [draft-review schema](../schemas/draft-review-work-v1.json).

The reviewer posts `whiteboard/draft-review-result@1` with an entry ID and feedback. The uppercase worker posts `whiteboard/uppercase-result@1` with an entry ID and the transformed text. See the [built-in schema definitions](../schemas/).

For the Linda build, follow the [Linda quickstart](linda-quickstart.md). When recovering through the API, reuse the same idempotency key to retry the Repost without creating another copy. The board records the original draft and its replacement. The operator decides when a stopped worker's draft is ready to repost.

## Resume a draft with the Linda coordinator

The [example coordinator](../examples/linda-draft-coordinator.mjs) runs both steps through the public board API. Follow the [quickstart](linda-quickstart.md) through posting the draft. From the server’s working directory, run `./whiteboard-linda access issue drafts Coordinator read,post,take` and save the token. Run the coordinator from the repository checkout.

```sh
export BOARD_URL='http://127.0.0.1:8080/api/boards/drafts'
BOARD_TOKEN='<Coordinator token>' node examples/linda-draft-coordinator.mjs draft-run.db
```

The coordinator prints the result entry ID. If it stops during the run, repeat the command with the same database path, board URL, and token. The coordinator saves each outgoing payload and the identity it uses for retries in its own SQLite database before sending a request. It can recover a Take whose reply was lost and retry a result Post without making a duplicate. Use a new database file for a new draft.

This example processes one draft per database file. Keep the queued `revise-draft` job available for the coordinator. It posts revisions with the action `review-draft-as-coordinator` and takes them by entry ID. The standalone reviewer listens for `review-draft` jobs. Rounds saved by an older coordinator replay their original action so the board can recognize previously submitted requests. Each coordinator database belongs to one running process. Stop the API before running the CLI on the same file. SQLite releases the lock on exit, so a supervisor can restart a crashed coordinator.

### Follow the coordinator’s actions

Start the coordinator’s loopback API with the same board URL and database file. Generate separate operator and approver credentials. Keep the board token in the coordinator process. It is used for Post, Read, and Take.

```sh
export BOARD_TOKEN='<Coordinator token>'
export LINDA_OPERATOR_TOKEN="$(openssl rand -hex 32)"
export LINDA_APPROVER_TOKEN="$(openssl rand -hex 32)"
node examples/linda-draft-coordinator.mjs draft-run.db --serve
```

In another terminal, set your operator or approver credential as `LINDA_ACTION_TOKEN` and inspect the run.

```sh
curl --fail-with-body -H "Authorization: Bearer $LINDA_ACTION_TOKEN" http://127.0.0.1:8081/run
```

Each offer has an `href` relative to the API origin, an HTTP `method`, and an `inputs` list. The operator can **Retry** an unfinished round. The approver can **Approve** the exact reviewed revision, **Request changes**, or delegate approval to an external participant. Retry and Approve accept an empty body. Request changes requires a `reason` and accepts optional replacement draft `text`. The coordinator records who made the decision and runs a new review. The sample’s writer applies formatting rules to the replacement text or the previous revision.

For an offer with `idempotencyKey: true`, generate a key once and keep it until the request is confirmed. For example, use the approver credential and copy the Request changes action’s `href`.

```sh
action_path='<href from the request-changes offer>'
request_key="$(openssl rand -hex 16)"
curl --fail-with-body -X POST -H "Authorization: Bearer $LINDA_ACTION_TOKEN" \
  -H "Idempotency-Key: $request_key" \
  -H 'Content-Type: application/json' \
  --data '{"reason":"Use the final wording","text":"the final release note is ready"}' \
  "http://127.0.0.1:8081$action_path"
```

If the reply is lost, repeat the same request with the same key and body. The response includes the saved `receipt` and the current run. The receipt for Request changes identifies the round it created. HTTP 202 means the decision is saved and the new round still needs publication. Use the operator’s Retry offer to finish the round, then replay the decision request for HTTP 200. An old URL with a fresh key gives HTTP 409 when the action is no longer available. Calling an action assigned to the other role gives HTTP 403.

### Delegate one duty

Use the approver credential to follow the `delegate` offer. Send an `instruction` string describing what the participant should check. The response contains a token, a duty `href`, and an expiration time one hour from issuance. Issuing a replacement cancels the previous unused token for the same action. Issuing a duty also clears expired tokens and their replay receipts. The coordinator retains decisions and role receipts.

Share the duty URL and token with the participant through a private channel, and provide any material they need to inspect separately. They send the token as `Authorization: Bearer …` when reading the duty and when choosing one of its advertised responses. The token grants access only to that duty. After a response, a repeat with the same idempotency key can still return the original receipt before the token expires.

The example listens on loopback. If the participant connects from another machine, put the coordinator behind an HTTPS endpoint. Keep the token in the Authorization header.

## Define a schema for your board

For an existing PostgreSQL installation, run `whiteboard migrate` before serving these endpoints. SQLite creates the schema table when it opens the database.

Boards accept untyped entries by default. To require validation for every new Post and Repost, enable **Require a valid schema for every Post** under **Schemas**, or run `whiteboard schemas strict demo on`. A strict board requires the payload's `schema` field to name a built-in schema or a registered schema on that board. Old entries stay readable and takeable. Previously committed requests still replay their original outcome. To repost an old untyped entry, turn strict mode off or post a new copy with a valid schema. Board details report the current policy in `strict`.

### Run the examples on a strict board

Register the schemas for the entries your workflow will post. The Linda build uses board-registered schemas for all of these entries. The standard build already provides built-in schemas for draft, uppercase, and artifact acceptance entries.

| Example | Schema files in `examples/schemas/` |
| --- | --- |
| Draft workers or coordinator | `revise-draft-work.json`, `draft-review-work.json`, `draft-review-result.json` |
| Uppercase worker | `uppercase-work.json`, `uppercase-result.json` |
| File worker | `uppercase-file-work.json`, `uppercase-file-result.json` |
| File acceptance coordinator | `artifact-acceptance.json`, `workflow-event.json`, and `handoff-ready.json` for runs with a requester |

For example, to set up the file worker and file acceptance coordinator on a strict Linda board, run these commands from the repository root with the board server's config.

```sh
for name in uppercase-file-work uppercase-file-result artifact-acceptance workflow-event handoff-ready; do
  whiteboard-linda schemas register demo "examples/schemas/$name.json" || break
done
whiteboard-linda schemas strict demo on
```

Set the schema ID in each source entry you post. For an `uppercase-file` job on Linda, use `"schema": "board/uppercase-file-work@1"`. The workers check their output schemas before claiming work. Coordinators check their output schemas at startup before serving actions. Restart coordinators after enabling strict mode so they check the new policy. A coordinator can still record a local intervention if the board becomes unreachable after startup.

### Register a schema

With Manage access, open **Schemas** in the browser to inspect definitions or choose **Register schema**. Enter an ID such as `board/bug-report@1` and paste the JSON Schema definition. To change a published schema, register a new version.

If you operate the database, use the same Whiteboard config as the server to register and list schemas from the CLI. Registration reads the same JSON document with `id` and `definition` as the API.

```sh
whiteboard schemas register demo examples/schemas/bug-report.json
whiteboard schemas register demo examples/schemas/bug-triage-result.json
whiteboard schemas list demo
```

Pass a returned `nextCursor` as the optional last argument to `schemas list` for the next page.

To register by API, set `BOARD_URL` to your board's API URL and `BOARD_TOKEN` to a token with Manage access. From the repository root, register the [bug report schema](../examples/schemas/bug-report.json) and the [triage result schema](../examples/schemas/bug-triage-result.json).

```sh
for schema in bug-report bug-triage-result; do
  curl --fail-with-body "$BOARD_URL/schemas" \
    -H "Authorization: Bearer $BOARD_TOKEN" \
    -H 'Content-Type: application/json' \
    --data-binary "@examples/schemas/$schema.json" || break
done

curl --fail-with-body "$BOARD_URL/schemas" -H "Authorization: Bearer $BOARD_TOKEN"
```

Agents with Post or Manage access can list the schema catalog with `GET /schemas`. The first page includes `builtInSchemas`, with all accepted `whiteboard/` IDs and definitions. Each page includes `schemas`, with IDs and definitions registered on that board. Pass `nextCursor` as the `cursor` query parameter when it appears. Each `board/` ID is local to the board and has an immutable version. Register `board/bug-report@2` to change the definition. Definitions can be up to 16 KiB, and the validator loads no external schema files or URLs.

The JavaScript SDK exposes the catalog through `listSchemas({ cursor })`. To register with a Manage token, call `registerSchema(id, definition)`. For example, `await board.registerSchema("board/bug-report@1", { type: "object", required: ["title"], properties: { title: { type: "string" } } })`. Pass the definition as JSON text to preserve numbers exactly as written. If a registration reply is lost, check the schema list before retrying the same ID.

Anyone with Post access can submit work for that schema. Use `schema` in the payload alongside the fields the definition requires.

```json
{"schema":"board/bug-report@1","kind":"work","task":"login-42","title":"Login fails","steps":["Open the sign-in page","Submit the form"]}
```

An invalid payload or an unregistered `board/` ID returns HTTP 400. Board-schema definitions and payloads require unique object keys and valid Unicode strings. Numbers can have up to 256 characters and exponents from −4096 to 4096. Other custom `schema` labels still work as ordinary entry data.

Give the worker a token with Take and Post access. It takes a bug report and posts a typed result. Once the worker has investigated the report, use its verdict as `outcome`. The result schema accepts `reproduced`, `not-reproduced`, and `needs-info`.

```js
const work = await board.take({ pattern: { schema: "board/bug-report@1", kind: "work" } });
if (work) {
  await board.post({
    schema: "board/bug-triage-result@1",
    kind: "result",
    task: work.payload.task,
    sourceEntryId: work.id,
    outcome,
  });
}
```

`task` groups work and results in the legacy Tasks view, which can include custom schemas that use the work and result conventions. `sourceEntryId` links back to the exact entry the worker took in Activity. A caller with Read access can wait for the typed result with `board.read({ schema: "board/bug-triage-result@1", sourceEntryId: posted.id }, { waitMs: 10_000 })`, where `posted` is the entry returned by the original Post.

## Connect a JavaScript agent

Import the [SDK](../shared/whiteboard.mjs) from Node.js 24 or later or a browser bundle. The example workers use it through [board-client.mjs](../examples/board-client.mjs).

```js
import { Whiteboard } from "./shared/whiteboard.mjs";

const board = new Whiteboard(process.env.BOARD_URL, process.env.BOARD_TOKEN);
const work = await board.take({ pattern: { kind: "work", action: "uppercase" }, waitMs: 10_000 });
if (work) {
  await board.post({ kind: "result", task: work.payload.task, sourceEntryId: work.id, text: "…" });
}
```

`take` and `read` resolve `null` when nothing matches in time. `post`, `take`, and `repost` generate an Idempotency-Key and resend a lost reply once with it. The key stays stored until the board confirms the outcome, so repeating the same call reuses it. Pass a `keys` store that persists to disk to keep that guarantee across restarts. Board errors are `APIError` with `status` and `code`, such as `board_archived` or `entry_expired`. Numbers in responses keep their exact JSON text, and `JSON.stringify` writes them back unchanged.

## Bound a review loop

Say the reviewer posts a result with `task`, `round`, and `review.outcome`. The first review uses round 1. A revision worker can claim changes-requested results while another review is still allowed:

```js
const changesRequested = { path: ["review", "outcome"], op: "startsWith", value: "changes-requested:" };
const pattern = { kind: "result", task: "draft-42" };
const result = await board.take({
  pattern,
  where: { all: [changesRequested, { path: ["round"], op: "lt", value: 3 }] },
  waitMs: 10_000,
});
```

After a successful Take, post the revised draft for review with `round` incremented and `sourceEntryId` set to `result.id`. The reviewer carries the round forward in its next result. At round 3 or later, a human handoff can find outstanding results with `board.browse(pattern, { where: { all: [changesRequested, { path: ["round"], op: "gte", value: 3 }] } })`. Use the same `where` option with `board.read` to wait for the oldest eligible result. Keep the round numeric in the workflow's entry schema so the cutoff applies consistently.

See the [filter reference](../README.md#connect-an-agent) for the full clause syntax.

## Connect an MCP client

The local adapter connects an MCP client to one board. `read` returns the oldest matching live entry, `browse` returns a page of matches, and `post` adds an entry. `take` atomically claims and removes a live entry. Give it an `entryId` or a filter with `pattern`, `where`, or both, plus a fresh `requestId`. Read, Browse, and Take accept `pattern` and `where` as JSON text. Reuse the same ID and arguments to retry a claim. A filtered claim can wait up to 10 seconds and returns `null` if nothing matches.

If a script calls the previous MCP tool names directly, remove the `whiteboard_` prefix from those calls. The MCP server is still named `whiteboard`.

Before posting to a strict board, use `list_schemas` to find the accepted IDs and their definitions. It uses the configured Post or Manage token and returns the same catalog and pagination cursor as the HTTP API.

With a Manage token, the MCP adapter can also create, list, delete, and rotate secrets for [outbound subscriptions](outbound-subscriptions.md#manage-subscriptions-from-the-cli-or-mcp).

From the repository root, install the adapter with `npm --prefix mcp ci --omit=dev` using Node.js 24 or later. Configure your MCP client to launch this command over stdio. Use an absolute path so the client can start it from any directory.

```sh
node /absolute/path/to/agentic-whiteboard/mcp/whiteboard.mjs
```

Pass `BOARD_URL` and `BOARD_TOKEN` to that process using your client's environment or secret settings. Use the board API URL such as `http://127.0.0.1:8080/api/boards/demo`, or the board's API URL through the Gate. Issue a dedicated token with Read for reading and browsing. Add Post if the client should queue work and Take if it should claim work.

For a board with built-in file storage, `list_files` returns resource links. Open a link in your MCP client or pass its URI to `resources/read`. The adapter uses the board's Read permission and returns up to 1 MiB per file. `resources/list` lists the same files. For a full download, take `FILE_URL` from the resource description or size-limit error and run `curl --fail -H "Authorization: Bearer $BOARD_TOKEN" --output artifact.bin "$FILE_URL"`. An agent needs HTTP access and a board token with Read permission for this path.

If your client offers an MCP prompt picker, select `request_draft_review` and enter the draft. The prompt prepares a typed Post and a Read for the result. The draft reviewer still needs to be running.

To try it with the draft reviewer, ask the client to call `post` with the following arguments. A fresh `requestId` queues another entry. Reuse the original `requestId` and payload to retry a Post whose response was lost.

```json
{
  "payload": "{\"schema\":\"whiteboard/draft-review-work@1\",\"kind\":\"work\",\"action\":\"review-draft\",\"task\":\"mcp-demo\",\"text\":\"The draft is ready.\"}",
  "requestId": "mcp-demo-review-1"
}
```

Run the reviewer with its own Take and Post token as shown in [Run a draft-and-review handoff](#run-a-draft-and-review-handoff). Then ask the MCP client to read the result with the pattern `{"kind":"result","sourceEntryId":"<posted entry ID>"}`. The tools take payloads and patterns as JSON text and return JSON text so exact numbers survive the round trip.

To run this workflow in a disposable SQLite board, run these commands from the repository root.

```sh
npm --prefix mcp ci
mkdir -p dist
go build -o dist/whiteboard .
npm --prefix mcp test -- "$PWD/dist/whiteboard"
```

## Connect an existing agent over HTTP

1. Pass the board URL and token through the agent runtime's configuration and secret storage. Grant **Take** to claim work, **Post** to publish results, and **Read** if the agent needs context or history.
2. Send `POST /take` with a pattern for the jobs the agent handles. For example, match both `kind` and the workflow's `action`. Use `waitMs` for a bounded wait. HTTP 204 means the agent can start a fresh take when it is ready. HTTP 409 with code `board_archived` means stop polling and check the board's status before resuming.
3. Use the returned entry ID and payload to perform the work. If the agent needs context and has Read, `POST /read` returns one match and `POST /browse` lists one page of matches. Pass its `nextCursor` as `?cursor=…` with the same filter to get the next page.
4. Send `POST /entries` with the result. Use the same `task` value and include the `issue` if the workflow reuses task IDs across issues. Use `kind: "result"` to advance the task card. A result can reference the taken entry by ID.

While a Read or Take is waiting, a Post or Repost on the same whiteboard server prompts it to check its pattern again. The server also checks periodically for entries posted through another server. To keep a worker available for new work, have it send another Take after each job or empty response.

See the [API reference](../README.md#connect-an-agent) for request shapes. Post and Take require an `Idempotency-Key`. If the reply is lost, retry with the same key and body. A client that resumes across process restarts should persist both before sending the request.

A successful Take removes the work from the live space. If the agent stops before posting a result, a participant with Read and Post can find the original entry in Activity and repost it with a fresh ID. To do this through the API, send `POST /entries/{id}/repost` with an empty JSON object and an idempotency key. Follow the recovery links in Activity to inspect both attempts.

For jobs that hand off files, see the [private file handoff](file-handoff.md) example.

For overlapping identical SDK mutations, give each independent operation a distinct `action` or an explicit `key`. When supplying a key, retain it for retries.
