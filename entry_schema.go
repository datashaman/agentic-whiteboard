package main

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed schemas/draft-review-work-v1.json
var draftReviewSchemaJSON []byte

var draftReviewSchema = sync.OnceValues(func() (*jsonschema.Schema, error) {
	const resource = "urn:agentic-whiteboard:schema:draft-review-work:1"
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(draftReviewSchemaJSON))
	if err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource(resource, doc); err != nil {
		return nil, err
	}
	return compiler.Compile(resource)
})

func validateEntrySchema(payload json.RawMessage) error {
	value, err := jsonschema.UnmarshalJSON(bytes.NewReader(payload))
	if err != nil {
		return err
	}
	fields, _ := value.(map[string]any)
	id, _ := fields["schema"].(string)
	if !strings.HasPrefix(id, "whiteboard/") {
		return nil
	}
	if id != "whiteboard/draft-review-work@1" {
		return invalidRequest("unknown entry schema")
	}
	compiled, err := draftReviewSchema()
	if err != nil {
		return err
	}
	if err := compiled.Validate(value); err != nil {
		return invalidRequest(err.Error())
	}
	return nil
}
