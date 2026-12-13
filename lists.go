package main

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
)

const pageSize = 50
const pagePayloadBytes = 4 << 20

func (e entry) pageInfo() (string, int) { return e.ID, len(e.Payload) }
func (e event) pageInfo() (string, int) { return e.ID, len(e.Entry.Payload) }

// Read one item ahead so a short page still points at the last returned ID.
func collectPage[T interface{ pageInfo() (string, int) }](rows listRows, scan func() (T, error)) ([]T, string, error) {
	items := []T{}
	remaining := pagePayloadBytes
	var last string
	for rows.Next() {
		if len(items) == pageSize {
			return items, last, nil
		}
		item, err := scan()
		if err != nil {
			return nil, "", err
		}
		id, size := item.pageInfo()
		if size > remaining && len(items) > 0 {
			return items, last, nil
		}
		items = append(items, item)
		remaining -= size
		last = id
	}
	return items, "", rows.Err()
}

func pageCursor(r *http.Request) (int64, error) {
	cursor := r.URL.Query().Get("cursor")
	if cursor == "" {
		return 0, nil
	}
	id, err := strconv.ParseInt(cursor, 10, 64)
	if err != nil || id < 1 || strconv.FormatInt(id, 10) != cursor {
		return 0, invalidRequest("cursor must be a positive entry or event ID")
	}
	return id, nil
}

// match_data holds quoted strings and exact, normalized numbers. Project from
// it so legal JSON such as a NUL escape or an enormous exponent still works.
const summaryFields = `(
	SELECT coalesce(jsonb_object_agg(field, value), '{}'::jsonb)
	FROM unnest(ARRAY['kind', 'task', 'issue', 'title', 'sourceEntryId']) AS field
	CROSS JOIN LATERAL (SELECT match_data -> ('"' || field || '"') AS value) AS selected
	WHERE jsonb_typeof(value) = 'string'
)`

func listFields(r *http.Request) (string, bool) {
	if r.URL.Query().Get("summary") == "1" {
		return summaryFields, true
	}
	return "payload", false
}

func summaryString(value string, title bool) (any, error) {
	text, err := strconv.Unquote(value)
	var result any = text
	if err != nil {
		// Go string literals exclude isolated surrogates. The index stores these
		// strings as JSON escapes so the browser can recover the original units.
		raw := json.RawMessage(value)
		if err := json.Unmarshal(raw, &text); err != nil {
			return nil, err
		}
		result = raw
	}
	if title {
		chars := []rune(text)
		if len(chars) > 160 {
			return string(chars[:159]) + "…", nil
		}
	}
	return result, nil
}

func decodeSummary(data json.RawMessage) (json.RawMessage, error) {
	var fields map[string]string
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, err
	}
	result := make(map[string]any, len(fields))
	for field, value := range fields {
		if strings.HasPrefix(value, `"`) {
			text, err := summaryString(value, field == "title")
			if err != nil {
				return nil, err
			}
			result[field] = text
		} else if field == "issue" {
			result[field] = json.Number(value)
		}
	}
	return json.Marshal(result)
}

func (a *api) overview(w http.ResponseWriter, r *http.Request, access boardAccess) {
	query := overviewIssues
	if a.local != nil {
		query = `SELECT DISTINCT board_field(match_data,'issue') AS issue FROM entries WHERE board=? AND issue IS NOT NULL`
	}
	issues := []any{}
	err := a.listRows(r.Context(), query, []any{access.ID}, func(rows listRows) error {
		for rows.Next() {
			var raw string
			if err := rows.Scan(&raw); err != nil {
				return err
			}
			if strings.HasPrefix(raw, `"`) {
				text, err := summaryString(raw, false)
				if err != nil {
					return err
				}
				issues = append(issues, text)
			} else {
				issues = append(issues, json.Number(raw))
			}
		}
		return rows.Err()
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"issues": issues})
}

// Walk entries_issue one distinct value at a time, so cost follows the number
// of issues rather than the number of entries.
const overviewIssues = `
	WITH RECURSIVE issues(value) AS (
		(SELECT match_data ->> '"issue"' FROM entries
		WHERE board = $1 AND jsonb_typeof(match_data -> '"issue"') = 'string'
		ORDER BY 1 LIMIT 1)
		UNION ALL
		SELECT (SELECT match_data ->> '"issue"' FROM entries
			WHERE board = $1 AND jsonb_typeof(match_data -> '"issue"') = 'string'
			AND match_data ->> '"issue"' > issues.value
			ORDER BY 1 LIMIT 1)
		FROM issues WHERE issues.value IS NOT NULL
	)
	SELECT value FROM issues WHERE value IS NOT NULL
`
