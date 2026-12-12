package main

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"
)

type listRows interface {
	Next() bool
	Scan(...any) error
	Err() error
}

func (a *api) listRows(ctx context.Context, query string, args []any, read func(listRows) error) error {
	if a.local != nil {
		rows, err := a.local.db.QueryContext(ctx, query, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		return read(rows)
	}
	rows, err := a.db.Query(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	return read(rows)
}

func (a *api) field(alias, field string) string {
	if a.local != nil {
		return localTextField(alias+".match_data", field)
	}
	key := `'"` + field + `"'`
	return "(CASE WHEN jsonb_typeof(" + alias + ".match_data -> " + key + ")='string' THEN " + alias + ".match_data ->> " + key + " END)"
}

func localTextField(column, field string) string {
	path := `'$."\"` + field + `\""'`
	return "(CASE WHEN json_type(" + column + "," + path + ")='text' THEN json_extract(" + column + "," + path + ") END)"
}

func (a *api) issueField(alias string) string {
	return "coalesce(nullif(" + a.field(alias, "issue") + `, '""'), '')`
}

// match_data stores the quoted Go representation of a string. Match the
// whitespace accepted by the browser's String.trim in that representation.
const blankTask = `^"( |\\[tnvfr]|\\u(00a0|1680|200[0-9a]|202[89f]|205f|3000|feff))*"$`

func (a *api) validTask(task string) string {
	if a.local != nil {
		return "board_task(" + task + ")"
	}
	return "substr(" + task + `,1,1)='"' AND ` + task + " !~ $task$" + blankTask + "$task$"
}

func (a *api) workIssue(task, board string) string {
	issue := a.issueField("other")
	return "(SELECT CASE WHEN min(" + issue + ") = max(" + issue + ") THEN min(" + issue + ")" +
		" WHEN count(*) = 0 THEN '' END FROM entries other WHERE other.board=" + board +
		" AND " + a.field("other", "kind") + `='"work"' AND ` + a.sameTask(a.field("other", "task"), task) + ")"
}

func canonicalField(raw string) (string, error) {
	if !json.Valid([]byte(raw)) {
		return "", invalidRequest("expected a JSON string or number")
	}
	value, err := canonicalObject(json.RawMessage(`{"value":`+raw+`}`), "filter")
	var fields map[string]string
	if err != nil || json.Unmarshal(value, &fields) != nil || fields[`"value"`] == "" {
		return "", invalidRequest("expected a JSON string or number")
	}
	return fields[`"value"`], nil
}

func (a *api) sameTask(expr, target string) string {
	comparison := expr + "=" + target
	if a.local == nil {
		return "md5(" + expr + ")=md5(" + target + ") AND " + comparison
	}
	return comparison
}

func (a *api) relatedIssue(alias string) string {
	task, issue := a.field(alias, "task"), a.issueField(alias)
	kind := a.field(alias, "kind")
	board := alias + ".board"
	return "CASE WHEN " + issue + `<>'' OR ` + kind + `='"work"' OR NOT coalesce((` + a.validTask(task) + "), false) THEN " + issue +
		" ELSE coalesce((SELECT " + a.issueField("src") + " FROM entries src WHERE src.board=" + board + " AND " +
		kind + `='"result"' AND ` + a.field("src", "kind") + `='"work"' AND ` + a.sameTask(a.field("src", "task"), task) +
		` AND ('"' || CAST(src.id AS text) || '"')=` + a.field(alias, "sourceEntryId") + "), " + a.workIssue(task, board) + ") END"
}

func (a *api) recordScope(r *http.Request, alias string, args []any) (string, []any, error) {
	constraints := ""
	bind := func(value string) string {
		args = append(args, value)
		if a.local != nil {
			return "?"
		}
		return "$" + strconv.Itoa(len(args))
	}
	if raw := r.URL.Query().Get("task"); raw != "" {
		task, err := canonicalField(raw)
		if err != nil || !strings.HasPrefix(task, `"`) {
			return "", nil, invalidRequest("task must be a JSON string")
		}
		constraints += " AND " + a.sameTask(a.field(alias, "task"), bind(task))
		// SQLite uses each placeholder once.
	}
	if raw := r.URL.Query().Get("issue"); raw != "" {
		issue, err := canonicalField(raw)
		if err != nil {
			return "", nil, err
		}
		if issue == `""` {
			issue = ""
		}
		constraints += " AND (" + a.relatedIssue(alias) + ")=" + bind(issue)
	}
	return constraints, args, nil
}

type taskCard struct {
	Entry   entry      `json:"entry"`
	Lane    string     `json:"lane"`
	Actor   string     `json:"actor"`
	TakenAt *time.Time `json:"takenAt,omitempty"`
}

func (a *api) setTaskView(ctx context.Context, board, mode string) error {
	if !applicationPresets {
		return invalidRequest("Tasks view is unavailable in the Linda build")
	}
	if mode != "off" && mode != "typed" && mode != "legacy" {
		return invalidRequest("task view mode must be off, typed, or legacy")
	}
	const query = `INSERT INTO board_task_views(board,mode) VALUES($1,$2)
		ON CONFLICT(board) DO UPDATE SET mode=excluded.mode`
	if a.local != nil {
		_, err := a.local.db.ExecContext(ctx, query, board, mode)
		return err
	}
	_, err := a.db.Exec(ctx, query, board, mode)
	return err
}

func (a *api) changeTaskView(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		Mode string `json:"mode"`
	}](w, r)
	if err == nil {
		err = a.setTaskView(r.Context(), access.ID, input.Mode)
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) tasks(w http.ResponseWriter, r *http.Request, access boardAccess) {
	if access.TaskView == "off" {
		writeError(w, http.StatusNotFound, "tasks_disabled", "Tasks view is disabled on this board")
		return
	}
	cursor, err := pageCursor(r)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	var issue any
	if raw := r.URL.Query().Get("issue"); raw != "" {
		value, err := canonicalField(raw)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		if value == `""` {
			value = ""
		}
		issue = value
	}
	wantResults := r.URL.Query().Get("filter") == "result"
	fields := summaryFields
	clock := "statement_timestamp()"
	args := []any{access.ID, cursor, issue, wantResults}
	if a.local != nil {
		clock = "CAST($5 AS bigint)"
		args = append(args, time.Now().UnixMicro())
		fields = "match_data"
	}
	task, workIssue := a.field("e", "task"), a.issueField("e")
	resultIssue, source := a.issueField("res"), a.field("res", "sourceEntryId")
	workSchemas, resultSchemas := "", ""
	links := `('"' || CAST(work.id AS text) || '"')=` + source + ` AND (` + resultIssue + `='' OR ` + resultIssue + `=work.issue)`
	if access.TaskView == "typed" {
		workSchemas = ` AND ` + a.field("e", "schema") + ` IN ('"whiteboard/draft-review-work@1"','"whiteboard/revise-draft-work@1"','"whiteboard/uppercase-work@1"','"whiteboard/uppercase-file-work@1"')`
		resultSchemas = ` AND ` + a.field("res", "schema") + ` IN ('"whiteboard/draft-review-result@1"','"whiteboard/uppercase-result@1"','"whiteboard/uppercase-file-result@1"')`
	} else {
		links = `(` + links + `) OR (coalesce(substr(nullif(` + source + `, '""'),1,1),'')<>'"' AND
			CASE WHEN ` + resultIssue + `<>'' THEN ` + resultIssue + ` ELSE ` + a.workIssue("work.task", "work.board") + ` END=work.issue)`
	}
	query := `WITH params AS (
		SELECT CAST($1 AS text) AS board, CAST($2 AS bigint) AS cursor,
			CAST($3 AS text) AS issue, CAST($4 AS boolean) AS want_results, ` + clock + ` AS now
	), selected AS (
		SELECT e.id, e.board, e.match_data, e.posted_at, e.expires_at, e.live, post.at AS post_at, post.id AS post_id, post.token_id AS author,
			` + task + ` AS task, ` + workIssue + ` AS issue,
			row_number() OVER (PARTITION BY ` + task + ", " + workIssue + ` ORDER BY
				e.live DESC, CASE WHEN e.live THEN e.id END DESC, post.at DESC, post.id DESC) AS rank
		FROM entries e JOIN events post ON post.board=e.board AND post.entry_id=e.id AND post.operation='post'
		WHERE e.board=(SELECT board FROM params) AND ` + a.field("e", "kind") + `='"work"'` + workSchemas + `
			AND ` + a.validTask(task) + `
			AND ((SELECT issue FROM params) IS NULL OR ` + workIssue + `=(SELECT issue FROM params))
			AND (NOT e.live OR e.expires_at IS NULL OR e.expires_at>(SELECT now FROM params))
	), classified AS (
		SELECT work.*, CASE WHEN NOT work.live THEN (
			SELECT output.token_id FROM entries res
			JOIN events output ON output.board=res.board AND output.entry_id=res.id AND output.operation='post'
			WHERE res.board=work.board AND ` + a.field("res", "kind") + `='"result"'` + resultSchemas + `
				AND ` + a.sameTask(a.field("res", "task"), "work.task") + ` AND (output.at,output.id)>(work.post_at,work.post_id)
				AND (` + links + `)
			ORDER BY output.at DESC,output.id DESC LIMIT 1
		) END AS result_author
		FROM selected work WHERE rank=1 AND ((SELECT cursor FROM params)=0 OR id<(SELECT cursor FROM params))
	), page AS (
		SELECT * FROM classified WHERE (result_author IS NOT NULL)=(SELECT want_results FROM params)
		ORDER BY id DESC LIMIT ` + strconv.Itoa(pageSize+1) + `
	)
	SELECT CAST(p.id AS text), ` + fields + `, p.posted_at, p.expires_at,
		CASE WHEN p.live THEN 'available' WHEN p.result_author IS NOT NULL THEN 'result' ELSE 'taken' END,
		t.actor, CASE WHEN p.result_author IS NULL THEN taken.at END
	FROM page p LEFT JOIN events taken ON taken.board=p.board AND taken.entry_id=p.id AND taken.operation='take'
	JOIN tokens t ON t.board=p.board AND t.id=coalesce(p.result_author,taken.token_id,p.author)
	ORDER BY p.id DESC`
	cards := []taskCard{}
	err = a.listRows(r.Context(), query, args, func(rows listRows) error {
		for rows.Next() {
			var card taskCard
			var err error
			e := &card.Entry
			if a.local == nil {
				err = rows.Scan(&e.ID, &e.Payload, &e.PostedAt, &e.ExpiresAt, &card.Lane, &card.Actor, &card.TakenAt)
				if err == nil {
					e.Payload, err = decodeSummary(e.Payload)
					e.normalizeTimes()
				}
			} else {
				var posted int64
				var payload []byte
				var expires, taken *int64
				err = rows.Scan(&e.ID, &payload, &posted, &expires, &card.Lane, &card.Actor, &taken)
				if err == nil {
					e.Payload, err = localSummary(payload)
					e.PostedAt = time.UnixMicro(posted).UTC()
					if expires != nil {
						value := time.UnixMicro(*expires).UTC()
						e.ExpiresAt = &value
					}
					if taken != nil {
						value := time.UnixMicro(*taken).UTC()
						card.TakenAt = &value
					}
				}
			}
			if err != nil {
				return err
			}
			cards = append(cards, card)
		}
		return rows.Err()
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	var next string
	if len(cards) > pageSize {
		cards = cards[:pageSize]
		next = cards[pageSize-1].Entry.ID
	}
	writeJSON(w, http.StatusOK, struct {
		Cards      []taskCard `json:"cards"`
		NextCursor string     `json:"nextCursor,omitempty"`
	}{cards, next})
}
