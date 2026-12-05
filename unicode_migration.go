package main

import (
	"context"
	"encoding/json"

	"github.com/jackc/pgx/v5"
)

func migrateUnicode(ctx context.Context, tx pgx.Tx) error {
	tag, err := tx.Exec(ctx, "INSERT INTO schema_migrations VALUES ('unicode-matching') ON CONFLICT DO NOTHING")
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}

	// The old log kept only the lossy pattern. Retain its replay semantics for
	// those historical Takes without permitting a second claim.
	if _, err := tx.Exec(ctx, `UPDATE events SET inputs = jsonb_build_object('legacyTake', inputs)
		WHERE operation = 'take' AND strpos((inputs -> 'pattern')::text, '�') > 0`); err != nil {
		return err
	}

	var cursor int64
	for {
		var id int64
		var payload json.RawMessage
		err := tx.QueryRow(ctx, `SELECT id, payload FROM entries
			WHERE id > $1 AND payload::text ~ '\\u[dD]' ORDER BY id LIMIT 1`, cursor).Scan(&id, &payload)
		if err == pgx.ErrNoRows {
			return nil
		}
		if err != nil {
			return err
		}
		cursor = id
		if !hasUnpairedSurrogate(payload) {
			continue
		}
		match, err := canonicalObject(payload, "payload")
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "UPDATE entries SET match_data = $1 WHERE id = $2", match, id); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE events ev SET inputs = CASE WHEN en.expires_at IS NULL THEN en.match_data
			ELSE jsonb_set(ev.inputs, '{payload}', en.match_data) END
			FROM entries en WHERE en.id = $1 AND en.reposted_from IS NULL
			AND ev.entry_id = en.id AND ev.operation = 'post'`, id)
		if err != nil {
			return err
		}
	}
}
