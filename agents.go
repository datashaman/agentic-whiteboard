package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

type agent struct {
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Permissions  []string   `json:"permissions"`
	Revoked      bool       `json:"revoked"`
	LastActivity *time.Time `json:"lastActivity,omitempty"`
}

const agentActivity = `(SELECT max(at) FROM events WHERE board=t.board AND token_id=t.id)
 FROM agents JOIN tokens t ON t.id=agents.token_id WHERE t.board=`

func (a *api) listAgents(w http.ResponseWriter, r *http.Request, access boardAccess) {
	agents := []agent{}
	if a.local != nil {
		rows, err := a.local.db.QueryContext(r.Context(), "SELECT t.id,t.actor,t.permissions,t.revoked,"+agentActivity+"? ORDER BY t.id", access.ID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		defer rows.Close()
		for rows.Next() {
			var v agent
			var perms string
			var at sql.NullInt64
			if err = rows.Scan(&v.ID, &v.Name, &perms, &v.Revoked, &at); err != nil {
				writeFailure(w, r, err)
				return
			}
			v.Permissions = strings.Split(perms, ",")
			if at.Valid {
				stamp := time.UnixMicro(at.Int64).UTC()
				v.LastActivity = &stamp
			}
			agents = append(agents, v)
		}
		if err = rows.Err(); err != nil {
			writeFailure(w, r, err)
			return
		}
	} else {
		rows, err := a.db.Query(r.Context(), "SELECT t.id::text,t.actor,t.permissions,t.revoked_at IS NOT NULL,"+agentActivity+"$1 ORDER BY t.id", access.ID)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		agents, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (agent, error) {
			var v agent
			err := row.Scan(&v.ID, &v.Name, &v.Permissions, &v.Revoked, &v.LastActivity)
			return v, err
		})
		if err != nil {
			writeFailure(w, r, err)
			return
		}
	}
	writeJSON(w, http.StatusOK, agents)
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
	input.Name = strings.TrimSpace(input.Name)
	if input.Name == "" || utf8.RuneCountInString(input.Name) > 200 || strings.ContainsRune(input.Name, 0) {
		writeFailure(w, r, invalidRequest("enter an agent name of up to 200 characters"))
		return
	}
	if access.Archived {
		writeFailure(w, r, boardArchived)
		return
	}
	permissions := []string{"post", "take"}
	if input.Read {
		permissions = append(permissions, "read")
	}
	token := rand.Text()
	digest := sha256.Sum256([]byte(token))
	id, err := a.issueAgent(r.Context(), access, input.Name, permissions, digest[:])
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]string{"id": id, "token": token})
}

type agentNameRows interface {
	Next() bool
	Scan(...any) error
	Err() error
}

func checkAgentName(rows agentNameRows, name string) error {
	for rows.Next() {
		var existing string
		if err := rows.Scan(&existing); err != nil {
			return err
		}
		if strings.EqualFold(strings.TrimSpace(existing), name) {
			return &apiError{http.StatusConflict, "agent_name_in_use", "An active agent already uses that name."}
		}
	}
	return rows.Err()
}

const activeAgentNames = "SELECT actor FROM agents JOIN tokens t ON t.id=agents.token_id WHERE t.board="

func (a *api) issueAgent(ctx context.Context, access boardAccess, name string, permissions []string, digest []byte) (string, error) {
	var id string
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
		names, err := tx.Query(ctx, activeAgentNames+"$1 AND t.revoked_at IS NULL", access.ID)
		if err != nil {
			return "", err
		}
		err = checkAgentName(names, name)
		names.Close()
		if err != nil {
			return "", err
		}
		err = tx.QueryRow(ctx, `WITH issued AS (
            INSERT INTO tokens(board,actor,digest,permissions) VALUES($1,$2,$3,$4) RETURNING id
         ) INSERT INTO agents(token_id) SELECT id FROM issued RETURNING token_id::text`, access.ID, name, digest, permissions).Scan(&id)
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
	names, err := tx.QueryContext(ctx, activeAgentNames+"? AND NOT t.revoked", access.ID)
	if err != nil {
		return "", err
	}
	err = checkAgentName(names, name)
	names.Close()
	if err != nil {
		return "", err
	}
	err = tx.QueryRowContext(ctx, "INSERT INTO tokens(board,actor,digest,permissions) VALUES(?,?,?,?) RETURNING id", access.ID, name, digest, strings.Join(permissions, ",")).Scan(&id)
	if err != nil {
		return "", err
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO agents(token_id) VALUES(?)", id); err != nil {
		return "", err
	}
	return id, tx.Commit()
}

func (a *api) revokeAgent(w http.ResponseWriter, r *http.Request, access boardAccess) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || id < 1 {
		writeFailure(w, r, invalidRequest("provide a valid agent ID"))
		return
	}
	var affected int64
	if a.local != nil {
		result, e := a.local.db.ExecContext(r.Context(), "UPDATE tokens SET revoked=1 WHERE id=? AND board=? AND id IN (SELECT token_id FROM agents)", id, access.ID)
		err = e
		if err == nil {
			affected, err = result.RowsAffected()
		}
	} else {
		result, e := a.db.Exec(r.Context(), "UPDATE tokens SET revoked_at=COALESCE(revoked_at,clock_timestamp()) WHERE id=$1 AND board=$2 AND id IN (SELECT token_id FROM agents)", id, access.ID)
		err = e
		affected = result.RowsAffected()
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	if affected == 0 {
		writeError(w, 404, "not_found", "agent not found on this board")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
