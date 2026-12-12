//go:build linda

package main

import (
	"context"
	"errors"
	"net/http"
)

const (
	applicationPresets = false
	workflowSQL        = ""
)

func builtInSchemaCatalog() ([]boardSchema, error) { return nil, nil }

func (*api) workflowRoutes(*http.ServeMux) {}

func (*api) workflowDefinitionID(context.Context, string) (string, error) { return "", nil }

func (*api) installWorkflow(context.Context, string, string) error {
	return errors.New("managed workflows are unavailable in the Linda build")
}
