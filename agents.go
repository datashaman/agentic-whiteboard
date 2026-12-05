package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type tokenRecord struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Permissions  []string   `json:"permissions"`
	Current      bool       `json:"current,omitempty"`
	Revoked      bool       `json:"revoked"`
	LastActivity *time.Time `json:"lastActivity,omitempty"`
}

const tokenActivity = `(SELECT max(at) FROM events WHERE board=t.board AND token_id=t.id)
 FROM tokens t WHERE t.board=`

func (a *api) listAgents(w http.ResponseWriter, r *http.Request, access boardAccess) {
	a.writeTokens(w, r, access, true)
}

func (a *api) listBoardTokens(w http.ResponseWriter, r *http.Request, access boardAccess) {
	a.writeTokens(w, r, access, false)
}

func (a *api) writeTokens(w http.ResponseWriter, r *http.Request, access boardAccess, agentsOnly bool) {
	records, err := a.boardTokens(r.Context(), access.ID, agentsOnly)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	if !agentsOnly {
		for i := range records {
			records[i].Current = records[i].ID == strconv.FormatInt(access.tokenID, 10)
		}
	}
	writeJSON(w, http.StatusOK, records)
}

func (a *api) boardTokens(ctx context.Context, board string, agentsOnly bool) ([]tokenRecord, error) {
	suffix := " ORDER BY t.id"
	if agentsOnly {
		suffix = " AND t.id IN (SELECT token_id FROM agents)" + suffix
	}
	records := []tokenRecord{}
	if a.local != nil {
		rows, err := a.local.db.QueryContext(ctx, "SELECT t.id,t.actor,t.permissions,t.revoked,"+tokenActivity+"?"+suffix, board)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var v tokenRecord
			var perms string
			var at sql.NullInt64
			if err = rows.Scan(&v.ID, &v.Name, &perms, &v.Revoked, &at); err != nil {
				return nil, err
			}
			v.Permissions = strings.Split(perms, ",")
			if at.Valid {
				stamp := time.UnixMicro(at.Int64).UTC()
				v.LastActivity = &stamp
			}
			records = append(records, v)
		}
		if err = rows.Err(); err != nil {
			return nil, err
		}
	} else {
		rows, err := a.db.Query(ctx, "SELECT t.id::text,t.actor,t.permissions,t.revoked_at IS NOT NULL,"+tokenActivity+"$1"+suffix, board)
		if err != nil {
			return nil, err
		}
		records, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (tokenRecord, error) {
			var v tokenRecord
			err := row.Scan(&v.ID, &v.Name, &v.Permissions, &v.Revoked, &v.LastActivity)
			return v, err
		})
		if err != nil {
			return nil, err
		}
	}
	return records, nil
}

