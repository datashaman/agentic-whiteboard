package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type entry struct {
	ID           string             `json:"id"`
	Payload      json.RawMessage    `json:"payload"`
	PostedAt     time.Time          `json:"postedAt"`
	ExpiresAt    *time.Time         `json:"expiresAt,omitempty"`
	Expired      bool               `json:"expired,omitempty"`
	Presentation *entryPresentation `json:"presentation,omitempty"`
}

const expiryFields = "expires_at, (live AND expires_at IS NOT NULL AND expires_at <= statement_timestamp())"
const entryFields = "id::text, payload, posted_at, " + expiryFields

const filterEntries = `
	FROM entries
	WHERE board = $1 AND live
	AND (expires_at IS NULL OR expires_at > statement_timestamp())
	-- Patterns hold only top-level scalars, where containment is exact equality.
	AND entries.match_data @> $2::jsonb
`

const entryOrder = " ORDER BY entries.id "

func scanEntry(row pgx.Row) (entry, error) {
	var result entry
	err := row.Scan(&result.ID, &result.Payload, &result.PostedAt, &result.ExpiresAt, &result.Expired)
	result.normalizeTimes()
	return result, err
}

func (e *entry) normalizeTimes() {
	e.PostedAt = e.PostedAt.UTC()
	if e.ExpiresAt != nil {
		*e.ExpiresAt = e.ExpiresAt.UTC()
	}
}

