package main

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type entryStore interface {
	first(context.Context, string, entryFilter) (entry, error)
	byID(context.Context, string, int64) (entry, error)
	post(ctx context.Context, access boardAccess, key [32]byte, inputs, payload, match json.RawMessage, expiry *time.Time) (entry, error)
	repost(ctx context.Context, access boardAccess, key [32]byte, inputs json.RawMessage, id int64) (entry, error)
	take(requestCtx, ctx context.Context, access boardAccess, key [32]byte, inputs, legacy json.RawMessage, id string, filter entryFilter) (entry, error)
	checkArchive(context.Context, boardAccess) error
}

type postgresEntries struct{ db *pgxpool.Pool }

func (s postgresEntries) first(ctx context.Context, board string, filter entryFilter) (entry, error) {
	condition, args := filter.condition([]any{board, filter.pattern}, false)
	return scanEntry(s.db.QueryRow(ctx, "SELECT "+entryFields+filterEntries+condition+entryOrder+"LIMIT 1", args...))
}

func (s postgresEntries) byID(ctx context.Context, board string, id int64) (entry, error) {
	return scanEntry(s.db.QueryRow(ctx, "SELECT "+entryFields+" FROM entries WHERE board=$1 AND id=$2", board, id))
}

func (s postgresEntries) checkArchive(ctx context.Context, a boardAccess) error {
	return a.checkArchive(s.db.QueryRow(ctx, boardState, a.ID))
}

func (s postgresEntries) take(requestCtx, ctx context.Context, access boardAccess, key [32]byte, inputs, legacy json.RawMessage, id string, filter entryFilter) (entry, error) {
	return s.mutate(requestCtx, ctx, access, key, "take", inputs, legacy, func(ctx context.Context, tx pgx.Tx) (entry, error) {
		if id != "" {
			return takeExact(ctx, tx, access.ID, id)
		}
		return takePattern(ctx, tx, access.ID, filter)
	})
}

func (s postgresEntries) post(ctx context.Context, access boardAccess, key [32]byte, inputs json.RawMessage, payload, match json.RawMessage, expiresAt *time.Time) (entry, error) {
	return s.mutate(ctx, ctx, access, key, "post", inputs, nil, func(ctx context.Context, tx pgx.Tx) (entry, error) {
		if err := validatePostSchema(func(q string, args ...any) pgx.Row { return tx.QueryRow(ctx, q, args...) }, access.ID, payload, false); err != nil {
			return entry{}, err
		}
		return scanEntry(tx.QueryRow(ctx, `
			INSERT INTO entries (board, payload, match_data, expires_at) VALUES ($1, $2, $3, $4)
			RETURNING `+entryFields, access.ID, payload, match, expiresAt))
	})
}

func (s postgresEntries) repost(ctx context.Context, access boardAccess, key [32]byte, inputs json.RawMessage, id int64) (entry, error) {
	return s.mutate(ctx, ctx, access, key, "post", inputs, nil, func(ctx context.Context, tx pgx.Tx) (entry, error) {
		result, err := scanEntry(tx.QueryRow(ctx, `
			INSERT INTO entries (board, payload, match_data, reposted_from, expires_at)
			SELECT board, payload, match_data, id, expires_at FROM entries
			WHERE board = $1 AND id = $2 AND NOT live
			RETURNING `+entryFields, access.ID, id))
		if err == nil && result.Expired {
			return entry{}, entryExpired
		}
		if err == nil {
			err = validatePostSchema(func(q string, args ...any) pgx.Row { return tx.QueryRow(ctx, q, args...) }, access.ID, result.Payload, true)
		}
		return result, err
	})
}
