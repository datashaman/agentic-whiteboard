CREATE TABLE IF NOT EXISTS board_workflows (
    board text PRIMARY KEY REFERENCES boards(slug),
    definition text NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_runs (
    board text NOT NULL REFERENCES board_workflows(board),
    id text NOT NULL,
    title text NOT NULL,
    stage text NOT NULL,
    ready_at bigint,
    lease_until bigint,
    created_at bigint NOT NULL,
    state text NOT NULL,
    PRIMARY KEY (board, id)
);

CREATE INDEX IF NOT EXISTS workflow_run_order ON workflow_runs (board, created_at, id);
CREATE INDEX IF NOT EXISTS workflow_ready ON workflow_runs (board, stage, ready_at) WHERE ready_at IS NOT NULL;
