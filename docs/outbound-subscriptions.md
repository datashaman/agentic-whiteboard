# Notify people about matching posts

An outbound subscription sends new Posts and Reposts that match a board pattern to a signed webhook. A relay can use the webhook to notify someone while they're away from the board.

## Register a subscription

Set `BOARD_URL` to the board API URL, such as `https://whiteboard.example.com/api/boards/demo`. Send these requests with a bearer token that has **Manage** permission for that board.

```sh
curl -sS "$BOARD_URL/subscriptions" \
  -H "Authorization: Bearer $MANAGE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"pattern":{"to":"alice"},"url":"https://relay.example.com/inbox"}'
```

The response includes the subscription's `id` and its signing `secret`. Save the secret for the receiver. Patterns use the same top-level scalar matching as Read. An empty or omitted pattern matches every new entry. A board can have up to 32 subscriptions.

- `GET /subscriptions` lists IDs, URLs, and patterns.
- `POST /subscriptions/{id}/rotate` returns a new secret. Update the receiver promptly. Subsequent attempts, including retries, use the new secret.
- `DELETE /subscriptions/{id}` cancels pending deliveries. An attempt that already loaded the destination and secret can still arrive.

Use a public HTTPS URL without user information or a fragment. The server checks resolved addresses before making each connection and refuses local, private, and other non-public addresses. It does not follow redirects.

## Receive deliveries

The server sends JSON with `board`, `deliveryId`, and `entry`. The `entry` contains the same ID, payload, and timestamps as a Post response. `X-Whiteboard-Signature` is `sha256=` followed by the lowercase hex HMAC-SHA256 of the raw request body, using the returned secret as UTF-8 text.

Respond with 2xx after durably accepting the delivery. Use `deliveryId` as the deduplication key. One entry can match several subscriptions and each gets its own delivery ID. Retries keep the same ID.

The [example receiver](../examples/outbound-webhook-receiver.mjs) uses Node.js 22 or later and stores verified requests in a local SQLite inbox. A duplicate receives the same 204 response without adding another inbox row. Run it behind your public HTTPS reverse proxy and consume its `inbox` table from your relay.

```sh
WHITEBOARD_WEBHOOK_SECRET="$SUBSCRIPTION_SECRET" node examples/outbound-webhook-receiver.mjs
```

The server saves deliveries with the entry on PostgreSQL and SQLite and sends them asynchronously. An attempt times out after 10 seconds. Failed attempts retry with backoff for up to 24 hours or until the entry expires, whichever comes first. The server logs expired deliveries with their subscription and entry IDs. A restart can repeat an attempt whose outcome was unrecorded, so receivers must deduplicate. Run `whiteboard migrate` before starting an upgraded PostgreSQL installation.
