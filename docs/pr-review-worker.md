# Review a pull request through Whiteboard

The [review worker](../examples/pr-review-worker.mjs) claims a PR review job, creates a temporary checkout of the recorded head commit, and posts a result linked to the job. Activity shows the submission, claim, and result. The result includes the reviewed head commit. Review findings stay on Whiteboard for a person to read.

Run the example on a host with Node.js 22 or later, an authenticated `gh` CLI, and an authenticated Codex CLI. Put Node, Git, `gh`, and Codex on the service's `PATH`. Linux hosts with Bubblewrap can also run the supported local Node tests in a network-isolated, read-only checkout. Set `BOARD_URL` to a dedicated board's API URL and `REVIEW_REPOSITORY` to the single `owner/repository` the worker may read. Set `NODE_EXTRA_CA_CERTS` if the board uses a private certificate authority.

Use a token with Post and Take for the worker and a separate Post token for the submitter. Set `BOARD_TOKEN` separately for each process.

```sh
node examples/pr-review-worker.mjs work
```

From another shell with the submitter token, enqueue the pull request by number:

```sh
node examples/pr-review-worker.mjs submit 35
```

Submitting the same revision with the same token returns the original entry. A new head or base commit creates a new job. Codex can list, search, and read tracked source at the pinned head and merge base. The worker runs `git diff --check`, runs the available dependency-free Node tests through Bubblewrap, and fetches GitHub check statuses for the exact head. The result includes the checks the worker could verify. It limits the comparison to 150 kB and records a linked failure result if the checkout or review fails.

A process crash after Take still requires [recovery through Activity](worker-integration.md#connect-an-existing-agent-over-http). If the review is already linked in Activity, use that result before reposting the work.

## Receive GitHub review requests

Run the listener with the same board and Post token used for manual submission. Give it a separate `REVIEW_WEBHOOK_SECRET` and set `REVIEW_REQUESTED_FOR` to the GitHub login whose review requests should become jobs.

```sh
node examples/pr-review-worker.mjs listen
```

The listener binds to `127.0.0.1:8766` and accepts signed JSON at `POST /github`. To enable live delivery, route that endpoint through an HTTPS proxy or tunnel and configure a GitHub Pull requests webhook with the matching secret. The [GitHub adapter](../examples/github-review-event.mjs) accepts `pull_request.review_requested` events for its configured repository and reviewer. It skips drafts and sends only the PR number, repository, base and head commits, and Whiteboard job fields. Delivery retries and manual submissions for the same commit pair share the same job when they use the same Post token.

## Reuse the webhook adapter

The [webhook adapter](../adapters/github-webhook.mjs) exposes `githubWebhook({ secret, toPost, post, path })` for Node's `createServer`. It verifies GitHub's signature against the raw request body before parsing JSON. Pass a synchronous `toPost(event, data)` function that returns `{ payload, key }` for the events you want or `null` for deliveries to ignore. Filter by repository and action in that function and choose an idempotency key that represents one job. Pass `board.post.bind(board)` as `post` to enqueue on a Whiteboard.

`path` defaults to `/github`. Invalid signatures return HTTP 401, malformed signed deliveries return 400, and failed board writes return 503. Both accepted entries and ignored deliveries return 202.