func (a *api) browse(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[filterInput](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	filter, err := input.parse()
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	cursor, err := pageCursor(r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	var view *entryViewConfig
	if r.URL.Query().Get("view") == "1" {
		view, err = a.entryView(r.Context(), access.ID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}
	if a.local != nil {
		a.browseLocal(w, r, access.ID, filter, cursor, view)
		return
	}
	scope, args, err := a.recordScope(r, "entries", []any{access.ID, filter.pattern, cursor, pageSize + 1})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	fields, summary := listFields(r)
	if view != nil {
		fields = "match_data"
	}
	condition, args := filter.condition(args, false)
	rows, err := a.db.Query(r.Context(),
		"SELECT id::text, "+fields+", posted_at, "+expiryFields+filterEntries+" AND id > $3"+scope+condition+entryOrder+"LIMIT $4", args...)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (entry, error) {
		result, err := scanEntry(row)
		if err == nil {
			err = prepareBrowseEntry(&result, view, summary, false)
		}
		return result, err
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeBrowsePage(w, entries, view)
}

func prepareBrowseEntry(e *entry, view *entryViewConfig, summary, local bool) error {
	var err error
	if view != nil {
		e.Presentation = view.project(e.Payload)
	}
	if view != nil || (summary && local) {
		e.Payload, err = localSummary(e.Payload)
	} else if summary {
		e.Payload, err = decodeSummary(e.Payload)
	}
	return err
}

func writeBrowsePage(w http.ResponseWriter, entries []entry, view *entryViewConfig) {
	type viewHeader struct {
		Name    string   `json:"name"`
		Columns []string `json:"columns"`
	}
	var header *viewHeader
	if view != nil {
		header = &viewHeader{view.Name, append([]string{}, view.Columns...)}
	}
	var next string
	if len(entries) > pageSize {
		entries = entries[:pageSize]
		next = entries[pageSize-1].ID
	}
	writeJSON(w, http.StatusOK, struct {
		Entries    []entry     `json:"entries"`
		NextCursor string      `json:"nextCursor,omitempty"`
		View       *viewHeader `json:"view,omitempty"`
	}{Entries: entries, NextCursor: next, View: header})
}

func (a *api) entryDetails(w http.ResponseWriter, r *http.Request, access boardAccess) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != r.PathValue("id") {
		writeError(w, http.StatusNotFound, "not_found", "entry not found on this board")
		return
	}
	result, err := a.store.byID(r.Context(), access.ID, id)
	if errors.Is(err, pgx.ErrNoRows) {
		writeError(w, http.StatusNotFound, "not_found", "entry not found on this board")
		return
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func canonicalPattern(pattern json.RawMessage) (json.RawMessage, error) {
	if pattern == nil {
		return json.RawMessage("{}"), nil
	}
	canonical, err := canonicalObject(pattern, "pattern")
	if err != nil {
		return nil, err
	}
	// Scalars only, so entries_match answers patterns exactly. Nested values belong in where.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(canonical, &fields); err != nil {
		return nil, err
	}
	for _, value := range fields {
		if value[0] == '{' || value[0] == '[' {
			return nil, invalidRequest("pattern values must be strings, numbers, booleans or null; use where for nested fields")
		}
	}
	return canonical, nil
}

func (a *api) post(w http.ResponseWriter, r *http.Request, access boardAccess) {
	key, err := requestKey(r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	input, err := decodeRequest[struct {
		Payload   json.RawMessage `json:"payload"`
		ExpiresAt *string         `json:"expiresAt"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	match, err := canonicalObject(input.Payload, "payload")
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	inputs := match
	var expiresAt *time.Time
	if input.ExpiresAt != nil {
		at, err := time.Parse(time.RFC3339Nano, *input.ExpiresAt)
		at = at.UTC().Truncate(time.Microsecond)
		if err != nil || at.Year() < 1 || at.Year() > 9999 {
			writeFailure(w, r, invalidRequest("expiresAt must be an RFC 3339 timestamp"))
			return
		}
		expiresAt = &at
		inputs, err = json.Marshal(struct {
			Payload   json.RawMessage `json:"payload"`
			ExpiresAt time.Time       `json:"expiresAt"`
		}{Payload: match, ExpiresAt: at})
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}
	result, err := a.store.post(r.Context(), access, key, inputs, input.Payload, match, expiresAt)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	a.wakeups.signal(access.ID)
	writeJSON(w, http.StatusCreated, result)
}

func (a *api) repost(w http.ResponseWriter, r *http.Request, access boardAccess) {
	if !slices.Contains(access.Permissions, "post") {
		writeError(w, http.StatusForbidden, "forbidden", "post permission is required")
		return
	}
	key, err := requestKey(r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	if _, err := decodeRequest[struct{}](w, r); err != nil {
		writeFailure(w, r, err)
		return
	}
	notFound := &apiError{http.StatusNotFound, "not_found", "taken entry not found on this board"}
	source := r.PathValue("id")
	id, err := strconv.ParseInt(source, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != source {
		writeFailure(w, r, notFound)
		return
	}

	// Repost inputs have their own shape in the idempotency log. The event
	// remains a Post so existing history clients see the new entry as usual.
	inputs := json.RawMessage(`{"repost":` + strconv.Quote(source) + `}`)
	result, err := a.store.repost(r.Context(), access, key, inputs, id)
	if errors.Is(err, pgx.ErrNoRows) {
		err = notFound
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	a.wakeups.signal(access.ID)
	writeJSON(w, http.StatusCreated, result)
}

func requestKey(r *http.Request) ([32]byte, error) {
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) != 1 || strings.TrimSpace(keys[0]) == "" {
		return [32]byte{}, invalidRequest("provide one nonempty Idempotency-Key header")
	}
	return sha256.Sum256([]byte(keys[0])), nil
}

func (a postgresEntries) mutate(
	requestCtx, ctx context.Context, access boardAccess, key [32]byte, operation string, inputs, legacyInputs json.RawMessage,
	change func(context.Context, pgx.Tx) (entry, error),
) (entry, error) {
	tx, err := a.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return entry{}, err
	}
	defer func() { _ = tx.Rollback(requestCtx) }()

	var activeID int64
	err = tx.QueryRow(ctx, `
		SELECT id FROM tokens WHERE board = $1 AND id = $2 AND revoked_at IS NULL FOR SHARE
	`, access.ID, access.tokenID).Scan(&activeID)
	if errors.Is(err, pgx.ErrNoRows) {
		return entry{}, unauthorized
	}
	if err != nil {
		return entry{}, err
	}

	// Concurrent uses of the same key must see the committed outcome before selecting an entry.
	if _, err := tx.Exec(ctx, `
		SELECT pg_advisory_xact_lock(hashtextextended(encode($1::bytea, 'hex'), $2))
	`, key[:], access.tokenID); err != nil {
		return entry{}, err
	}
	var result entry
	var sameInputs bool
	err = tx.QueryRow(ctx, `
		SELECT ev.operation = $4 AND (ev.inputs = $5::jsonb OR COALESCE(ev.inputs -> 'legacyTake' = $6::jsonb, false)),
			en.id::text, en.payload, en.posted_at, `+expiryFields+`
		FROM events ev JOIN entries en ON en.board = ev.board AND en.id = ev.entry_id
		WHERE ev.board = $1 AND ev.token_id = $2 AND ev.request_key = $3
	`, access.ID, access.tokenID, key[:], operation, inputs, legacyInputs).
		Scan(&sameInputs, &result.ID, &result.Payload, &result.PostedAt, &result.ExpiresAt, &result.Expired)
	switch {
	case err == nil:
		if !sameInputs {
			return entry{}, &apiError{http.StatusConflict, "request_conflict", "this request ID already has a different outcome"}
		}
		result.normalizeTimes()
	case errors.Is(err, pgx.ErrNoRows):
		// Hold a shared lock until commit so archiving waits for mutations already in progress.
		if err := access.checkArchive(tx.QueryRow(ctx, boardState+" FOR SHARE", access.ID)); err != nil {
			return entry{}, err
		}
		result, err = change(ctx, tx)
		if err != nil {
			return entry{}, err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO events (board, token_id, entry_id, operation, request_key, inputs)
			VALUES ($1, $2, $3::text::bigint, $4, $5, $6)
		`, access.ID, access.tokenID, result.ID, operation, key[:], inputs)
		if err != nil {
			return entry{}, err
		}
		if operation == "post" {
			err = enqueueDeliveries(func(query string, args ...any) error {
				_, err := tx.Exec(ctx, query, args...)
				return err
			}, access.ID, result, false)
			if err != nil {
				return entry{}, err
			}
		}
	default:
		return entry{}, err
	}

	// Once an attempt has recorded an outcome, commit under the HTTP request's lifetime.
	return result, tx.Commit(requestCtx)
}

func (a *api) read(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		filterInput
		WaitMs json.RawMessage `json:"waitMs"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	filter, err := input.parse()
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	wait, err := parseWait(input.WaitMs)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	result, err := a.waitForEntry(r.Context(), access.ID, wait, func(ctx context.Context) (entry, error) {
		if wait > 0 {
			if _, err := a.authenticate(ctx, access.ID, r.Header.Get("Authorization")); err != nil {
				return entry{}, err
			}
		}
		return a.store.first(ctx, access.ID, filter)
	})
	writeLookup(w, r, result, err)
}

func writeLookup(w http.ResponseWriter, r *http.Request, result entry, err error) {
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		w.WriteHeader(http.StatusNoContent)
	case err != nil:
		writeFailure(w, r, err)
	default:
		writeJSON(w, http.StatusOK, result)
	}
}

func (a *api) take(w http.ResponseWriter, r *http.Request, access boardAccess) {
	key, err := requestKey(r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	input, err := decodeRequest[struct {
		filterInput
		EntryID json.RawMessage `json:"entryId"`
		WaitMs  json.RawMessage `json:"waitMs"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	hasFilter := input.Pattern != nil || input.Where != nil
	if hasFilter == (input.EntryID != nil) {
		writeFailure(w, r, invalidRequest("provide entryId or a filter with pattern, where, or both"))
		return
	}

	wait, err := parseWait(input.WaitMs)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	var entryID string
	var filter entryFilter
	if input.EntryID != nil {
		if err := json.Unmarshal(input.EntryID, &entryID); err != nil || entryID == "" {
			writeFailure(w, r, invalidRequest("entryId must be a nonempty string"))
			return
		}
	} else {
		filter, err = input.parse()
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}
	inputs := struct {
		Pattern json.RawMessage `json:"pattern,omitempty"`
		Where   *entryClause    `json:"where,omitempty"`
		EntryID string          `json:"entryId,omitempty"`
		WaitMs  int64           `json:"waitMs"`
	}{Pattern: filter.pattern, Where: filter.where, WaitMs: wait.Milliseconds()}
	if entryID != "" {
		inputs.EntryID = strconv.Quote(entryID)
		wait = 0
	}
	replayInputs, err := json.Marshal(inputs)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	legacyInputs := replayInputs
	if hasUnpairedSurrogate(input.Pattern) {
		inputs.Pattern, err = legacyObject(input.Pattern, "pattern")
		if err == nil {
			legacyInputs, err = json.Marshal(inputs)
		}
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}
	result, err := a.waitForEntry(r.Context(), access.ID, wait, func(ctx context.Context) (entry, error) {
		return a.store.take(r.Context(), ctx, access, key, replayInputs, legacyInputs, entryID, filter)
	})
	if wait > 0 && errors.Is(err, pgx.ErrNoRows) {
		if archiveErr := a.store.checkArchive(r.Context(), access); archiveErr != nil {
			err = archiveErr
		}
	}
	writeLookup(w, r, result, err)
}

var entryExpired = &apiError{http.StatusConflict, "entry_expired", "This entry's availability deadline has passed."}

func takePattern(ctx context.Context, tx pgx.Tx, board string, filter entryFilter) (entry, error) {
	condition, args := filter.condition([]any{board, filter.pattern}, false)
	for {
		// Waiting on the first candidate preserves order if a concurrent take rolls back.
		var id int64
		err := tx.QueryRow(ctx, "SELECT id "+filterEntries+condition+entryOrder+"LIMIT 1 FOR UPDATE", args...).Scan(&id)
		if err != nil {
			return entry{}, err
		}
		result, err := claimLockedEntry(ctx, tx, board, id)
		if !errors.Is(err, pgx.ErrNoRows) {
			return result, err
		}
		// The first candidate expired while waiting for its lock. Look for the next match.
	}
}

func takeExact(ctx context.Context, tx pgx.Tx, board, entryID string) (entry, error) {
	notFound := &apiError{http.StatusNotFound, "not_found", "entry not found on this board"}
	id, err := strconv.ParseInt(entryID, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != entryID {
		return entry{}, notFound
	}
	var live bool
	err = tx.QueryRow(ctx, "SELECT live FROM entries WHERE board = $1 AND id = $2 FOR UPDATE", board, id).Scan(&live)
	if errors.Is(err, pgx.ErrNoRows) {
		return entry{}, notFound
	}
	if err != nil {
		return entry{}, err
	}
	if !live {
		return entry{}, &apiError{http.StatusConflict, "already_taken", "this entry has already been taken"}
	}
	result, err := claimLockedEntry(ctx, tx, board, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return entry{}, entryExpired
	}
	return result, err
}

func claimLockedEntry(ctx context.Context, tx pgx.Tx, board string, id int64) (entry, error) {
	return scanEntry(tx.QueryRow(ctx, `
		UPDATE entries SET live = false WHERE board = $1 AND id = $2
		AND (expires_at IS NULL OR expires_at > clock_timestamp())
		RETURNING `+entryFields, board, id))
}

func parseWait(raw json.RawMessage) (time.Duration, error) {
	if raw == nil {
		return 0, nil
	}
	milliseconds, err := strconv.Atoi(string(raw))
	if err != nil || milliseconds < 0 || milliseconds > 30000 {
		return 0, invalidRequest("waitMs must be an integer from 0 through 30000")
	}
	return time.Duration(milliseconds) * time.Millisecond, nil
}

func waitForEntry(ctx context.Context, wait time.Duration, wake <-chan struct{}, attempt func(context.Context) (entry, error)) (entry, error) {
	if wait == 0 {
		return attempt(ctx)
	}
	waitCtx, stop := context.WithTimeout(ctx, wait)
	defer stop()
	for waitCtx.Err() == nil {
		attemptCtx, cancel := context.WithTimeout(waitCtx, 250*time.Millisecond)
		result, err := attempt(attemptCtx)
		shortTimeout := errors.Is(attemptCtx.Err(), context.DeadlineExceeded) && errors.Is(err, context.DeadlineExceeded)
		cancel()
		if !errors.Is(err, pgx.ErrNoRows) && !shortTimeout {
			return result, err
		}
		delay := time.Second
		if shortTimeout {
			delay = 100 * time.Millisecond
		}
		timer := time.NewTimer(delay)
		select {
		case <-waitCtx.Done():
		case <-wake:
		case <-timer.C:
		}
		timer.Stop()
	}
	if err := ctx.Err(); err != nil {
		return entry{}, err
	}
	// Check once at the deadline, including Posts committed during the last sleep.
	finalCtx, cancel := context.WithTimeout(ctx, 25*time.Millisecond)
	defer cancel()
	result, err := attempt(finalCtx)
	if ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
		return entry{}, &apiError{http.StatusServiceUnavailable, "lookup_timed_out", "The final lookup could not complete. Retry the request."}
	}
	return result, err
}
