# Typed entries and a Whiteboard gateway

## Typed entries

The draft-review worker takes work by `kind` and `action`, then checks that `task` and `text` are nonempty strings. A malformed job can therefore be taken and left for manual recovery. The Post handler currently validates that the payload is a JSON object, while the matching layer handles exact top-level values. The file handoff also relies on existing top-level fields such as `sourceEntryId`. See the [draft-review worker](../examples/draft-review-worker.mjs), [Post handler](../entries.go), and [file handoff](file-handoff.md).

pSpaces also has typed template fields. In jSpace and goSpace, a template can select a tuple by the type of a value at a particular position. For Whiteboard, the immediate need is validation when work is posted. That leaves open whether field-type matching would help a later workflow. See the [pSpaces tuple tutorial](https://github.com/pSpaces/Programming-with-Spaces/blob/0ba114fe879f683e99096975bbc2d69512b97442/tutorial-tuple-spaces.md#18-tuples-are-content-addressable-with-pattern-matching).

The first schema uses `"schema": "whiteboard/draft-review-work@1"` in the existing payload. `kind`, `action`, `task`, `text`, and `sourceEntryId` stay in their current locations. Workers can include the schema ID in an ordinary equality pattern or omit it to continue accepting untyped work. String values under `whiteboard/` are reserved. The server uses an embedded JSON Schema 2020-12 definition, returns field-level errors for invalid entries, and rejects unknown ID versions. See the [built-in schema](../schemas/draft-review-work-v1.json) and [JSON Schema validation specification](https://json-schema.org/draft/2020-12/json-schema-validation).

Validate new typed Posts at the point where the store is about to create an entry, after looking up a recorded result for the request key. A replay should still return its original outcome. Repost copies the original entry and its type declaration, and existing untyped entries continue to work. Schema validation must leave the stored JSON and matching representation intact, including exact numbers. The acceptance case is a malformed review job rejected before it becomes claimable, followed by a valid job taken with the current pattern. Also exercise unknown schema IDs, untyped Posts, successful replays, and reposts on both stores. See [PostgreSQL mutations](../store.go) and [SQLite mutations](../sqlite.go).

## Gateway

The pSpaces tutorial calls the access point a *Gate*. In jSpace, one Gate exposes several named spaces in a repository. A client opens a `RemoteSpace` by address and space name and uses ordinary tuple operations. The repository model can register a remote space as well. goSpace uses a TCP listener per space. The official project lists its Python implementation as work in progress, so the Python Gate behavior remains unverified. See the [pSpaces guide](https://github.com/pSpaces/Programming-with-Spaces/blob/0ba114fe879f683e99096975bbc2d69512b97442/guide.md#L37-L87), [jSpace routing](https://github.com/pSpaces/jSpace/blob/50137b4f7622f6f72ab915b4766938daeff396e0/common/src/main/java/org/jspace/SpaceRepository.java#L237-L353), [goSpace listener](https://github.com/pSpaces/goSpace/blob/d2861cf774949c04ce1acdb14d9c7d51f0391735/space/tuplespace.go#L65-L145), and [pSpaces project README](https://github.com/pSpaces/Programming-with-Spaces/blob/0ba114fe879f683e99096975bbc2d69512b97442/README.md#L3-L12).

Whiteboard's Gate also exposes each board's built-in file store under the board's alias. Browser-based board creation still connects directly to the target server. See [Create a whiteboard from the browser](../README.md#create-a-whiteboard-from-the-browser).

### Run a Gate locally

The [nginx Gate example](../examples/gate.nginx.conf) maps `drafts` and `review` to two standalone servers, each with its own `demo` board, SQLite database, and files. Each backend authenticates the caller's token and owns its claims and retry outcomes. Keep each alias mapped to the same board so a retry reaches the original claim and saved links continue to resolve. Stop workers and let in-flight requests finish before changing a mapping.

With `whiteboard` and `nginx` on your `PATH`, run the following from the repository root. Save the two tokens printed by `access issue`. Keep the Gate foreground process running while using it, then stop it with Ctrl-C and stop the two background servers with `kill "$drafts_pid" "$review_pid"`.

```sh
gate_dir=$(mktemp -d)
gate_config="$PWD/examples/gate.nginx.conf"
mkdir "$gate_dir/drafts" "$gate_dir/review"

(
  cd "$gate_dir/drafts" || exit 1
  unset DATABASE_URL
  whiteboard board create demo Drafts
  whiteboard access issue demo 'Drafts worker' post,read,take
)
(
  cd "$gate_dir/review" || exit 1
  unset DATABASE_URL
  whiteboard board create demo Review
  whiteboard access issue demo 'Review worker' post,read,take
)
(cd "$gate_dir/drafts" && unset DATABASE_URL && exec env WHITEBOARD_ADDR=127.0.0.1:8091 whiteboard serve) &
drafts_pid=$!
(cd "$gate_dir/review" && unset DATABASE_URL && exec env WHITEBOARD_ADDR=127.0.0.1:8092 whiteboard serve) &
review_pid=$!
nginx -p "$gate_dir/" -c "$gate_config" -g 'daemon off;'
```

### Try a file handoff through the Gate

From another shell at the repository root, set `BOARD_TOKEN` to the Review worker token. Run these commands with Node.js 22 or later and the `FILE_STORE_*` variables unset. The worker uses the Gate's built-in file routes.

```sh
export BOARD_URL='http://127.0.0.1:8090/api/boards/review'
export BOARD_TOKEN='<Review worker token>'
curl --fail-with-body -H "Authorization: Bearer $BOARD_TOKEN" \
  -X PUT --data-binary 'Hello from the Gate' \
  http://127.0.0.1:8090/files/review/transcript.txt
curl --fail-with-body -H "Authorization: Bearer $BOARD_TOKEN" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: gate-demo-file' \
  --data-binary '{"payload":{"kind":"work","action":"uppercase-file","task":"gate-demo","document":{"transcript":"http://127.0.0.1:8090/files/review/transcript.txt"}}}' \
  "$BOARD_URL/entries"
node examples/file-worker.mjs
curl --fail-with-body -H "Authorization: Bearer $BOARD_TOKEN" "$BOARD_URL/history"
```

Copy the `report.uri` from the result in the history response and fetch it with `curl --fail-with-body -H "Authorization: Bearer $BOARD_TOKEN" "$REPORT_URL"` after setting `REPORT_URL` to that URI. The response is `HELLO FROM THE GATE`. Read permission allows listing and downloading files. Post permission allows new uploads. Both use the token for the `review` board.

The sample serves board APIs and local files on loopback. For access from other machines, configure HTTPS at the Gate and set up trusted transport to each backend.

Run the isolated drill with `node e2e/gate.mjs dist/whiteboard` after building the executable with `make standalone`. It starts both servers and nginx on temporary loopback ports, runs the existing file worker, and checks token and file isolation, a waiting Read, a Take race and replay, a cancelled Take, and a backend outage.

The [board view proposal](board-view-configuration.md) shows how a manager could display work and results from different schemas together.
