package main

import (
	"bytes"
	"database/sql"
	_ "embed"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"strconv"
	"strings"
	"sync"

	"github.com/jackc/pgx/v5"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed schemas/draft-review-work-v1.json
var draftReviewSchemaJSON []byte

var draftReviewSchema = sync.OnceValues(func() (*jsonschema.Schema, error) {
	return compileEntrySchema(draftReviewSchemaJSON)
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

func validateEntrySchema(payload json.RawMessage, lookup func(string) pgx.Row) error {
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(payload))
	if err != nil {
		return err
	}
	fields, _ := value.(map[string]any)
	id, _ := fields["schema"].(string)
	var compiled *jsonschema.Schema
	switch {
	case id == "whiteboard/draft-review-work@1":
		compiled, err = draftReviewSchema()
	case strings.HasPrefix(id, "whiteboard/"):
		return invalidRequest("unknown entry schema")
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
		compiled, err = compileEntrySchema([]byte(definition))
	default:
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
