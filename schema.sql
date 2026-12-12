CREATE TABLE IF NOT EXISTS boards (
    slug text PRIMARY KEY,
    name text NOT NULL
);

ALTER TABLE boards ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
ALTER TABLE boards ADD COLUMN IF NOT EXISTS archive_generation bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS board_task_views (
    board text PRIMARY KEY REFERENCES boards(slug),
    mode text NOT NULL CHECK (mode IN ('off', 'typed', 'legacy'))
);

CREATE TABLE IF NOT EXISTS tokens (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    board text NOT NULL REFERENCES boards(slug),
    actor text NOT NULL,
    digest bytea NOT NULL UNIQUE,
    permissions text[] NOT NULL CONSTRAINT tokens_allowed_permissions CHECK (
        cardinality(permissions) > 0 AND permissions <@ ARRAY['post', 'read', 'take', 'manage']
    ),
    revoked_at timestamptz,
    UNIQUE (board, id)
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'tokens'::regclass AND conname = 'tokens_allowed_permissions') THEN
        ALTER TABLE tokens DROP CONSTRAINT IF EXISTS tokens_permissions_check,
            ADD CONSTRAINT tokens_allowed_permissions CHECK (
                cardinality(permissions) > 0 AND permissions <@ ARRAY['post', 'read', 'take', 'manage']
            );
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS agents (
    token_id bigint PRIMARY KEY REFERENCES tokens(id)
);

CREATE TABLE IF NOT EXISTS board_schemas (
    board text NOT NULL REFERENCES boards(slug),
    id text NOT NULL,
    definition text NOT NULL,
    PRIMARY KEY (board, id)
);

CREATE TABLE IF NOT EXISTS board_schema_policies (
    board text PRIMARY KEY REFERENCES boards(slug),
    strict boolean NOT NULL
);

CREATE TABLE IF NOT EXISTS board_entry_views (
    board text PRIMARY KEY REFERENCES boards(slug),
    definition text NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    board text NOT NULL REFERENCES boards(slug),
    payload json NOT NULL CHECK (json_typeof(payload) = 'object'),
    match_data jsonb NOT NULL CHECK (jsonb_typeof(match_data) = 'object'),
    posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    live boolean NOT NULL DEFAULT true,
    UNIQUE (board, id)
);

CREATE INDEX IF NOT EXISTS entries_live_order ON entries (board, id) WHERE live;
-- Serves pattern matching (match_data @> pattern) on any top-level key.
CREATE INDEX IF NOT EXISTS entries_match ON entries USING gin (match_data jsonb_path_ops) WHERE live;
-- Serves the Overview issue list; text and numeric issues are both stored as JSON strings.
CREATE INDEX IF NOT EXISTS entries_issue ON entries (board, (match_data ->> '"issue"'))
    WHERE jsonb_typeof(match_data -> '"issue"') = 'string';

ALTER TABLE entries ADD COLUMN IF NOT EXISTS reposted_from bigint REFERENCES entries(id);
ALTER TABLE entries ADD COLUMN IF NOT EXISTS expires_at timestamptz;
CREATE INDEX IF NOT EXISTS entries_reposts ON entries (board, reposted_from, id DESC) WHERE reposted_from IS NOT NULL;

CREATE INDEX IF NOT EXISTS entries_task ON entries (board,
    (CASE WHEN jsonb_typeof(match_data -> '"kind"')='string' THEN match_data ->> '"kind"' END),
    (md5(CASE WHEN jsonb_typeof(match_data -> '"task"')='string' THEN match_data ->> '"task"' END)));

CREATE TABLE IF NOT EXISTS events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    board text NOT NULL,
    token_id bigint NOT NULL,
    entry_id bigint NOT NULL,
    operation text NOT NULL CHECK (operation IN ('post', 'take')),
    at timestamptz NOT NULL DEFAULT clock_timestamp(),
    request_key bytea NOT NULL,
    inputs jsonb NOT NULL,
    FOREIGN KEY (board, token_id) REFERENCES tokens(board, id),
    FOREIGN KEY (board, entry_id) REFERENCES entries(board, id),
    UNIQUE (board, token_id, request_key)
);

CREATE INDEX IF NOT EXISTS events_board_order ON events (board, at DESC, id DESC);

CREATE INDEX IF NOT EXISTS events_entry_operation ON events (board, entry_id, operation);

CREATE INDEX IF NOT EXISTS events_token_activity ON events (board, token_id, at DESC);

CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY
);
