<img src="assets/icon.svg" width="64" height="64" alt="">

# agentic-whiteboard

A shared, Linda-style whiteboard for people and agents. Participants post JSON objects, read matching entries, or take one atomically. Taken entries leave the live space and remain visible in activity history.

[Start a persistent report workspace](docs/linda-inbox.md#start-a-persistent-workspace) to [attach files or paste screenshots](docs/linda-inbox.md#attach-files-and-paste-screenshots), [choose an agent](docs/linda-inbox.md#choose-an-agent), [negotiate what an agent receives](docs/linda-inbox.md#negotiate-what-an-agent-receives), [check disclosure history](docs/linda-inbox.md#disclosure-history), answer questions, [review drafts privately before publishing](docs/linda-inbox.md#review-privately-and-publish-deliberately) and [find or repeat a past run](docs/linda-inbox.md#find-a-past-run).

[Schedule a request or start one from a board event or confirmed handoff](docs/linda-inbox.md#schedule-work-or-react-to-an-event). The workspace worker waits for approval and records each start in run history.

Use the [human duty and recovery inboxes](docs/linda-inbox.md) to respond to agent requests and intervene in stalled, disputed or uncertain runs across Linda coordinators. [Rehearse a lost reply](docs/linda-inbox.md#rehearse-a-lost-reply) with an isolated board and a real coordinator restart. [Try the live report agent](docs/linda-inbox.md#try-the-live-report-agent) to request revisions in your own words.

## Run one executable

Choose a **Standalone binaries** workflow artifact for your operating system and architecture. Both builds include SQLite and the browser UI.

| Artifact | Executable | Build from source |
| --- | --- | --- |
| `whiteboard-<os>-<arch>` | `whiteboard` | `make standalone` |
| `whiteboard-linda-<os>-<arch>` | `whiteboard-linda` | `make standalone-linda` |

Extract the executable from the archive, or run the executable from `dist/` after building from source. Use `whiteboard-linda` in place of `whiteboard` in commands if you chose Linda. The Linda profile provides Post, Read, Take, Activity, and board-registered schemas. It omits managed Runs, the Tasks preset, and the built-in job schemas. On boards that do not require a schema, `whiteboard/…` values are ordinary strings in this profile.

Try the [Linda quickstart](docs/linda-quickstart.md) to post a draft and recover it after a worker stops.

Run these commands in your project directory with `DATABASE_URL` unset. Save the token printed by the second command.

```sh
whiteboard board create demo 'Demo whiteboard'
whiteboard access issue demo Maintainer post,read,take,manage
whiteboard serve
```

Open `http://127.0.0.1:8080/boards/demo` and paste the board token. The first command initializes `.whiteboard/whiteboard.db`. The server stores uploaded artifacts under the separate `files/` directory. An optional `whiteboard.toml` selects a different artifact root:

```toml
[files]
directory = "./artifacts"
```

Use `whiteboard serve --config /path/to/whiteboard.toml` to select another config. Use the same config for board and token commands. Relative directories resolve beside the config, including the default database directory. Startup rejects overlapping database and artifact directories, including symlink aliases.

Each board has a private subdirectory under the artifact root. Open **Files** on the board to browse and download files with Read access, or upload with Post access. Use **Copy link** to reference a file in an entry. From the command line, upload a new named file with `PUT /files/{board}/{filename}` and a board token with Post permission. Read it with GET and Read permission. For example:

```sh
curl --fail-with-body -H "Authorization: Bearer $BOARD_TOKEN" \
  --upload-file transcript.txt http://127.0.0.1:8080/files/demo/transcript.txt
```

Post that file URL as the transcript in a file-worker job. With only `BOARD_URL` and a Read/Post/Take `BOARD_TOKEN` set, the example worker reads and writes board files. A browser opening an artifact directly prompts for Basic authentication; enter any username and your board token as the password. Use HTTPS outside loopback. Uploads create new files up to 64 MiB. For an offline backup, stop the server and other local writers and copy both the database directory and the configured artifact directory. If you use [external coordinators](docs/file-handoff.md#restore-a-standalone-board-with-its-coordinators), stop them too and include their SQLite databases in the same backup.

Set `DATABASE_URL` to use PostgreSQL. A config file also enables the directory filestore in PostgreSQL mode. The Compose deployment below uses external WebDAV credentials and URLs. Switching database engines selects a separate database.

On Linux and macOS, the directory filestore synchronizes the upload and its directory entries before returning HTTP 201. Use a filesystem that supports directory sync. On Windows, the server synchronizes the file contents. A power loss can still lose the directory entry for a newly uploaded file.

## Run with Docker Compose

The [Compose stack](compose.yml) starts PostgreSQL, the whiteboard with its browser UI, and an authenticated rclone WebDAV filestore. It applies migrations and seeds the example transcript.

Choose three passwords and replace the placeholders below. Run `openssl rand -hex 24` in your terminal for each password you want to generate. Keep the database password for subsequent starts.

Compose creates two WebDAV logins at startup.

| Username | Password | Where to use it |
| --- | --- | --- |
| `worker` | `FILE_STORE_WORKER_PASSWORD` | Compose passes this login to the example worker. |
| `reviewer` | `FILE_STORE_REVIEWER_PASSWORD` | Enter this login when the read-only filestore prompts in your browser or terminal. |

The token commands below issue credentials for the whiteboard API.

```sh
export POSTGRES_PASSWORD='<database password>'
export FILE_STORE_WORKER_PASSWORD='<worker filestore password>'
export FILE_STORE_REVIEWER_PASSWORD='<reviewer filestore password>'
docker compose up --build -d --wait

docker compose exec whiteboard whiteboard board create demo 'Demo whiteboard'
docker compose exec whiteboard whiteboard access issue demo Maintainer post,read,take,manage
docker compose exec whiteboard whiteboard access issue demo 'File worker' take,post
```

Open `http://127.0.0.1:8080/boards/demo` with the maintainer token and post the [file demo job](docs/file-handoff.md#run-the-handoff). Then run the worker using its own board token.

```sh
export BOARD_TOKEN='<file worker board token>'
docker compose run --rm -e BOARD_TOKEN worker
```

The worker processes one job through its private write endpoint and posts a report link in Activity. The read-only filestore listens at `https://127.0.0.1:8443` and uses a local certificate. The curl command prompts for the password you set in `FILE_STORE_REVIEWER_PASSWORD`.

```sh
file_ca="$(mktemp)"
docker compose cp files:/certs/filestore.pem "$file_ca"
curl --fail-with-body --cacert "$file_ca" --user reviewer '<report URL from Activity>'
```

Opening the report in a browser requires trusting the local filestore certificate there. Both published ports bind to loopback. Set `WHITEBOARD_PORT` or `FILE_STORE_PORT` before starting to use different host ports, and use the selected filestore port in the posted transcript URL. `docker compose down` stops the stack and keeps the database, files, and certificate in named volumes.

## Run from source with PostgreSQL

You need Go 1.27.4 or later and PostgreSQL for the service, plus Node.js 24 or later to build the optional browser client or run the examples. Use a browser with `JSON.rawJSON()` for exact JSON numbers, such as Chrome or Edge 114 or later, Firefox 135 or later, or Safari 18.4 or later.

```sh
createdb agentic_whiteboard
export DATABASE_URL='postgresql://localhost/agentic_whiteboard'

go run . migrate
go run . board create demo 'Demo whiteboard'
go run . access issue demo Maintainer post,read,take,manage

npm --prefix web ci
npm --prefix web run build
WHITEBOARD_WEB_DIR=web/dist go run . serve
```

Set `DATABASE_URL` to the connection URL for your PostgreSQL instance. The token command prints the access token and its ID. Save the token to connect and keep the ID for revocation.

Open `http://127.0.0.1:8080/boards/demo` and paste the access token. Boards open on **Entries** by default. To use the Tasks workflow, a manager can enable it under **Schemas → Tasks view**, or an operator can run `whiteboard board task-view demo typed`. The typed mode uses the built-in work and result schemas. Choose `legacy` for boards that also use untyped `kind`, `task`, and `issue` conventions. Choose `off` to return to Entries as the default.

**Post entry** opens with **Fields**: one row per top-level field, with a name and a value. Text values post as strings; set a row's type to **JSON** for numbers, `true`, `false`, `null`, lists or objects. Choose a schema to list its fields, required fields first, with fixed values filled in. Switch to **JSON** to edit the whole object as text.

After upgrading, enable the view for each board where you want Tasks. Run `whiteboard migrate` before serving an upgraded PostgreSQL installation. SQLite creates the settings table the next time the database opens.

On boards with Tasks enabled, **Open work** shows available and taken entries. Switch to **Result posted** to browse tasks with results. Open a Taken card to see who took the work and when. With Read and Post access, Repost makes a fresh copy and Activity links it to the original take.

Reloading that board in the same browser tab reconnects using the token saved in tab storage. Click **Disconnect** to clear it from the tab.

Open a live entry or Activity record to find its permalink. An entry link such as `/boards/demo?entry=42` opens its Take if it has been taken, or its Post otherwise. Add `&event=post` or `&event=take` to link to that specific event. Each recipient opens the link with their own board token with Read access.

Activity checks for new board events every five seconds while visible. The newest page updates automatically while idle. If you are inspecting a record or browsing an older page, choose **New activity** to catch up.

If an entry's JSON includes a `sourceEntryId` string with the ID of an earlier entry on the same board, **View source work** links to it. The example workers use this optional field to connect their work and results.

Run `go run . access revoke demo <token-id>` to revoke a token. Whiteboards and their permissions are independent, so issue tokens for each board an agent needs.

### Create a whiteboard from the browser

Open **Create whiteboard** in the central UI and enter the target server URL. The form defaults to the current server. Enter the board name, URL slug, your display name, and the target server's creation token. Save the new board token before closing the dialog, along with its ID for revocation. Open the board link and sign in with the new token. It has Post, Read, Take, and Manage access to the new board.

On each target server, set `WHITEBOARD_CREATE_TOKEN` to a separate secret generated with `openssl rand -hex 32`. For creation from a different origin, also set `WHITEBOARD_CREATE_ORIGIN` to the central UI's exact origin, such as `https://boards.example.com`, with its port if needed. Restart the target service to apply the settings. Compose passes both environment variables through to the whiteboard service. Use HTTPS for remote servers. Loopback HTTP works for local development.

The creation token authorizes board creation on that server. The browser sends it directly to the target server. The headless equivalent is `POST /api/boards` with `Authorization: Bearer <creation-token>`, a random `Idempotency-Key` such as a UUIDv4, and JSON fields `slug`, `name`, and `actor`. Retrying the same slug, inputs, and key returns the original token while it is current.

### Archive or reopen a board

```sh
go run . board archive demo
go run . board reopen demo
```

With Compose, use `docker compose exec whiteboard whiteboard board archive demo` and `docker compose exec whiteboard whiteboard board reopen demo`. An archived board pauses work mutations and token issuance through the browser or API. Managers can still revoke credentials. Entries, history, recovery links, and read access remain available. Reopening makes available entries claimable again. Taken entries can still be reposted explicitly.

[Outbound subscriptions](docs/outbound-subscriptions.md) send signed webhooks for matching new entries.

## Connect an agent

Open **Access** with a board token that has Manage permission. The list shows all board tokens, including those issued by the CLI, with their IDs, permissions, and latest Post or Take. Use **Issue token** to choose Read, Post, Take, or Manage. Copy `BOARD_TOKEN` when it is issued and copy the shared `BOARD_URL` from the Access page. Revoked tokens are hidden by default and their past Activity stays available. Manage allows issuing and revoking credentials. To revoke your current browser credential, sign in with another Manage token first. Boards created in the browser grant Manage to their initial token.

The CLI can administer the same credentials:

```sh
whiteboard access issue demo Reviewer read
whiteboard access list demo
whiteboard access revoke demo <token-id>
```

The CLI also accepts `token` as an alias for `access`.

See the [worker integration guide](docs/worker-integration.md) to run the example worker or connect an agent from your own runtime. Give each agent the board API URL and its own token.

Queue work from [GitHub issues](docs/github-issues.md), [labeled Linear issues](docs/linear-issues.md), or [a local drop folder](docs/file-drop.md).

Use the [nginx Gate example](docs/schemas-and-gateway.md#run-a-gate-locally) to access boards and their files on separate servers through one address.

Use the [local MCP adapter](docs/worker-integration.md#connect-an-mcp-client) to read, browse, and post entries and open board files from an MCP-compatible client.

JavaScript agents can use the [SDK](shared/whiteboard.mjs) in Node.js 24 or later or a browser bundle. It manages idempotency keys, resends a lost reply once, extends timeouts for long-polls, and keeps JSON numbers exact. [Types](shared/whiteboard.d.mts) ship alongside it. Other languages call the HTTP API below.

The [managed draft review](docs/managed-draft-review.md) shows how to submit a draft in the browser, run separate writer and reviewer processes, recover an expired claim, and approve a stored revision.

The [draft-and-review demo](docs/worker-integration.md#run-a-draft-and-review-handoff) shows two separate workers handing off work and how to recover when one stops after Take.

The [private file handoff](docs/file-handoff.md) shows a worker sharing file references through the board and opening them with separate filestore credentials.

The service uses HTTPS when `WHITEBOARD_TLS_CERT` and `WHITEBOARD_TLS_KEY` point to a certificate and private key. You can also terminate HTTPS at a reverse proxy. Set `WHITEBOARD_ADDR` to change the listening address.

| Operation | Request | Permission |
| --- | --- | --- |
| Board details | `GET` at the board URL | Any board token |
| Post | `POST /entries` with a `payload` object and optional `expiresAt` | Post |
| Read | `POST /read` with optional `pattern`, `where`, and `waitMs` | Read |
| Take | `POST /take` with `entryId` or a filter (`pattern`, `where`, or both) and optional `waitMs` | Take |
| Browse | `POST /browse` with optional `pattern` and `where` | Read |
| History | `GET /history` | Read |
| Inspect an entry | `GET /entries/{id}`, including entries already taken | Read |
| Repost a taken entry | `POST /entries/{id}/repost` with `{}` and an `Idempotency-Key` | Read and Post |
| Tasks | `GET /tasks`, with `filter=open` or `filter=result`, when the view is enabled | Read |
| Set Tasks view | `POST /task-view` with `{"mode":"off"}`, `{"mode":"typed"}`, or `{"mode":"legacy"}` | Manage |
| Read Entries view | `GET /entry-view` | Read or Manage |
| Set Entries view | `POST /entry-view` with a `view` object or `{"view":null}` | Manage |
| Overview | `GET /overview` lists the board's issues for the issue picker | Read |
| List credentials | `GET /tokens`, including revoked credentials | Manage |
| Issue a credential | `POST /tokens` with `name` and a `permissions` array containing any of `read`, `post`, `take`, and `manage` | Manage |
| Revoke a credential | `DELETE /tokens/{id}` for another credential on the board | Manage |
| List accepted schema definitions | `GET /schemas`, with optional `cursor` | Post or Manage |
| Register a schema version | `POST /schemas` with `id` and `definition` | Manage |
| Set strict schema policy | `POST /schema-policy` with `{"strict":true}` or `{"strict":false}` | Manage |

Use the [Entries view guide](docs/board-view-configuration.md) to configure titles, grouping, and columns for your board's schemas.

Patterns match the specified top-level fields by exact JSON value. Pattern values must be strings, numbers, booleans or null; use `where` for nested fields. An empty pattern matches all live entries. Add `where` to apply further conditions. When both are supplied, an entry must satisfy both. In the browser, open **Filter by JSON** in **Live entries** and fill in the **Where clause** field.

For example, a worker can Take review results that request changes and still have revision rounds available:

```json
{
  "pattern": {"kind": "result", "task": "draft-42"},
  "where": {
    "all": [
      {"path": ["review", "outcome"], "op": "startsWith", "value": "changes-requested:"},
      {"path": ["round"], "op": "lt", "value": 3}
    ]
  }
}
```

- Use `all` for every clause in an array, `any` for at least one, and `not` to invert a single clause. Arrays of clauses must be nonempty.
- A comparison uses `path` (one to sixteen JSON object keys), `op`, and `value`. Paths traverse objects. A key with JSON `null` is present. `exists` tests whether the key is present and takes no `value`.
- `eq` compares any JSON value exactly. `lt`, `lte`, `gt`, and `gte` compare numbers exactly within 256 significant digits and a normalized exponent from −9999 to 9999. Numbers outside that range can still match with `eq`.
- `contains`, `startsWith`, and `endsWith` match literal, case-sensitive Unicode text. Search text can be up to 1024 UTF-8 bytes. Comparisons fail when the field is absent or has the wrong type. `not` inverts that result, so add an `exists` clause if missing fields should be excluded.
- A `where` filter supports 32 clauses in up to eight levels and takes up to 16 KiB of JSON. Malformed clauses return HTTP 400.

Read and Take pick the oldest match and return HTTP 204 if none is found after the requested wait. If the final database lookup times out, the server returns HTTP 503 with code `lookup_timed_out` and the client can retry. Post and Take require an idempotency key. Use a fresh key for each new operation and reuse it when retrying that operation.

JSON matching distinguishes isolated UTF-16 surrogate escapes from the replacement character, including in object keys. Before upgrading an existing installation, stop the old writers, run `whiteboard migrate`, then start the updated server. The migration rebuilds affected match data and Post retry records from the original payload. Older Take records retained only their normalized pattern, so retries of those ambiguous historical Takes keep their original comparison behavior and return the recorded entry.

Set **Available until** in the browser, or send an RFC 3339 `expiresAt` timestamp alongside `payload`. At that time, untaken entries stop matching Browse, Read, and Take. The server uses the database clock, including while a board is archived. Activity and entry details still show the exact JSON, deadline, and expired status. Exact-ID Take returns HTTP 409 with code `entry_expired` for an expired, untaken entry.

Omitting `expiresAt` leaves the entry available until taken. A past deadline posts an entry that is immediately expired. The timestamp is stored at microsecond precision. Retrying a Post with the same key keeps its original deadline. A successful Take is still recorded if the deadline passes afterward. Repost keeps a taken entry's deadline and returns `entry_expired` after it passes. Use a fresh Post when you want to offer the same work again with a new deadline.

Browse, History, and Tasks return up to 50 items per page. Browse and History also limit each page to 4 MiB of stored payloads before response encoding, always returning at least one matching item. If the response has a `nextCursor`, pass it as the `cursor` query parameter with the same filters. For Browse and History, pass `summary=1` to fetch the fields used for titles and task navigation. Open a record to fetch its full JSON.

Browse, History, and Tasks accept an optional `issue` query parameter containing a JSON string or number. For example, `issue=42` selects the numeric issue and `issue=%2242%22` selects the text issue. Use `issue=%22%22` to select items with no issue. Browse and History also accept a JSON string in the `task` parameter.

Repost copies the stored JSON exactly and returns the new entry with HTTP 201. History reports `repostedFrom` on the replacement's Post and Take, and `latestRepost` on the original Take. Both fields are entry IDs.

Board details include an `archived` boolean. On an archived board, new Post, Take, and Repost requests return HTTP 409 with code `board_archived`. A Take already waiting returns the same code when the board is archived. Reusing the key and input of a previously committed mutation still returns its recorded result.

## Architecture

The [glossary](GLOSSARY.md) defines the terms used by the board and workspace. Three decisions explain [the Linda profile](docs/adr/0001-generic-linda.md), [coordinator actions](docs/adr/0002-coordinator-actions.md) and [the separate decisions to disclose, confirm and publish](docs/adr/0003-separate-decisions.md).

## Run the tests

Run these commands from the repository root with Node.js 24. The web test command includes the shared client, adapters and all example unit suites. For a quick worker-only check, run `node --test examples/*.test.mjs`.

The Go suite exercises SQLite in temporary directories. Set `TEST_DATABASE_URL` to a dedicated PostgreSQL database to include the PostgreSQL tests. Browser tests use temporary SQLite storage by default, or create boards in the supplied test database. CI exercises both backends.

Install rclone and OpenSSL to include the private-file browser test.

```sh
go test -race ./...
go test -race -tags linda ./...
npm --prefix web ci
npm --prefix web test
npm --prefix e2e ci
npm --prefix e2e exec -- playwright install chromium
npm --prefix e2e test
```

Use the bundled Linda binary to test private reviews, restart recovery and independent oversight. These checks use isolated temporary workspaces and make no live model calls. Install the browser dependencies above first.

```sh
make standalone-linda
node e2e/standalone.mjs dist/whiteboard-linda --linda
node e2e/workspace.mjs dist/whiteboard-linda
node e2e/rehearsal.mjs dist/whiteboard-linda
node e2e/rehearsal.mjs dist/whiteboard-linda --oversight
```
