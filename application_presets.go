//go:build !linda

package main

import (
	"embed"
	"slices"
	"strings"
	"sync"
)

const applicationPresets = true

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
