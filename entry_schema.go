package main

import (
	"bytes"
	"database/sql"
	"embed"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed schemas/*.json
var builtInSchemaFiles embed.FS

var builtInSchemaCatalog = sync.OnceValues(func() ([]boardSchema, error) {
	files := map[string]string{
		"whiteboard/draft-review-work@1":     "draft-review-work-v1.json",
		"whiteboard/revise-draft-work@1":     "revise-draft-work-v1.json",
		"whiteboard/draft-review-result@1":   "draft-review-result-v1.json",
		"whiteboard/uppercase-work@1":        "uppercase-work-v1.json",
		"whiteboard/uppercase-result@1":      "uppercase-result-v1.json",
		"whiteboard/uppercase-file-work@1":   "uppercase-file-work-v1.json",
		"whiteboard/uppercase-file-result@1": "uppercase-file-result-v1.json",
		"whiteboard/artifact-acceptance@1":   "artifact-acceptance-v1.json",
	}
	catalog := make([]boardSchema, 0, len(files))
	for id, filename := range files {
		definition, err := builtInSchemaFiles.ReadFile("schemas/" + filename)
		if err != nil {
			return nil, err
		}
		catalog = append(catalog, boardSchema{ID: id, Definition: definition})
	}
	slices.SortFunc(catalog, func(a, b boardSchema) int { return strings.Compare(a.ID, b.ID) })
	return catalog, nil
})

var builtInSchemas = sync.OnceValues(func() (map[string]*jsonschema.Schema, error) {
	catalog, err := builtInSchemaCatalog()
	if err != nil {
		return nil, err
	}
	compiled := make(map[string]*jsonschema.Schema, len(catalog))
	for _, record := range catalog {
		schema, err := compileEntrySchema(record.Definition)
		if err != nil {
			return nil, err
		}
		compiled[record.ID] = schema
	}
	return compiled, nil
})

func compileEntrySchema(definition []byte) (*jsonschema.Schema, error) {
	const resource = "urn:agentic-whiteboard:entry-schema"
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(definition))
	if err != nil {
		return nil, err
	}
	if err := checkSchemaNumbers(doc); err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	compiler.UseLoader(jsonschema.SchemeURLLoader{})
	if err := compiler.AddResource(resource, doc); err != nil {
		return nil, err
	}
	return compiler.Compile(resource)
}

var customSchemas = struct {
	sync.Mutex
	items map[string]func() (*jsonschema.Schema, error)
}{items: make(map[string]func() (*jsonschema.Schema, error))}

func cachedEntrySchema(definition string) (*jsonschema.Schema, error) {
	customSchemas.Lock()
	compiled := customSchemas.items[definition]
	if compiled == nil {
		if len(customSchemas.items) >= 64 {
			for key := range customSchemas.items {
				delete(customSchemas.items, key)
				break
			}
		}
		compiled = sync.OnceValues(func() (*jsonschema.Schema, error) {
			return compileEntrySchema([]byte(definition))
		})
		customSchemas.items[definition] = compiled
	}
	customSchemas.Unlock()
	return compiled()
}

const boardSchemaPolicy = `SELECT coalesce((SELECT strict FROM board_schema_policies WHERE board=$1), false)`

func validatePostSchema(row func(string, ...any) pgx.Row, board string, payload json.RawMessage, repost bool) error {
	var strict bool
	if err := row(boardSchemaPolicy, board).Scan(&strict); err != nil {
		return err
	}
	if repost && !strict {
		return nil
	}
	return validateEntrySchema(payload, strict, func(id string) pgx.Row { return row(schemaDefinition, board, id) })
}

func validateEntrySchema(payload json.RawMessage, strict bool, lookup func(string) pgx.Row) error {
	if strict && !jsontext.Value(payload).IsValid() {
		return invalidRequest("strict boards require unique object keys and valid Unicode strings")
	}
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(payload))
	if err != nil {
		return err
	}
	fields, _ := value.(map[string]any)
	id, _ := fields["schema"].(string)
	var compiled *jsonschema.Schema
	switch {
	case strings.HasPrefix(id, "whiteboard/"):
		builtIn, err := builtInSchemas()
		if err != nil {
			return err
		}
		compiled = builtIn[id]
		if compiled == nil {
			return invalidRequest("unknown entry schema")
		}
	case strings.HasPrefix(id, "board/"):
		if !boardSchemaID.MatchString(id) {
			return invalidRequest("invalid board schema ID")
		}
		var definition string
		if err = lookup(id).Scan(&definition); errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
			return invalidRequest("unknown entry schema on this board")
		}
		if err != nil {
			return err
		}
		if !jsontext.Value(payload).IsValid() {
			return invalidRequest("board-schema entries require unique object keys and valid Unicode strings")
		}
		if err := checkSchemaNumbers(value); err != nil {
			return err
		}
		compiled, err = cachedEntrySchema(definition)
	default:
		if strict {
			return &apiError{400, "schema_required", "this board requires a recognized schema ID in the payload's schema field"}
		}
		return nil
	}
	if err != nil {
		return err
	}
	if err := compiled.Validate(value); err != nil {
		return invalidRequest(err.Error())
	}
	return nil
}

// The validator expands decimal exponents into exact rationals.
func checkSchemaNumbers(value any) error {
	switch v := value.(type) {
	case json.Number:
		text := v.String()
		if len(text) > 256 {
			return invalidRequest("numbers in board schemas and their entries must be at most 256 characters")
		}
		if i := strings.IndexAny(text, "eE"); i >= 0 {
			exponent, err := strconv.Atoi(text[i+1:])
			if err != nil || exponent < -4096 || exponent > 4096 {
				return invalidRequest("numeric exponents in board schemas and their entries must be between -4096 and 4096")
			}
		}
	case []any:
		for _, item := range v {
			if err := checkSchemaNumbers(item); err != nil {
				return err
			}
		}
	case map[string]any:
		for _, item := range v {
			if err := checkSchemaNumbers(item); err != nil {
				return err
			}
		}
	}
	return nil
}
