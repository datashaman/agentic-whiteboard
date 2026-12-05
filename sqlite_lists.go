package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
)

func localSummary(data []byte, tasks bool) (json.RawMessage, error) {
	var m map[string]json.RawMessage
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	fields := map[string]string{}
	for _, k := range []string{"kind", "task", "issue", "title", "sourceEntryId"} {
		if !tasks && (k == "title" || k == "sourceEntryId") {
			continue
		}
		var v string
		if raw := m[strconv.Quote(k)]; len(raw) > 0 && raw[0] == '"' && json.Unmarshal(raw, &v) == nil {
			fields[k] = v
		}
	}
	b, err := json.Marshal(fields)
	if err != nil {
		return nil, err
	}
	return decodeSummary(b)
}

func (a *api) browseLocal(w http.ResponseWriter, r *http.Request, board string, p json.RawMessage, cursor int64) {
	pattern, err := sortedJSON(p)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	summary := r.URL.Query().Get("summary") == "1"
	fields := localFields
	if summary {
		fields = "e.id,e.match_data,e.posted_at,e.expires_at,e.live"
	}
	scope, args, err := a.recordScope(r, "e", []any{board, time.Now().UnixMicro(), pattern, cursor})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	rows, err := a.local.db.QueryContext(r.Context(), "SELECT "+fields+localMatch+" AND e.id>?"+scope+" ORDER BY e.id LIMIT ?", append(args, pageSize+1)...)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	defer rows.Close()
	entries := []entry{}
	for rows.Next() {
		e, err := localEntry(rows)
		if err == nil && summary {
			e.Payload, err = localSummary(e.Payload, true)
		}
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		entries = append(entries, e)
	}
	if err = rows.Err(); err != nil {
		writeFailure(w, r, err)
		return
	}
	resp := map[string]any{"entries": entries}
	if len(entries) > pageSize {
		resp["entries"] = entries[:pageSize]
		resp["nextCursor"] = entries[pageSize-1].ID
	}
	writeJSON(w, 200, resp)
}

const localEventFrom = ` FROM events ev JOIN entries e ON e.id=ev.entry_id JOIN tokens t ON t.id=ev.token_id WHERE ev.board=? `

func localEventFields(summary bool) string {
	payload := "e.payload"
	if summary {
		payload = "e.match_data"
	}
	return "SELECT ev.id,ev.operation,t.actor,ev.at,e.id," + payload + ",e.posted_at,e.expires_at,e.live"
}

func localEvents(rows *sql.Rows, summary, tasks bool) ([]event, error) {
	defer rows.Close()
	events := []event{}
	for rows.Next() {
		var ev event
		var at, posted int64
		var expiry *int64
		var live bool
		var payload []byte
		err := rows.Scan(&ev.ID, &ev.Operation, &ev.Actor, &at, &ev.Entry.ID, &payload, &posted, &expiry, &live, &ev.RepostedFrom, &ev.LatestRepost)
		if err != nil {
			return nil, err
		}
		ev.At = time.UnixMicro(at).UTC()
		ev.Entry.PostedAt = time.UnixMicro(posted).UTC()
		if expiry != nil {
			deadline := time.UnixMicro(*expiry).UTC()
			ev.Entry.ExpiresAt = &deadline
			ev.Entry.Expired = live && !deadline.After(time.Now())
		}
		ev.Entry.Payload = payload
		if summary {
			ev.Entry.Payload, err = localSummary(payload, tasks)
			if err != nil {
				return nil, err
			}
		}
		events = append(events, ev)
	}
	return events, rows.Err()
}

func (a *api) historyLocal(w http.ResponseWriter, r *http.Request, board string, cursor, id int64) {
	summary := r.URL.Query().Get("summary") == "1"
	scope, args, err := a.recordScope(r, "e", []any{board, cursor, board, cursor, id, id})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	rows, err := a.local.db.QueryContext(r.Context(), localEventFields(summary)+",e.reposted_from,CASE WHEN ev.operation='take' THEN (SELECT max(child.id) FROM entries child WHERE child.reposted_from=e.id) END"+localEventFrom+`AND (?=0 OR (ev.at,ev.id)<(SELECT at,id FROM events WHERE board=? AND id=?)) AND (?=0 OR ev.entry_id=?)`+scope+` ORDER BY ev.at DESC,ev.id DESC LIMIT ?`, append(args, pageSize+1)...)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	events, err := localEvents(rows, summary, true)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	resp := map[string]any{"events": events}
	if len(events) > pageSize {
		resp["events"] = events[:pageSize]
		resp["nextCursor"] = events[pageSize-1].ID
	}
	writeJSON(w, 200, resp)
}

func (s *localStore) overview(w http.ResponseWriter, r *http.Request, board string) {
	rows, err := s.db.QueryContext(r.Context(), `SELECT DISTINCT board_field(match_data,'issue') AS issue FROM entries WHERE board=? AND issue IS NOT NULL`, board)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	defer rows.Close()
	issues := []any{}
	for rows.Next() {
		var raw string
		if err = rows.Scan(&raw); err != nil {
			writeFailure(w, r, err)
			return
		}
		var issue any = json.Number(raw)
		if strings.HasPrefix(raw, "\"") {
			issue, err = summaryString(raw, false)
			if err != nil {
				writeFailure(w, r, err)
				return
			}
		}
		issues = append(issues, issue)
	}
	if err = rows.Err(); err != nil {
		writeFailure(w, r, err)
		return
	}
	if r.URL.Query().Get("issuesOnly") == "1" {
		writeJSON(w, http.StatusOK, map[string]any{"events": []event{}, "issues": issues})
		return
	}
	tasks := r.URL.Query().Get("tasks") == "1"
	rows, err = s.db.QueryContext(r.Context(), localEventFields(true)+",NULL,NULL"+localEventFrom+` AND substr(board_field(match_data,'task'),1,1)='"'
 AND ((board_field(match_data,'kind')='"work"' AND (? OR ev.operation='post')) OR (board_field(match_data,'kind')='"result"' AND ? AND ev.operation='post')) ORDER BY ev.at DESC,ev.id DESC`, board, tasks, tasks)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	events, err := localEvents(rows, true, tasks)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, 200, map[string]any{"events": events, "issues": issues})
}
