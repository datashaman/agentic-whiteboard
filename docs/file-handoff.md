# Private file handoff

This example uses a private WebDAV directory to pass a text file through a whiteboard job. The entry carries a reference in its own JSON shape. Activity preserves that reference, and the filestore controls access to the bytes.

## Start a filestore

Use the [Compose stack](../README.md#run-with-docker-compose), or use an HTTPS WebDAV store with a writable worker login and a read-only reviewer login. To run [rclone WebDAV](https://rclone.org/commands/rclone_serve_webdav/) locally, use two listeners on the same directory with OpenSSL and `htpasswd`.

```sh
export FILE_DEMO_DIR="$(mktemp -d)"
printf 'Filestore demo directory %s\n' "$FILE_DEMO_DIR"
mkdir "$FILE_DEMO_DIR/files"
printf 'Hello from the private filestore.\n' > "$FILE_DEMO_DIR/files/transcript.txt"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$FILE_DEMO_DIR/key.pem" -out "$FILE_DEMO_DIR/cert.pem"
htpasswd -cB "$FILE_DEMO_DIR/worker" worker
htpasswd -cB "$FILE_DEMO_DIR/reviewer" reviewer
rclone serve webdav "$FILE_DEMO_DIR/files" \
  --addr 127.0.0.1:8443 --read-only --min-tls-version tls1.2 \
  --cert "$FILE_DEMO_DIR/cert.pem" --key "$FILE_DEMO_DIR/key.pem" \
  --htpasswd "$FILE_DEMO_DIR/reviewer" &
rclone serve webdav "$FILE_DEMO_DIR/files" \
  --addr 127.0.0.1:8444 --min-tls-version tls1.2 \
  --cert "$FILE_DEMO_DIR/cert.pem" --key "$FILE_DEMO_DIR/key.pem" \
  --htpasswd "$FILE_DEMO_DIR/worker"
```

The worker and curl commands below trust this local certificate explicitly. For opening the links in a browser, use a certificate trusted by that browser.

If using an existing store, upload your transcript there and substitute your file URL, store URL, and credentials in the following steps. Set `NODE_EXTRA_CA_CERTS` when the worker needs to trust your store's private certificate authority.

## Run the handoff

Start the whiteboard and create the `demo` board using the [standalone instructions](../README.md#run-one-executable) or the [PostgreSQL instructions](../README.md#run-from-source-with-postgresql). In a separate shell with the same database configuration, issue a Take/Post token for the worker and a Read token for a second board viewer.

Use `go run .` in place of `whiteboard` when running from source.

```sh
whiteboard access issue demo 'File worker' take,post
whiteboard access issue demo 'Board observer' read
```

Connect with the maintainer token and open **Post entry**, choose **JSON**, and paste this JSON. The names `document.transcript` and `report.uri` are how this example's worker understands a job.

```json
{
  "schema": "whiteboard/uppercase-file-work@1",
  "kind": "work",
  "action": "uppercase-file",
  "task": "transcript-demo",
  "title": "Uppercase a transcript",
  "document": {
    "transcript": "https://127.0.0.1:8443/transcript.txt"
  }
}
```

Set `FILE_DEMO_DIR` to the directory printed when starting the local filestore. Then run the [file worker](../examples/file-worker.mjs) from the repository root with Node.js 24 or later.

```sh
export BOARD_URL='http://127.0.0.1:8080/api/boards/demo'
export BOARD_TOKEN='<file worker board token>'
export FILE_STORE_URL='https://127.0.0.1:8443/'
export FILE_STORE_WRITE_URL='https://127.0.0.1:8444/'
export FILE_STORE_USER='worker'
export FILE_STORE_PASSWORD='<worker filestore password>'
export NODE_EXTRA_CA_CERTS="$FILE_DEMO_DIR/cert.pem"
node examples/file-worker.mjs
```

The worker takes one job and validates the transcript URL against `FILE_STORE_URL`. It reads the transcript and uploads the uppercase report using the same paths at `FILE_STORE_WRITE_URL`, then posts a report URL under `FILE_STORE_URL` for reviewers. The example accepts UTF-8 text up to 1 MiB. For a store that handles permissions on a single origin, omit `FILE_STORE_WRITE_URL`.

## Check visibility

Refresh **Activity** and expand **Uppercase file result**. Both the maintainer and the board observer can see the same report URL with their own board tokens. Open the link using the reviewer filestore login. A separate browser profile with board access will get the filestore's sign-in prompt.

You can also copy `report.uri` into `REPORT_URL` and verify both outcomes from the terminal. The first request prompts for the reviewer password and returns the uppercase text. The second returns HTTP 401.

```sh
curl --fail-with-body --cacert "$FILE_DEMO_DIR/cert.pem" --user reviewer "$REPORT_URL"
curl --silent --output /dev/null --write-out '%{http_code}\n' \
  --cacert "$FILE_DEMO_DIR/cert.pem" "$REPORT_URL"
```

Keep passwords in the client runtime. Put stable file references in the board payload, and retain each referenced version for the time you expect to recover work from Activity. If a worker stops mid-job, check Activity for a result before reposting the original work.

If the Compose filestore certificate expires, run `docker compose restart files`, wait for `docker compose up -d --wait files` to succeed, then run `docker compose restart files-write`. The first listener renews the certificate and the second reloads it. Copy the new certificate and trust it in each reviewer client. The files volume keeps the transcript and reports.

## Recover a reviewed artifact

Start with the [draft-and-review handoff](worker-integration.md#run-a-draft-and-review-handoff). If the writer stops just after Take, inspect its claim in Activity and check for a linked revision before reposting. The replacement gets a new ID. From a later output, follow **View source work** to its claim. If that claim was a repost, **View original take** opens the interrupted attempt.

To hand the reviewed draft to the file worker, upload the revision text as a transcript. Post an `uppercase-file` job with the same task, the transcript URI, and the draft review's entry ID as `sourceEntryId`. The worker posts `whiteboard/uppercase-file-result@1` and links it to the file job it took.

If the file worker stops after PUT and before Post, Activity shows the claim and input URI. Use the taken work entry ID to look for `report-entry-<id>-*.txt` in the configured filestore directory. For a replacement claim, use the replacement entry ID. Check that the candidate contains the uppercase transcript and that Activity has no result for that claim. A maintainer can then Post a result with the same task, the taken entry ID as `sourceEntryId`, and the verified read URL as `report.uri`. If the output cannot be verified, repost the work and retain the unlinked file for reconciliation. Older reports have only a random suffix and require separate evidence to identify.

For human acceptance, open the result's report with the reviewer login and check its contents against the reviewed draft. With the editor's board token, post an entry such as the following, substituting the actual task, result ID, and verified report URI.

```json
{"schema":"whiteboard/artifact-acceptance@1","kind":"acceptance","task":"draft-review-demo","title":"Accepted reviewed draft","sourceEntryId":"11","report":{"uri":"https://127.0.0.1:8443/report-example.txt"}}
```

On a strict Linda board, use the registered `board/artifact-acceptance@1` schema and include the verified file's SHA-256 digest as `report.sha256`.

### Ask an external participant to confirm the report

The coordinator reads files from the board’s own file directory by default. For the WebDAV example, configure the coordinator shell with the reviewer login before starting it. Use a directory whose reports may be shared with invited reviewers. A duty link grants download access to the selected report through the coordinator.

```sh
export FILE_STORE_URL='https://127.0.0.1:8443/'
export FILE_STORE_USER=reviewer
export FILE_STORE_PASSWORD='<reviewer password>'
export NODE_EXTRA_CA_CERTS="$FILE_DEMO_DIR/cert.pem"
```

Use the [file acceptance coordinator](../examples/linda-file-acceptance.mjs) to record approval through the Linda API. Give the process a board token with Read and Post access, and set separate `LINDA_OPERATOR_TOKEN` and `LINDA_APPROVER_TOKEN` credentials as in the [coordinator instructions](worker-integration.md#follow-the-coordinators-actions).

On a strict board, register the required [example schemas](worker-integration.md#run-the-examples-on-a-strict-board) before starting the coordinator.

```sh
export BOARD_URL='http://127.0.0.1:8080/api/boards/demo'
export BOARD_TOKEN='<file acceptance board token>'
node examples/linda-file-acceptance.mjs acceptance.db '<file result entry ID>'
```

Inspect `http://127.0.0.1:8082/run` with the approver credential. Follow **Delegate**, describe what the participant should inspect, and follow the [one-shot duty instructions](worker-integration.md#delegate-one-duty). Share the duty page privately. The token lets the participant choose one response for this file result.

After confirmation, find **Accepted report** in Activity. Its source link returns to the exact file result. If the board couldn’t record the acceptance, the confirmation stays in the coordinator’s database. Use the operator credential to follow **Retry** once the board is available.

### Run an agent-to-human handoff

Start with a file result on a Linda board. Add a separate requester credential to the coordinator environment before you start it. Use the result entry ID as above. The requester credential can ask for a review of that report. It cannot issue an invitation or confirm the report.

```sh
export LINDA_REQUESTER_TOKEN="$(openssl rand -hex 32)"
node examples/linda-file-acceptance.mjs acceptance.db '<file result entry ID>'
```

In the agent terminal, set `LINDA_REQUESTER_TOKEN` to that value and point the agent at the coordinator. The agent records the request and exits.

```sh
export LINDA_ACTION_URL='http://127.0.0.1:8082'
node examples/linda-report-agent.mjs request 'Check that the report matches the draft.'
```

Read `/run` with the approver credential to see the `reviewRequest` instruction and the current `dutyDisposition`. Follow the offers in that response.

| Response | What happens next |
| --- | --- |
| **Suggest different terms** (`propose-terms`) | Send complete replacement instructions in `terms`. Only the requester can agree to this proposal. |
| **Accept duty** (`accept-duty`) | The coordinator records that the approver took responsibility. The report still awaits a separate confirmation. |
| **Decline duty** (`decline-duty`) | The coordinator records the decline. An optional `reason` stays in the coordinator database. The approver can issue another invitation. |
| **Delegate** (`delegate`) | Send the `instruction` for the participant. Share the returned `pageHref` privately, resolved against the coordinator origin. Use an HTTPS endpoint for a participant on another machine. |
| **Escalate duty** (`escalate-duty`) | Send a `reason` to pause the run. An operator can resume or stop it. |

Negotiation, acceptance, decline and escalation require an `Idempotency-Key`. Repeating the same action and inputs with the same key returns the saved receipt. A delegation link grants access to a single response for up to one hour, capped by the review deadline. While it is usable, `activeDelegation.expiresAt` shows when it expires. Issuing a replacement invitation cancels the previous unused link. The inbox sends the last observed expiry or `none` in `If-Delegation-Expires` when delegating. A mismatch returns HTTP 409 and preserves the current invitation.

### Answer a review proposal

Run `node examples/linda-report-agent.mjs resume` to see the reviewer’s current proposal ID and terms. Choose one response using that ID.

```sh
node examples/linda-report-agent.mjs agree '<proposal-id>'
node examples/linda-report-agent.mjs counter '<proposal-id>' 'Check the totals and currency labels only.'
node examples/linda-report-agent.mjs reject '<proposal-id>'
```

A requester client follows the current `accept-terms`, `counter-terms` or `reject-terms` offer. Only the counteroffer needs a `terms` string. The reviewer answers a counteroffer with `agree-duty`, `propose-terms` or `decline-duty`. Each proposal changes the action URLs. Follow the advertised URLs even when the report round stays the same. A stale decision returns HTTP 409.

The coordinator records the negotiation in SQLite. Agreement sets `reviewRequest` and marks the duty accepted or conditional. Delegation must use that exact instruction. The agreement covers this version only and never confirms the report.

### Manage conditions and expiry

`request-review` accepts an optional `dueAt` UTC timestamp. The agent CLI accepts the same timestamp after the instruction. Run `resume` for the current ID, prerequisite and deadline. Use a future date for the following examples.

```sh
node examples/linda-report-agent.mjs request 'Check the totals.' '2030-04-10T15:00:00Z'
node examples/linda-report-agent.mjs counter '<current-id>' 'Check the totals.' '2030-04-12T15:00:00Z'
```

Both `propose-terms` and `counter-terms` accept optional `condition` and `dueAt` fields. Omitted fields carry over. After agreement on a prerequisite, the operator follows `record-evidence` with a nonempty `evidence` string and an idempotency key. An expired duty requires a new future deadline and agreement. The coordinator checks the deadline when offering and committing actions. Restarting does not extend it.

Renegotiation invalidates existing invitations and requires fresh evidence. A rejected change to an accepted duty leaves the terms `unresolved`. Follow the new offers to reach agreement or stop. The [inbox walkthrough](linda-inbox.md#set-a-prerequisite-or-deadline) covers reminders and operator escalation.

### Respond to a review link

The participant opens the page, inspects the report, and chooses a response. The page previews verified UTF-8 `.txt` reports up to 64 KiB. **Review details** shows the SHA-256 fingerprint. Downloads use the same verification. The page displays a receipt after the response. Repeating the same action with the same idempotency key and inputs returns the saved decision while the duty token is valid. HTTP 202 means its board entry is still pending. After publication, HTTP 200 includes the `acceptanceEntryId` for confirmation or the `eventEntryId` for another duty response. Use the operator’s Retry or Sync activity offer to finish a pending publication.

| Response | What happens next |
| --- | --- |
| **Looks good** | The coordinator records the acceptance and offers **Continue** to the agent. |
| **I can’t help** | The invitation closes and the approver can send a new one. Reassigning or confirming clears the current declined disposition and keeps the decline in Activity. The reviewer’s reason is optional and stays in the coordinator database. |
| **Request changes** | The agent can read the reason and submit a newer result entry for the same task with a new URL and different file contents. The coordinator opens a new round and the approver can issue a new invitation. |
| **Raise a concern** | The run pauses until an operator explicitly resumes or stops it. |

The operator can also follow **Pause**, **Resume**, and **Stop** from the run API. Each action requires a reason and an idempotency key. Pause prevents new handoff work. Follow the current Resume offer for each hold. An offer from an earlier hold returns HTTP 409. Failed acceptance and handoff Posts wait for a coordinator retry, which checks for a hold before sending again. Stop is terminal and outstanding invitations lose their actions. The coordinator reports a handoff as `outcome-unknown` while a board Post is in flight or if its reply was lost. Check Activity for a handoff already committed before the stop. The operator can use **Sync activity** to publish pending intervention records without starting work.

Back in the agent terminal, run the agent again with its requester credential. After confirmation it follows **Continue**. The coordinator posts **Report cleared for handoff**, linked to the acceptance in Activity. Running the agent again returns the same entry. If the run is paused, stopped, or awaiting changes, the agent reports that state.

```sh
node examples/linda-report-agent.mjs resume

# After posting a revised report to the board, register its result entry.
node examples/linda-report-agent.mjs replace '<replacement result entry ID>' 'I included the calculation. Could you check it again?'
```

The replacement opens a new round in the [same review thread](linda-inbox.md#follow-a-review-thread). The optional final argument supplies the next review instruction. Omit it to reuse the prior request. Each round needs its own review link.

### Configure independent oversight

Set `LINDA_OBSERVER_TOKEN` to a distinct secret such as `$(openssl rand -hex 32)` before starting the file coordinator. Supply only this role as `observer` in a [separate inbox](linda-inbox.md#open-a-private-inbox), or have a checker poll `GET /run` with that bearer token. It receives the round and source IDs, SHA-256 fingerprint, status, handoff state, latest objection and current action offers. Reading the report requires separate access.

Follow the advertised method, URL and required inputs with a fresh idempotency key per decision. Replay the same request and key after a lost reply. Refresh after a stale offer. The observer can use `challenge` with `reason` and `evidence` during review or after confirmation before handoff. Only set `LINDA_OBSERVER_VETO=1` if this observer may permanently stop the run with `veto`. Neither action can undo a handoff already authorised.

While `challenged`, the operator can `dismiss`, `accommodate` by requesting a new version, `uphold` to end the run, or `stop`. Each requires a reason. Activity uses the existing workflow-event verbs and records the specific decision in the title. Keep secrets out of reasons. Evidence remains local. A failed Activity post leaves the decision in force and offers `sync-activity`.

### Verify the reviewed bytes

Each review round starts by reading the actual report and saving its SHA-256 fingerprint. Reports must be a single file of at most 64 MiB directly inside the configured directory. The coordinator rejects redirects, URL credentials, queries and fragments. Keep the same storage configuration on restart. Older coordinator databases lack proof of what was reviewed. Retain them for history and start a fresh review in a new database.

Confirmation checks the bytes again. If they changed, the reviewer can still request changes. The receipt, acceptance and handoff carry the same fingerprint. A changed file blocks handoff publication. Restore the approved bytes and follow **Retry**, or stop the run and start a new review.

A URL can change even after handoff. Consumers should use the trusted coordinator’s handoff entry and process only the bytes returned by [verifiedReport](../examples/linda-report.mjs). Supply the same file storage settings as the coordinator and a Read token for board files.

```js
import { verifiedReport } from "./examples/linda-report.mjs";

const bytes = await verifiedReport(handoff.payload.report, process.env.BOARD_URL, process.env.BOARD_TOKEN);
```

The fingerprint proves byte equality. It cannot establish who posted the entry or whether the requested edits were meaningful.

## Restore a standalone board with its coordinators

Run the automated drill with Node.js 24 or later and a bundled Linda executable.

```sh
make standalone-linda
node e2e/standalone.mjs dist/whiteboard-linda --linda
```

The drill pauses a standalone board with a completed draft review and a pending file confirmation. It copies the board database, both coordinator databases, the artifact directory, and the board config to a backup, then starts the services from a separate copy. It verifies original Activity and file permissions, compares the report bytes, and recovers an unlinked upload from the same backup.

The restored coordinator can return the original confirmation receipt with the same token, key, and inputs. The used token cannot confirm again with a new key. The drill then stops the coordinator after the board saves the acceptance but before the coordinator receives the reply. The next Retry returns the same acceptance entry. Activity links it to the original file result.

To restore your own standalone board, follow these steps.

1. Stop the whiteboard, the coordinators, and any other process that can write to the board database or filestore. Copy the whole board database directory, configured file directory, and coordinator SQLite files. Keep each database with any journal or WAL files that remain after shutdown. Keep the configuration and original credentials available separately.
2. Restore the set into fresh directories. Start the board at its original URL and keep the report URLs resolvable. Point each coordinator at its restored database and use the original board and workflow credentials.
3. Check the pending run and follow **Retry**. Verify one acceptance in Activity with the original result entry ID. Compare the downloaded report with the checksum taken before backup and verify the original file access rules.

The snapshot preserves decisions and duty usage up to its cutoff. Before exposing an older restore to external participants, reissue any still-active duties whose history after that cutoff is uncertain. A replacement invalidates the prior unused token for the action.

## Restore the board and filestore together

Use a disposable source stack containing an acceptance and an unlinked upload from the interruption drill above. Record the acceptance ID, the board token, the reviewer login and the trusted filestore certificate. Save the accepted file's SHA-256 and the names and hashes of the unlinked uploads. Keep the credentials and backup directory private. The archive includes the filestore's TLS private key.

Run the commands from the repository root using the same Compose configuration, credentials and port settings for both projects. Set `SOURCE_PROJECT` to the drill stack's actual Compose project name and `RESTORE_PROJECT` to a **fresh, unused** project name. The restored stack will take over the original loopback ports so the URLs in the restored entries still resolve. Drain running workers and stop any direct database or filestore writers before taking the backups.

If you use external coordinators with Compose, stop them before taking the database and filestore backups. Include their SQLite files in the same write pause and use the [pending confirmation checks](#restore-a-standalone-board-with-its-coordinators) after restoring the stack.

```sh
set -eu
umask 077
backup=$(mktemp -d)
src() { docker compose -p "${SOURCE_PROJECT:?}" "$@"; }
dst() { docker compose -p "${RESTORE_PROJECT:?}" "$@"; }
test "$SOURCE_PROJECT" != "$RESTORE_PROJECT"

src exec -T files sh -ec 'cd /files && sha256sum ./*.txt' > "$backup/source-files.sha256"
src stop files-write files whiteboard
src exec -T db pg_dump -U whiteboard -d whiteboard -Fc > "$backup/board.dump"
docker run --rm --network none --volumes-from "$(src ps -aq files):ro" \
  --entrypoint tar postgres:18-alpine \
  -C / -cf - files keys certs > "$backup/store.tar"
src down

dst up -d --wait db
dst exec -T db pg_restore --exit-on-error --single-transaction \
  -U whiteboard -d whiteboard < "$backup/board.dump"
dst build whiteboard files files-write
dst create files
docker run --rm -i --network none --volumes-from "$(dst ps -aq files)" \
  --entrypoint tar postgres:18-alpine \
  -C / -xf - < "$backup/store.tar"
dst up -d --build --wait
dst exec -T files sh -ec 'cd /files && sha256sum ./*.txt' > "$backup/restored-files.sha256"
diff "$backup/source-files.sha256" "$backup/restored-files.sha256"
```

Sign in to the restored board with the original board token. Starting at the acceptance, follow the result's source link to the replacement file claim, then **View original take**. Trace the review and revision back to the interrupted draft claim. Verify the actors and entry IDs against the source. Open the exact report URI from the acceptance using the original reviewer login and trusted certificate, compare its SHA-256 with the saved digest, and check that an anonymous read returns HTTP 401. Compare the restored file inventory with the original, including any upload without an Activity link. Retain the source volumes until these checks pass.

The local OrbStack drill at commit `4fa82e1` recovered all 13 Activity events and all four files, including the unlinked report. Chromium followed the acceptance back to the original draft claim. The accepted report matched byte for byte over HTTPS using the original certificate and reviewer login, and an anonymous request returned 401. This exercise used a write pause and fresh volumes on the same host.
