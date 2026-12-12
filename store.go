package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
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

type databaseQueries struct {
	row  func(string, ...any) pgx.Row
	exec func(string, ...any) error
}

func (a *api) queries(ctx context.Context) databaseQueries {
	if a.local != nil {
		return databaseQueries{func(q string, args ...any) pgx.Row { return a.local.db.QueryRowContext(ctx, q, args...) }, func(q string, args ...any) error {
			_, err := a.local.db.ExecContext(ctx, q, args...)
			return err
		}}
	}
	return databaseQueries{func(q string, args ...any) pgx.Row { return a.db.QueryRow(ctx, q, args...) }, func(q string, args ...any) error {
		_, err := a.db.Exec(ctx, q, args...)
		return err
	}}
}

func (a *api) changeBoard(ctx context.Context, board string, access *boardAccess, activeOnly bool, change func(databaseQueries) error) error {
	if a.local != nil {
		tx, err := a.local.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		q := databaseQueries{func(query string, args ...any) pgx.Row { return tx.QueryRowContext(ctx, query, args...) }, func(query string, args ...any) error {
			_, err := tx.ExecContext(ctx, query, args...)
			return err
		}}
		if access == nil {
			if err := q.row("SELECT slug FROM boards WHERE slug=$1", board).Scan(new(string)); err != nil {
				return err
			}
		} else {
			var valid bool
			if err := q.row("SELECT EXISTS (SELECT 1 FROM tokens WHERE board=$1 AND id=$2 AND NOT revoked)", board, access.tokenID).Scan(&valid); err != nil {
				return err
			}
			if !valid {
				return unauthorized
			}
			if activeOnly {
				if err := access.checkArchive(q.row(boardState, board)); err != nil {
					return err
				}
			}
		}
		if err := change(q); err != nil {
			return err
		}
		return tx.Commit()
	}
	return pgx.BeginFunc(ctx, a.db, func(tx pgx.Tx) error {
		q := databaseQueries{func(query string, args ...any) pgx.Row { return tx.QueryRow(ctx, query, args...) }, func(query string, args ...any) error {
			_, err := tx.Exec(ctx, query, args...)
			return err
		}}
		if access != nil {
			err := q.row("SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE",
				board, access.tokenID).Scan(new(int64))
			if noQueryRows(err) {
				return unauthorized
			}
			if err != nil {
				return err
			}
		}
		// Serialize management edits and coordinate them with entry mutations.
		if activeOnly && access != nil {
			if err := access.checkArchive(q.row(boardState+" FOR NO KEY UPDATE", board)); err != nil {
				return err
			}
		} else if err := q.row("SELECT slug FROM boards WHERE slug=$1 FOR NO KEY UPDATE", board).Scan(new(string)); err != nil {
			return err
		}
		return change(q)
	})
}

func noQueryRows(err error) bool {
	return errors.Is(err, sql.ErrNoRows) || errors.Is(err, pgx.ErrNoRows)
}

func (a *api) databaseTime(q databaseQueries) (time.Time, error) {
	if a.local != nil {
		return time.Now(), nil
	}
	var micros int64
	err := q.row("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint").Scan(&micros)
	return time.UnixMicro(micros), err
}
