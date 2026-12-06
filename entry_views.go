package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
)

type entryViewConfig struct {
	Name    string                   `json:"name"`
	Columns []string                 `json:"columns"`
	Rules   map[string]entryViewRule `json:"rules"`
}

type entryViewRule struct {
	Title   string                   `json:"title,omitempty"`
	GroupBy []string                 `json:"groupBy,omitempty"`
	Cells   map[string]entryViewCell `json:"cells,omitempty"`
}

type entryViewCell struct {
	Text *string `json:"text,omitempty"`
	Path *string `json:"path,omitempty"`
}

var pointerEscape = regexp.MustCompile(`~[^01]|~$`)
var unescapePointer = strings.NewReplacer("~1", "/", "~0", "~")

func validViewPointer(path string) bool {
	return len(path) <= 256 && strings.HasPrefix(path, "/") && !pointerEscape.MatchString(path)
}

func (a *api) entryViewRow(ctx context.Context, query string, args ...any) pgx.Row {
	if a.local != nil {
		return a.local.db.QueryRowContext(ctx, query, args...)
	}
	return a.db.QueryRow(ctx, query, args...)
}

func (a *api) entryView(ctx context.Context, board string) (*entryViewConfig, error) {
	var raw string
	err := a.entryViewRow(ctx, `SELECT definition FROM board_entry_views WHERE board=$1`, board).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var view entryViewConfig
	if err := json.Unmarshal([]byte(raw), &view); err != nil {
		return nil, err
	}
	return &view, nil
}

func (a *api) getEntryView(w http.ResponseWriter, r *http.Request, access boardAccess) {
	view, err := a.entryView(r.Context(), access.ID)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (a *api) setEntryView(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		View json.RawMessage `json:"view"`
	}](w, r)
	if err == nil {
		err = a.saveEntryView(r.Context(), access.ID, input.View)
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) saveEntryView(ctx context.Context, board string, raw json.RawMessage) error {
	if len(raw) > 16<<10 || !jsontext.Value(raw).IsValid() {
		return invalidRequest("view must be null or a JSON object of at most 16 KiB with unique keys")
	}
	if string(raw) == "null" {
		if a.local != nil {
			_, err := a.local.db.ExecContext(ctx, `DELETE FROM board_entry_views WHERE board=$1`, board)
			return err
		}
		_, err := a.db.Exec(ctx, `DELETE FROM board_entry_views WHERE board=$1`, board)
		return err
	}
	view, err := decodeJSONObject[entryViewConfig](raw)
	if err != nil {
		return err
	}
	if strings.TrimSpace(view.Name) == "" || len(view.Name) > 120 || len(view.Columns) > 8 || len(view.Rules) == 0 || len(view.Rules) > 32 {
		return invalidRequest("provide a view name of at most 120 bytes, up to 8 columns, and 1 to 32 schema rules")
	}
	columns := make(map[string]bool, len(view.Columns))
	for _, column := range view.Columns {
		if strings.TrimSpace(column) == "" || len(column) > 80 || columns[column] {
			return invalidRequest("column names must be distinct and contain 1 to 80 bytes")
		}
		columns[column] = true
	}
	for id, rule := range view.Rules {
		if err := a.validateViewRule(ctx, board, id, rule, columns); err != nil {
			return err
		}
	}
	const query = `INSERT INTO board_entry_views(board, definition) VALUES($1,$2)
		ON CONFLICT(board) DO UPDATE SET definition=excluded.definition RETURNING board`
	var saved string
	return a.entryViewRow(ctx, query, board, string(raw)).Scan(&saved)
}

func (a *api) validateViewRule(ctx context.Context, board, id string, rule entryViewRule, columns map[string]bool) error {
	if boardSchemaID.MatchString(id) {
		var exists bool
		err := a.entryViewRow(ctx, `SELECT EXISTS(SELECT 1 FROM board_schemas WHERE board=$1 AND id=$2)`, board, id).Scan(&exists)
		if err != nil {
			return err
		}
		if !exists {
			return invalidRequest("unknown view schema: " + id)
		}
	} else {
		builtIn, err := builtInSchemas()
		if err != nil {
			return err
		}
		if builtIn[id] == nil {
			return invalidRequest("unknown view schema: " + id)
		}
	}
	if (rule.Title != "" && !validViewPointer(rule.Title)) || len(rule.GroupBy) > 4 {
		return invalidRequest("use a JSON Pointer for the title and up to four group fields in " + id)
	}
	for _, path := range rule.GroupBy {
		if !validViewPointer(path) {
			return invalidRequest("invalid group JSON Pointer in " + id)
		}
	}
	for column, cell := range rule.Cells {
		if !columns[column] || (cell.Text == nil) == (cell.Path == nil) {
			return invalidRequest("use a declared column with exactly one text or path in " + id)
		}
		if (cell.Text != nil && len(*cell.Text) > 512) || (cell.Path != nil && !validViewPointer(*cell.Path)) {
			return invalidRequest("invalid cell path or text in " + id)
		}
	}
	return nil
}

