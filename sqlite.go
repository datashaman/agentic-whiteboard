package main

import (
	"bytes"
	"context"

	"database/sql"
	"database/sql/driver"

	"encoding/json"
	"errors"

	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"modernc.org/sqlite"
)

type localStore struct{ db *sql.DB }

// BEGIN IMMEDIATE serializes writers before they inspect the retry log or choose a claim.
func openLocal(ctx context.Context, path string) (*localStore, error) {
	uriPath := filepath.ToSlash(path)
	if filepath.VolumeName(path) != "" && !strings.HasPrefix(uriPath, "/") {
		uriPath = "/" + uriPath
	}
	u := url.URL{Scheme: "file", Path: uriPath, RawQuery: "_txlock=immediate&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		db.Close()
		return nil, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
 CREATE TABLE IF NOT EXISTS boards(slug TEXT PRIMARY KEY,name TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0,archive_generation INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS board_task_views(board TEXT PRIMARY KEY REFERENCES boards(slug),mode TEXT NOT NULL CHECK(mode IN ('off','typed','legacy')));
 CREATE TABLE IF NOT EXISTS tokens(id INTEGER PRIMARY KEY,board TEXT NOT NULL REFERENCES boards, actor TEXT NOT NULL, digest BLOB UNIQUE NOT NULL,permissions TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS agents(token_id INTEGER PRIMARY KEY REFERENCES tokens(id));
 CREATE TABLE IF NOT EXISTS board_schemas(board TEXT NOT NULL REFERENCES boards, id TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY(board,id));
 CREATE TABLE IF NOT EXISTS board_schema_policies(board TEXT PRIMARY KEY REFERENCES boards(slug),strict INTEGER NOT NULL CHECK(strict IN (0,1)));
 CREATE TABLE IF NOT EXISTS board_entry_views(board TEXT PRIMARY KEY REFERENCES boards(slug),definition TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY, board TEXT NOT NULL REFERENCES boards,payload BLOB NOT NULL, match_data TEXT NOT NULL, posted_at INTEGER NOT NULL,expires_at INTEGER,live INTEGER NOT NULL DEFAULT 1,reposted_from INTEGER REFERENCES entries);
 CREATE INDEX IF NOT EXISTS live_entries ON entries(board,id) WHERE live;
 CREATE INDEX IF NOT EXISTS entries_reposts ON entries(reposted_from) WHERE reposted_from IS NOT NULL;
 CREATE INDEX IF NOT EXISTS entries_task ON entries(board,`+localTextField("match_data", "kind")+`, `+localTextField("match_data", "task")+`);
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,board TEXT NOT NULL REFERENCES boards,token_id INTEGER NOT NULL REFERENCES tokens,entry_id INTEGER NOT NULL REFERENCES entries,operation TEXT NOT NULL,request_key BLOB NOT NULL,inputs TEXT NOT NULL,at INTEGER NOT NULL,UNIQUE(board,token_id,request_key));
 CREATE INDEX IF NOT EXISTS board_history ON events(board,at DESC,id DESC);
 CREATE INDEX IF NOT EXISTS events_entry_operation ON events(board,entry_id,operation);
 CREATE INDEX IF NOT EXISTS events_token_activity ON events(board,token_id,at DESC);`+workflowSQL+subscriptionsSQL)
	if err == nil {
		var hasPatternJSON bool
		err = tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pragma_table_info('outbound_subscriptions') WHERE name='pattern_json')").Scan(&hasPatternJSON)
		if err == nil && !hasPatternJSON {
			_, err = tx.ExecContext(ctx, "ALTER TABLE outbound_subscriptions ADD COLUMN pattern_json text")
		}
	}
	if err == nil {
		err = tx.Commit()
	}
	if err != nil {
		tx.Rollback()
		db.Close()
		return nil, err
	}
	return &localStore{db}, nil
}

func (s *localStore) authenticate(ctx context.Context, slug string, digest []byte) (boardAccess, error) {
	var a boardAccess
	var perms string
	err := s.db.QueryRowContext(ctx, `SELECT b.slug,b.name,t.actor,t.permissions,b.archived,t.id,b.archive_generation,coalesce(v.mode,'off') FROM tokens t JOIN boards b ON b.slug=t.board LEFT JOIN board_task_views v ON v.board=b.slug WHERE t.board=? AND t.digest=? AND NOT revoked`, slug, digest).Scan(&a.ID, &a.Name, &a.Actor, &perms, &a.Archived, &a.tokenID, &a.archiveGeneration, &a.TaskView)
	if errors.Is(err, sql.ErrNoRows) {
		err = unauthorized
	}
	a.Permissions = strings.Split(perms, ",")
	return a, err
}

func (s *localStore) createBoard(ctx context.Context, slug, name, actor string, digest []byte) (string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	r, err := tx.ExecContext(ctx, "INSERT INTO boards(slug,name) VALUES(?,?) ON CONFLICT(slug) DO NOTHING", slug, name)
	if err != nil {
		return "", err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return "", err
	}
	var id string
	if n == 1 {
		err = tx.QueryRowContext(ctx, "INSERT INTO tokens(board,actor,digest,permissions) VALUES(?,?,?,'post,read,take,manage') RETURNING id", slug, actor, digest).Scan(&id)
	} else {
		err = tx.QueryRowContext(ctx, "SELECT t.id FROM tokens t JOIN boards b ON b.slug=t.board WHERE b.slug=? AND b.name=? AND actor=? AND digest=? AND NOT revoked", slug, name, actor, digest).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			err = &apiError{409, "board_exists", "a whiteboard with this slug already exists on this server"}
		}
	}
	if err != nil {
		return "", err
	}
	return id, tx.Commit()
}

func (s *localStore) update(ctx context.Context, q string, args ...any) error {
	r, err := s.db.ExecContext(ctx, q, args...)
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err == nil && n == 0 {
		return errors.New("board or token not found")
	}
	return err
}

type localTx struct {
	*sql.Tx
	ctx   context.Context
	board string
}

type localQuery interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

const localFields = "e.id,e.payload,e.posted_at,e.expires_at,e.live"

func localEntry(row pgx.Row) (entry, error) {
	var e entry
	var payload []byte
	var posted int64
	var expiry *int64
	var live bool
	err := row.Scan(&e.ID, &payload, &posted, &expiry, &live)
	if errors.Is(err, sql.ErrNoRows) {
		err = pgx.ErrNoRows
	}
	e.Payload = payload
	e.PostedAt = time.UnixMicro(posted).UTC()
	if expiry != nil {
		at := time.UnixMicro(*expiry).UTC()
		e.ExpiresAt = &at
		e.Expired = live && !at.After(time.Now())
	}
	return e, err
}

func (s *localStore) byID(ctx context.Context, board string, id int64) (entry, error) {
	return localEntry(s.db.QueryRowContext(ctx, "SELECT "+localFields+" FROM entries e WHERE board=? AND id=?", board, id))
}

// Sort nested objects (including canonical surrogate keys) before comparing JSON text.
func sortedJSON(data json.RawMessage) (string, error) {
	var v any
	d := json.NewDecoder(strings.NewReader(string(data)))
	d.UseNumber()
	if err := d.Decode(&v); err != nil {
		return "", err
	}
	b, err := json.Marshal(v)
	return string(b), err
}

// Parse canonical fields with the same JSON depth and string semantics as Post.
func init() {
	sqlite.MustRegisterDeterministicScalarFunction("board_compare", 4, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		return compareLocal(args[0].(string), args[1].(string), args[2].(string), args[3].(string))
	})
	blank := regexp.MustCompile(blankTask)
	sqlite.MustRegisterDeterministicScalarFunction("board_task", 1, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		task, _ := args[0].(string)
		return strings.HasPrefix(task, `"`) && !blank.MatchString(task), nil
	})
	// A scan compares many entries against the same pattern. Share one immutable decode.
	type decodedPattern struct {
		raw    string
		fields map[string]json.RawMessage
	}
	var last atomic.Pointer[decodedPattern]
	sqlite.MustRegisterDeterministicScalarFunction("board_matches", 2, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		if args[1] == "{}" {
			return true, nil
		}
		var entry map[string]json.RawMessage
		if err := json.Unmarshal([]byte(args[0].(string)), &entry); err != nil {
			return nil, err
		}
		raw := args[1].(string)
		pattern := last.Load()
		if pattern == nil || pattern.raw != raw {
			pattern = &decodedPattern{raw: raw}
			if err := json.Unmarshal([]byte(raw), &pattern.fields); err != nil {
				return nil, err
			}
			if len(raw) <= 4096 {
				last.Store(pattern)
			}
		}
		for k, v := range pattern.fields {
			if !bytes.Equal(entry[k], v) {
				return false, nil
			}
		}
		return true, nil
	})
	sqlite.MustRegisterDeterministicScalarFunction("board_field", 2, func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
		var entry map[string]json.RawMessage
		if err := json.Unmarshal([]byte(args[0].(string)), &entry); err != nil {
			return nil, err
		}
		raw := entry[strconv.Quote(args[1].(string))]
		if len(raw) == 0 || raw[0] != '"' {
			return nil, nil
		}
		var value string
		err := json.Unmarshal(raw, &value)
		return value, err
	})
}