func (a *api) addAgent(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		Name string `json:"name"`
		Read bool   `json:"read"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	permissions := []string{"post", "take"}
	if input.Read {
		permissions = append(permissions, "read")
	}
	a.createBoardToken(w, r, access, input.Name, permissions, true)
}

func (a *api) addBoardToken(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		Name        string   `json:"name"`
		Permissions []string `json:"permissions"`
	}](w, r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	if len(input.Permissions) == 0 || len(input.Permissions) > 4 {
		writeFailure(w, r, invalidRequest("choose at least one permission: read, post, take, or manage"))
		return
	}
	var permissions []string
	for _, permission := range input.Permissions {
		if (permission != "read" && permission != "post" && permission != "take" && permission != "manage") || slices.Contains(permissions, permission) {
			writeFailure(w, r, invalidRequest("permissions must be distinct and drawn from read, post, take, and manage"))
			return
		}
		permissions = append(permissions, permission)
	}
	a.createBoardToken(w, r, access, input.Name, permissions, false)
}

func (a *api) createBoardToken(w http.ResponseWriter, r *http.Request, access boardAccess, name string, permissions []string, registeredAgent bool) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > 200 || strings.ContainsRune(name, 0) {
		writeFailure(w, r, invalidRequest("enter a name of up to 200 characters"))
		return
	}
	if access.Archived {
		writeFailure(w, r, boardArchived)
		return
	}
	token := rand.Text()
	digest := sha256.Sum256([]byte(token))
	id, err := a.issueBoardToken(r.Context(), access, name, permissions, digest[:], registeredAgent)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id, "token": token})
}

type tokenNameRows interface {
	Next() bool
	Scan(...any) error
	Err() error
}

func checkTokenName(rows tokenNameRows, name string, registeredAgent bool) error {
	for rows.Next() {
		var existing string
		if err := rows.Scan(&existing); err != nil {
			return err
		}
		if strings.EqualFold(strings.TrimSpace(existing), name) {
			if registeredAgent {
				return &apiError{http.StatusConflict, "agent_name_in_use", "An active agent already uses that name."}
			}
			return &apiError{http.StatusConflict, "token_name_in_use", "An active token already uses that name."}
		}
	}
	return rows.Err()
}

const activeTokenNames = "SELECT actor FROM tokens t WHERE t.board="

func (a *api) issueBoardToken(ctx context.Context, access boardAccess, name string, permissions []string, digest []byte, registeredAgent bool) (string, error) {
	var id string
	suffix := ""
	if registeredAgent {
		suffix = " AND t.id IN (SELECT token_id FROM agents)"
	}
	if a.local == nil {
		tx, err := a.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
		if err != nil {
			return "", err
		}
		defer tx.Rollback(ctx)
		var active int64
		err = tx.QueryRow(ctx, "SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE", access.ID, access.tokenID).Scan(&active)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", unauthorized
		}
		if err != nil {
			return "", err
		}
		// Serialize registrations on the board so concurrent requests cannot use the same name.
		if err = access.checkArchive(tx.QueryRow(ctx, boardState+" FOR NO KEY UPDATE", access.ID)); err != nil {
			return "", err
		}
		names, err := tx.Query(ctx, activeTokenNames+"$1 AND t.revoked_at IS NULL"+suffix, access.ID)
		if err != nil {
			return "", err
		}
		err = checkTokenName(names, name, registeredAgent)
		names.Close()
		if err != nil {
			return "", err
		}
		err = tx.QueryRow(ctx,
			"INSERT INTO tokens(board,actor,digest,permissions) VALUES($1,$2,$3,$4) RETURNING id::text",
			access.ID, name, digest, permissions).Scan(&id)
		if err == nil && registeredAgent {
			_, err = tx.Exec(ctx, "INSERT INTO agents(token_id) VALUES($1::text::bigint)", id)
		}
		if err != nil {
			return "", err
		}
		return id, tx.Commit(ctx)
	}
	tx, err := a.local.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var active int64
	err = tx.QueryRowContext(ctx, "SELECT id FROM tokens WHERE board=? AND id=? AND NOT revoked", access.ID, access.tokenID).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return "", unauthorized
	}
	if err != nil {
		return "", err
	}
	if err = access.checkArchive(tx.QueryRowContext(ctx, boardState, access.ID)); err != nil {
		return "", err
	}
	names, err := tx.QueryContext(ctx, activeTokenNames+"? AND NOT t.revoked"+suffix, access.ID)
	if err != nil {
		return "", err
	}
	err = checkTokenName(names, name, registeredAgent)
	names.Close()
	if err != nil {
		return "", err
	}
	err = tx.QueryRowContext(ctx, "INSERT INTO tokens(board,actor,digest,permissions) VALUES(?,?,?,?) RETURNING id", access.ID, name, digest, strings.Join(permissions, ",")).Scan(&id)
	if err != nil {
		return "", err
	}
	if registeredAgent {
		if _, err = tx.ExecContext(ctx, "INSERT INTO agents(token_id) VALUES(?)", id); err != nil {
			return "", err
		}
	}
	return id, tx.Commit()
}

func (a *api) revokeAgent(w http.ResponseWriter, r *http.Request, access boardAccess) {
	a.revokeToken(w, r, access, true)
}

func (a *api) revokeBoardToken(w http.ResponseWriter, r *http.Request, access boardAccess) {
	a.revokeToken(w, r, access, false)
}

func (a *api) revokeToken(w http.ResponseWriter, r *http.Request, access boardAccess, agentsOnly bool) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		writeFailure(w, r, invalidRequest("provide a valid token ID"))
		return
	}
	if id == access.tokenID {
		writeError(w, http.StatusConflict, "current_token", "Sign in with another Manage token to revoke your current token.")
		return
	}
	if err := a.revokeTokenAccess(r.Context(), access, id, agentsOnly); err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) revokeTokenAccess(ctx context.Context, access boardAccess, id int64, agentsOnly bool) error {
	guard := ""
	notFound := &apiError{http.StatusNotFound, "not_found", "token not found on this board"}
	if agentsOnly {
		guard = " AND id IN (SELECT token_id FROM agents)"
		notFound.Message = "agent not found on this board"
	}
	if a.local != nil {
		tx, err := a.local.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		var active bool
		err = tx.QueryRowContext(ctx, "SELECT NOT revoked FROM tokens WHERE board=? AND id=?", access.ID, access.tokenID).Scan(&active)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && !active) {
			return unauthorized
		}
		if err != nil {
			return err
		}
		result, err := tx.ExecContext(ctx, "UPDATE tokens SET revoked=1 WHERE id=? AND board=?"+guard, id, access.ID)
		if err != nil {
			return err
		}
		affected, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if affected == 0 {
			return notFound
		}
		return tx.Commit()
	}
	tx, err := a.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Serialize revocations so two managers cannot revoke each other concurrently.
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1, 59172))", access.ID); err != nil {
		return err
	}
	var active int64
	err = tx.QueryRow(ctx, "SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE", access.ID, access.tokenID).Scan(&active)
	if errors.Is(err, pgx.ErrNoRows) {
		return unauthorized
	}
	if err != nil {
		return err
	}
	result, err := tx.Exec(ctx, "UPDATE tokens SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1 AND board=$2"+guard, id, access.ID)
	if err != nil {
		return err
	}
	if result.RowsAffected() == 0 {
		return notFound
	}
	return tx.Commit(ctx)
}