type entryPresentation struct {
	Title    string   `json:"title,omitempty"`
	Cells    []string `json:"cells,omitempty"`
	Group    []string `json:"group,omitempty"`
	GroupKey string   `json:"groupKey,omitempty"`
}

func viewField(payload map[string]json.RawMessage, pointer string) json.RawMessage {
	segments := strings.Split(strings.TrimPrefix(pointer, "/"), "/")
	raw := payload[strconv.Quote(unescapePointer.Replace(segments[0]))]
	for _, segment := range segments[1:] {
		key := unescapePointer.Replace(segment)
		if len(raw) == 0 {
			return nil
		}
		switch raw[0] {
		case '{':
			var fields map[string]json.RawMessage
			if json.Unmarshal(raw, &fields) != nil {
				return nil
			}
			raw = fields[strconv.Quote(key)]
		case '[':
			index, err := strconv.Atoi(key)
			var items []json.RawMessage
			if err != nil || index < 0 || strconv.Itoa(index) != key || json.Unmarshal(raw, &items) != nil || index >= len(items) {
				return nil
			}
			raw = items[index]
		default:
			return nil
		}
	}
	return raw
}

// match_data uses distinct canonical encodings for strings, numbers, and booleans.
func viewScalar(raw json.RawMessage) (key, text string, ok bool) {
	if len(raw) == 0 {
		return "", "", false
	}
	switch raw[0] {
	case 't', 'f':
		return string(raw), string(raw), true
	case '"':
		if json.Unmarshal(raw, &key) != nil {
			return "", "", false
		}
		text = key
		if strings.HasPrefix(key, `"`) {
			text, _ = strconv.Unquote(key)
			if text == "" {
				_ = json.Unmarshal([]byte(key), &text)
			}
		} else {
			text = strings.TrimSuffix(text, "e0")
		}
		return key, text, true
	default:
		return "", "", false
	}
}

func viewText(text string) string {
	count, end := 0, 0
	for offset := range text {
		if count == 256 {
			return text[:end] + "…"
		}
		end = offset
		count++
	}
	return text
}

func (view *entryViewConfig) project(match json.RawMessage) *entryPresentation {
	var payload map[string]json.RawMessage
	if json.Unmarshal(match, &payload) != nil {
		return nil
	}
	_, id, _ := viewScalar(viewField(payload, "/schema"))
	rule, ok := view.Rules[id]
	if !ok {
		return nil
	}
	result := &entryPresentation{Cells: make([]string, len(view.Columns))}
	if rule.Title != "" {
		_, title, _ := viewScalar(viewField(payload, rule.Title))
		result.Title = viewText(title)
	}
	for i, column := range view.Columns {
		cell := rule.Cells[column]
		if cell.Text != nil {
			result.Cells[i] = *cell.Text
		} else if cell.Path != nil {
			_, text, _ := viewScalar(viewField(payload, *cell.Path))
			result.Cells[i] = viewText(text)
		}
	}
	if len(rule.GroupBy) > 0 {
		keys, labels := make([]string, 0, len(rule.GroupBy)), make([]string, 0, len(rule.GroupBy))
		for _, pointer := range rule.GroupBy {
			key, text, ok := viewScalar(viewField(payload, pointer))
			if !ok {
				return result
			}
			if text == "" {
				text = `""`
			}
			keys = append(keys, key)
			labels = append(labels, viewText(text))
		}
		encoded, _ := json.Marshal(keys)
		hash := sha256.Sum256(encoded)
		result.GroupKey = hex.EncodeToString(hash[:])
		result.Group = labels
	}
	return result
}