const localMatch = " FROM entries e WHERE board=? AND live AND (expires_at IS NULL OR expires_at>?) AND board_matches(match_data,?)"

func localFirst(ctx context.Context, q localQuery, board string, filter entryFilter) (entry, error) {
	p, err := sortedJSON(filter.pattern)
	if err != nil {
		return entry{}, err
	}
	condition, args := filter.condition([]any{board, time.Now().UnixMicro(), p}, true)
	return localEntry(q.QueryRowContext(ctx, "SELECT "+localFields+localMatch+condition+" ORDER BY e.id LIMIT 1", args...))
}

func (s *localStore) first(ctx context.Context, board string, filter entryFilter) (entry, error) {
	return localFirst(ctx, s.db, board, filter)
}

func (s *localStore) change(ctx context.Context, a boardAccess, key [32]byte, op string, inputs json.RawMessage, change func(*localTx) (entry, error)) (entry, error) {
	input, err := sortedJSON(inputs)
	if err != nil {
		return entry{}, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return entry{}, err
	}
	defer tx.Rollback()
	var active bool
	err = tx.QueryRowContext(ctx, "SELECT NOT revoked FROM tokens WHERE id=? AND board=?", a.tokenID, a.ID).Scan(&active)
	if err != nil {
		return entry{}, err
	}
	if !active {
		return entry{}, unauthorized
	}
	var recordedOp, recordedInputs string
	var id int64
	err = tx.QueryRowContext(ctx, "SELECT operation,inputs,entry_id FROM events WHERE board=? AND token_id=? AND request_key=?", a.ID, a.tokenID, key[:]).Scan(&recordedOp, &recordedInputs, &id)
	if err == nil {
		if recordedOp != op || recordedInputs != input {
			return entry{}, &apiError{409, "request_conflict", "this request ID already has a different outcome"}
		}
		return localEntry(tx.QueryRowContext(ctx, "SELECT "+localFields+" FROM entries e WHERE board=? AND id=?", a.ID, id))
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return entry{}, err
	}
	if err = a.checkArchive(tx.QueryRowContext(ctx, boardState, a.ID)); err != nil {
		return entry{}, err
	}
	e, err := change(&localTx{tx, ctx, a.ID})
	if err != nil {
		return entry{}, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO events(board,token_id,entry_id,operation,request_key,inputs,at) VALUES(?,?,?,?,?,?,?)", a.ID, a.tokenID, e.ID, op, key[:], input, time.Now().UnixMicro())
	if err != nil {
		return entry{}, err
	}
	if op == "post" {
		err = enqueueDeliveries(func(query string, args ...any) error {
			_, err := tx.ExecContext(ctx, query, args...)
			return err
		}, a.ID, e, true)
		if err != nil {
			return entry{}, err
		}
	}
	return e, tx.Commit()
}

const localReturning = " RETURNING id,payload,posted_at,expires_at,live"

func (t *localTx) post(payload, match json.RawMessage, expires *time.Time) (entry, error) {
	m, err := sortedJSON(match)
	if err != nil {
		return entry{}, err
	}
	var at any
	if expires != nil {
		at = expires.UnixMicro()
	}
	return localEntry(t.QueryRowContext(t.ctx, "INSERT INTO entries(board,payload,match_data,posted_at,expires_at) VALUES(?,?,?,?,?)"+localReturning, t.board, []byte(payload), m, time.Now().UnixMicro(), at))
}

func (t *localTx) repost(id int64) (entry, error) {
	e, err := localEntry(t.QueryRowContext(t.ctx, "INSERT INTO entries(board,payload,match_data,reposted_from,posted_at,expires_at) SELECT board,payload,match_data,id,?,expires_at FROM entries WHERE board=? AND id=? AND NOT live"+localReturning, time.Now().UnixMicro(), t.board, id))
	if err == nil && e.Expired {
		return entry{}, entryExpired
	}
	return e, err
}

func (t *localTx) take(target string, filter entryFilter) (entry, error) {
	if target != "" {
		id, err := strconv.ParseInt(target, 10, 64)
		var live bool
		if err != nil || id < 1 || strconv.FormatInt(id, 10) != target {
			return entry{}, &apiError{404, "not_found", "entry not found on this board"}
		}
		err = t.QueryRowContext(t.ctx, "SELECT live FROM entries WHERE board=? AND id=?", t.board, id).Scan(&live)
		if errors.Is(err, sql.ErrNoRows) {
			return entry{}, &apiError{404, "not_found", "entry not found on this board"}
		}
		if err != nil {
			return entry{}, err
		}
		if !live {
			return entry{}, &apiError{409, "already_taken", "this entry has already been taken"}
		}
	}
	for {
		id := target
		if id == "" {
			candidate, err := localFirst(t.ctx, t, t.board, filter)
			if err != nil {
				return entry{}, err
			}
			id = candidate.ID
		}
		e, err := localEntry(t.QueryRowContext(t.ctx, "UPDATE entries SET live=0 WHERE board=? AND id=? AND live AND (expires_at IS NULL OR expires_at>?)"+localReturning, t.board, id, time.Now().UnixMicro()))
		if !errors.Is(err, pgx.ErrNoRows) {
			return e, err
		}
		if target != "" {
			return entry{}, entryExpired
		}
	}
}

func (s *localStore) checkArchive(ctx context.Context, a boardAccess) error {
	return a.checkArchive(s.db.QueryRowContext(ctx, boardState, a.ID))
}

func (s *localStore) post(ctx context.Context, a boardAccess, key [32]byte, inputs, payload, match json.RawMessage, expiry *time.Time) (entry, error) {
	return s.change(ctx, a, key, "post", inputs, func(t *localTx) (entry, error) {
		if err := t.validatePost(payload, false); err != nil {
			return entry{}, err
		}
		return t.post(payload, match, expiry)
	})
}

func (s *localStore) repost(ctx context.Context, a boardAccess, key [32]byte, inputs json.RawMessage, id int64) (entry, error) {
	return s.change(ctx, a, key, "post", inputs, func(t *localTx) (entry, error) {
		e, err := t.repost(id)
		if err == nil {
			err = t.validatePost(e.Payload, true)
		}
		return e, err
	})
}

func (t *localTx) validatePost(payload json.RawMessage, repost bool) error {
	return validatePostSchema(func(query string, args ...any) pgx.Row {
		return t.QueryRowContext(t.ctx, query, args...)
	}, t.board, payload, repost)
}

func (s *localStore) take(_ context.Context, ctx context.Context, a boardAccess, key [32]byte, inputs, _ json.RawMessage, id string, filter entryFilter) (entry, error) {
	return s.change(ctx, a, key, "take", inputs, func(t *localTx) (entry, error) { return t.take(id, filter) })
}
