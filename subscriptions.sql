CREATE TABLE IF NOT EXISTS outbound_subscriptions (
    id text PRIMARY KEY,
    board text NOT NULL REFERENCES boards(slug),
    url text NOT NULL,
    pattern text NOT NULL,
    pattern_json text,
    secret text NOT NULL
);

CREATE INDEX IF NOT EXISTS outbound_subscriptions_board ON outbound_subscriptions (board, id);

CREATE TABLE IF NOT EXISTS outbound_deliveries (
    subscription_id text NOT NULL REFERENCES outbound_subscriptions(id) ON DELETE CASCADE,
    entry_id bigint NOT NULL REFERENCES entries(id),
    ready_at bigint NOT NULL,
    deadline bigint NOT NULL,
    claim text,
    attempts integer NOT NULL DEFAULT 0,
    PRIMARY KEY (subscription_id, entry_id)
);

CREATE INDEX IF NOT EXISTS outbound_deliveries_ready ON outbound_deliveries (ready_at);
