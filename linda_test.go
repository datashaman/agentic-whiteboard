//go:build linda

package main

import "testing"

func TestLindaBoardWithoutApplicationPresets(t *testing.T) {
	for _, backend := range []string{"sqlite", "postgres"} {
		t.Run(backend, func(t *testing.T) {
			t.Setenv("WHITEBOARD_TEST_BACKEND", backend)
			f := newAPIFixture(t)
			a := &api{local: f.local, db: f.db}
			query := `SELECT EXISTS (SELECT 1 FROM information_schema.tables
				WHERE table_schema = current_schema() AND table_name IN ('board_workflows', 'workflow_runs'))`
			if f.local != nil {
				query = `SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE name IN ('board_workflows', 'workflow_runs'))`
			}
			var hasWorkflowTables bool
			if err := a.queries(t.Context()).row(query).Scan(&hasWorkflowTables); err != nil || hasWorkflowTables {
				t.Fatalf("managed workflow tables present: %v (lookup error: %v)", hasWorkflowTables, err)
			}

			_, token := f.token(t, "demo", "Participant", "read,post,take,manage")
			var board boardAccess
			f.call(t, "GET", "demo", token, "", "", 200, &board)
			if board.Workflow != "" || board.TaskView != "" {
				t.Fatalf("board advertised application presets: %+v", board)
			}
			for _, path := range []string{"workflow", "runs", "tasks"} {
				f.call(t, "GET", "demo/"+path, token, "", "", 404, nil)
			}
			var schemas schemaPage
			f.call(t, "GET", "demo/schemas", token, "", "", 200, &schemas)
			if len(schemas.BuiltInSchemas) != 0 {
				t.Fatalf("board advertised built-in job schemas: %+v", schemas.BuiltInSchemas)
			}

			// The former schema ID and job fields are data, even with no draft text.
			posted := f.post(t, token, "post", `{"schema":"whiteboard/revise-draft-work@1","kind":"work","task":7}`)
			const match = `{"pattern":{"schema":"whiteboard/revise-draft-work@1","task":7}}`
			for _, op := range []string{"read", "take"} {
				var found observedEntry
				f.call(t, "POST", "demo/"+op, token, op, match, 200, &found)
				if found.ID != posted.ID {
					t.Fatalf("%s returned %q, want %q", op, found.ID, posted.ID)
				}
			}
			f.call(t, "POST", "demo/read", token, "", match, 204, nil)
			var history struct{ Events []observedEvent }
			f.call(t, "GET", "demo/history", token, "", "", 200, &history)
			if len(history.Events) != 2 || history.Events[0].Operation != "take" || history.Events[1].Operation != "post" {
				t.Fatalf("expected Post and Take in Activity: %+v", history.Events)
			}
		})
	}
}
