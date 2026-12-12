package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:embed workflow.sql
var workflowSQL string

//go:embed workflows/draft-review-v1.json
var draftWorkflowJSON json.RawMessage

const (
	draftWorkflowID = "draft-review@1"
	workflowLease   = 15 * time.Second
	autoAttempts    = 2
	// shortcut: bounded history for the built-in demo, move attempts to separate rows for longer runs.
	workflowHistoryLimit = 100
)

var (
	workflowIDPattern  = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	runNotFound        = &apiError{404, "run_not_found", "Workflow run not found on this board."}
	runUnavailable     = &apiError{409, "run_unavailable", "This run is no longer available for that step."}
	claimExpired       = &apiError{409, "claim_expired", "This attempt no longer owns the step."}
	runRequestConflict = &apiError{409, "request_conflict", "This ID already has a different outcome."}
)

type workflowStep struct {
	ID   string `json:"id"`
	Next string `json:"next"`
}

type workflowDefinition struct {
	Steps        []workflowStep  `json:"steps"`
	Schema       json.RawMessage `json:"schema"`
	OutputSchema json.RawMessage `json:"outputSchema"`
}

var draftWorkflow = sync.OnceValue(func() workflowDefinition {
	var definition workflowDefinition
	if err := json.Unmarshal(draftWorkflowJSON, &definition); err != nil {
		panic(err)
	}
	return definition
})

func workflowStepByID(id string) (workflowStep, bool) {
	for _, step := range draftWorkflow().Steps {
		if step.ID == id {
			return step, true
		}
	}
	return workflowStep{}, false
}

type runAttempt struct {
	ID        string       `json:"id"`
	Step      string       `json:"step"`
	Actor     string       `json:"actor"`
	Started   int64        `json:"started"`
	LeaseEnds int64        `json:"leaseEnds"`
	Ended     int64        `json:"ended,omitempty"`
	Output    string       `json:"output,omitempty"`
	Decision  *runDecision `json:"decision,omitempty"`
	Retry     *runDecision `json:"retry,omitempty"`
	Token     int64        `json:"token,omitempty"`
}

type runDecision struct {
	Action string `json:"action"`
	Actor  string `json:"actor"`
	At     int64  `json:"at"`
	Reason string `json:"reason,omitempty"`
	Text   string `json:"text,omitempty"`
	Token  int64  `json:"token,omitempty"`
}

type workflowRun struct {
	ID        string       `json:"id"`
	Title     string       `json:"title"`
	Stage     string       `json:"stage"`
	Created   int64        `json:"created"`
	Actor     string       `json:"actor"`
	Text      string       `json:"text"`
	Attempts  []runAttempt `json:"attempts"`
	Remaining int          `json:"remaining"`
	Active    string       `json:"active,omitempty"`
	Draft     string       `json:"draft,omitempty"`
	Review    string       `json:"review,omitempty"`
	Changes   string       `json:"changes,omitempty"`
	Creator   int64        `json:"creator,omitempty"`
}

func (r *workflowRun) attempt(id string) *runAttempt {
	for i := len(r.Attempts) - 1; i >= 0; i-- {
		if r.Attempts[i].ID == id {
			return &r.Attempts[i]
		}
	}
	return nil
}

func (r *workflowRun) leaseUntil() *int64 {
	if active := r.attempt(r.Active); active != nil {
		return &active.LeaseEnds
	}
	return nil
}

func workflowRunStatus(stage string, leaseUntil, readyAt *int64, now int64) string {
	switch {
	case stage == "approval" || stage == "approved":
		return stage
	case leaseUntil != nil && *leaseUntil > now:
		return "running"
	case readyAt == nil:
		return "blocked"
	default:
		return "queued"
	}
}

func (r *workflowRun) status(now int64) string {
	return workflowRunStatus(r.Stage, r.leaseUntil(), r.readyAt(now), now)
}

func (r *workflowRun) readyAt(now int64) *int64 {
	if _, ok := workflowStepByID(r.Stage); !ok || r.Remaining == 0 || len(r.Attempts) >= workflowHistoryLimit {
		return nil
	}
	if lease := r.leaseUntil(); lease != nil {
		return lease
	}
	return &now
}

type workflowQueries struct {
	row  func(string, ...any) pgx.Row
	exec func(string, ...any) error
}

func (a *api) workflowQueries(ctx context.Context) workflowQueries {
	if a.local != nil {
		return workflowQueries{func(q string, args ...any) pgx.Row { return a.local.db.QueryRowContext(ctx, q, args...) }, func(q string, args ...any) error {
			_, err := a.local.db.ExecContext(ctx, q, args...)
			return err
		}}
	}
	return workflowQueries{func(q string, args ...any) pgx.Row { return a.db.QueryRow(ctx, q, args...) }, func(q string, args ...any) error {
		_, err := a.db.Exec(ctx, q, args...)
		return err
	}}
}

func (a *api) installWorkflow(ctx context.Context, board, definition string) error {
	if definition != draftWorkflowID {
		return fmt.Errorf("unknown workflow %q", definition)
	}
	return a.workflowQueries(ctx).exec("INSERT INTO board_workflows(board,definition) VALUES($1,$2) ON CONFLICT(board) DO NOTHING", board, definition)
}

const boardWorkflow = "SELECT coalesce((SELECT definition FROM board_workflows WHERE board=$1), '')"

func (a *api) changeRun(ctx context.Context, access boardAccess, change func(workflowQueries, int64) error) error {
	if a.local != nil {
		tx, err := a.local.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		q := workflowQueries{func(query string, args ...any) pgx.Row { return tx.QueryRowContext(ctx, query, args...) }, func(query string, args ...any) error {
			_, err := tx.ExecContext(ctx, query, args...)
			return err
		}}
		var valid bool
		if err := q.row("SELECT EXISTS (SELECT 1 FROM tokens WHERE board=$1 AND id=$2 AND NOT revoked)", access.ID, access.tokenID).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return unauthorized
		}
		if err := access.checkArchive(q.row(boardState, access.ID)); err != nil {
			return err
		}
		if err := change(q, time.Now().UnixMilli()); err != nil {
			return err
		}
		return tx.Commit()
	}
	return pgx.BeginFunc(ctx, a.db, func(tx pgx.Tx) error {
		q := workflowQueries{func(query string, args ...any) pgx.Row { return tx.QueryRow(ctx, query, args...) }, func(query string, args ...any) error {
			_, err := tx.Exec(ctx, query, args...)
			return err
		}}
		var valid int64
		err := q.row("SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE", access.ID, access.tokenID).Scan(&valid)
		if errors.Is(err, pgx.ErrNoRows) {
			return unauthorized
		}
		if err != nil {
			return err
		}
		// Serialize run edits on each board and pause them across archive changes.
		if err := access.checkArchive(q.row(boardState+" FOR NO KEY UPDATE", access.ID)); err != nil {
			return err
		}
		var now int64
		if err := q.row("SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint").Scan(&now); err != nil {
			return err
		}
		return change(q, now)
	})
}

func getRun(q workflowQueries, board, id string) (*workflowRun, error) {
	var state string
	err := q.row("SELECT state FROM workflow_runs WHERE board=$1 AND id=$2", board, id).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
		return nil, runNotFound
	}
	if err != nil {
		return nil, err
	}
	var run workflowRun
	return &run, json.Unmarshal([]byte(state), &run)
}

func saveRun(q workflowQueries, board string, run *workflowRun, now int64) error {
	state, err := json.Marshal(run)
	if err != nil {
		return err
	}
	return q.exec("UPDATE workflow_runs SET stage=$1, ready_at=$2, lease_until=$3, state=$4 WHERE board=$5 AND id=$6",
		run.Stage, run.readyAt(now), run.leaseUntil(), string(state), board, run.ID)
}

func validateWorkflowPayload(schema json.RawMessage, fields map[string]any) error {
	validator, err := cachedEntrySchema(string(schema))
	if err != nil {
		return err
	}
	for _, field := range fields {
		if text, ok := field.(string); ok && (strings.TrimSpace(text) == "" || strings.ContainsRune(text, 0)) {
			return invalidRequest("provide nonblank text without NUL characters")
		}
	}
	if err := validator.Validate(fields); err != nil {
		var validation *jsonschema.ValidationError
		if errors.As(err, &validation) {
			return invalidRequest(validation.Error())
		}
		return err
	}
	return nil
}

func (a *api) workflowRoutes(mux *http.ServeMux) {
	const base = "/api/boards/{slug}/runs"
	mux.HandleFunc("GET /api/boards/{slug}/workflow", a.withPermission("read", a.getWorkflow, "post", "take", "manage"))
	mux.HandleFunc("GET "+base, a.withPermission("read", a.listRuns, "manage"))
	mux.HandleFunc("POST "+base, a.withPermission("post", a.startRun))
	mux.HandleFunc("GET "+base+"/next", a.withPermission("take", a.nextRun))
	mux.HandleFunc("GET "+base+"/{run}", a.withPermission("read", a.showRun, "manage"))
	mux.HandleFunc("GET "+base+"/{run}/artifacts/{attempt}", a.withPermission("read", a.runArtifact, "manage"))
	mux.HandleFunc("POST "+base+"/{run}/claim", a.withPermission("take", a.mutateRun("claim")))
	mux.HandleFunc("POST "+base+"/{run}/renew", a.withPermission("take", a.mutateRun("renew")))
	mux.HandleFunc("POST "+base+"/{run}/complete", a.withPermission("post", a.mutateRun("complete")))
	mux.HandleFunc("POST "+base+"/{run}/decision", a.withPermission("manage", a.mutateRun("decision")))
	mux.HandleFunc("POST "+base+"/{run}/retry", a.withPermission("manage", a.mutateRun("retry")))
}

func (a *api) getWorkflow(w http.ResponseWriter, r *http.Request, access boardAccess) {
	var definition string
	if err := a.workflowQueries(r.Context()).row(boardWorkflow, access.ID).Scan(&definition); err != nil {
		writeFailure(w, r, err)
		return
	}
	if definition != draftWorkflowID {
		writeFailure(w, r, &apiError{404, "workflow_not_installed", "This board has no managed workflow."})
		return
	}
	writeJSON(w, 200, draftWorkflowJSON)
}

func (a *api) startRun(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		ID, Title, Text string
	}](w, r)
	if err == nil && !workflowIDPattern.MatchString(input.ID) {
		err = invalidRequest("provide a UUID in id")
	}
	if err == nil {
		err = validateWorkflowPayload(draftWorkflow().Schema, map[string]any{"title": input.Title, "text": input.Text})
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	err = a.changeRun(r.Context(), access, func(q workflowQueries, now int64) error {
		var definition string
		if err := q.row(boardWorkflow, access.ID).Scan(&definition); err != nil {
			return err
		}
		if definition != draftWorkflowID {
			return &apiError{409, "workflow_not_installed", "Install the draft-and-review workflow for this board."}
		}
		run, err := getRun(q, access.ID, input.ID)
		if err == nil {
			if run.Creator != access.tokenID || run.Title != input.Title || run.Text != input.Text {
				return runRequestConflict
			}
			return nil
		}
		if err != runNotFound {
			return err
		}
		run = &workflowRun{ID: input.ID, Title: input.Title, Stage: draftWorkflow().Steps[0].ID,
			Actor: access.Actor, Text: input.Text, Attempts: []runAttempt{}, Remaining: autoAttempts, Creator: access.tokenID, Created: now}
		state, err := json.Marshal(run)
		if err != nil {
			return err
		}
		return q.exec("INSERT INTO workflow_runs (board,id,title,stage,ready_at,created_at,state) VALUES ($1,$2,$3,$4,$5,$6,$7)",
			access.ID, run.ID, run.Title, run.Stage, now, now, string(state))
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, 201, map[string]string{"id": input.ID})
}

func (a *api) listRuns(w http.ResponseWriter, r *http.Request, access boardAccess) {
	type summary struct {
		ID      string `json:"id"`
		Title   string `json:"title"`
		Stage   string `json:"stage"`
		Created int64  `json:"created"`
		Status  string `json:"status"`
	}
	runs := make([]summary, 0)
	before := r.URL.Query().Get("before")
	base := "SELECT id,title,stage,created_at,lease_until,ready_at FROM workflow_runs WHERE board=$1"
	args := []any{access.ID}
	if before != "" {
		if !workflowIDPattern.MatchString(before) {
			writeFailure(w, r, invalidRequest("before must be a run ID"))
			return
		}
		base += " AND (created_at,id) < (SELECT created_at,id FROM workflow_runs WHERE board=$2 AND id=$3)"
		args = append(args, access.ID, before)
	}
	now, err := a.workflowReadClock(r.Context())
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	err = a.listRows(r.Context(), base+" ORDER BY created_at DESC,id DESC LIMIT 51", args, func(rows listRows) error {
		for rows.Next() {
			var run summary
			var leaseUntil, readyAt *int64
			if err := rows.Scan(&run.ID, &run.Title, &run.Stage, &run.Created, &leaseUntil, &readyAt); err != nil {
				return err
			}
			run.Status = workflowRunStatus(run.Stage, leaseUntil, readyAt, now)
			runs = append(runs, run)
		}
		return rows.Err()
	})
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	var next string
	if len(runs) > 50 {
		runs = runs[:50]
		next = runs[49].ID
	}
	writeJSON(w, 200, struct {
		Runs []summary `json:"runs"`
		Next string    `json:"next,omitempty"`
	}{runs, next})
}

func (a *api) nextRun(w http.ResponseWriter, r *http.Request, access boardAccess) {
	step := r.URL.Query().Get("step")
	if _, ok := workflowStepByID(step); !ok {
		writeFailure(w, r, invalidRequest("choose the draft or review step"))
		return
	}
	if access.Archived {
		writeFailure(w, r, boardArchived)
		return
	}
	q := a.workflowQueries(r.Context())
	clock := "floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint"
	args := []any{access.ID, step}
	if a.local != nil {
		clock = "$3"
		args = append(args, time.Now().UnixMilli())
	}
	var id string
	err := q.row("SELECT id FROM workflow_runs WHERE board=$1 AND stage=$2 AND ready_at <= "+clock+" ORDER BY created_at,id LIMIT 1",
		args...).Scan(&id)
	switch {
	case errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows):
		w.WriteHeader(204)
	case err != nil:
		writeFailure(w, r, err)
	default:
		writeJSON(w, 200, map[string]string{"id": id})
	}
}

func (a *api) workflowReadClock(ctx context.Context) (int64, error) {
	if a.local != nil {
		return time.Now().UnixMilli(), nil
	}
	var now int64
	err := a.db.QueryRow(ctx, "SELECT floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint").Scan(&now)
	return now, err
}

func (a *api) showRun(w http.ResponseWriter, r *http.Request, access boardAccess) {
	q := a.workflowQueries(r.Context())
	run, err := getRun(q, access.ID, r.PathValue("run"))
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	now, err := a.workflowReadClock(r.Context())
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	status := run.status(now)
	actions := run.availableDecisions(access)
	run.Creator = 0
	for i := range run.Attempts {
		attempt := &run.Attempts[i]
		attempt.Token = 0
		if attempt.Retry != nil {
			attempt.Retry.Token = 0
		}
		if attempt.Decision != nil {
			attempt.Decision.Token = 0
		}
	}
	writeJSON(w, 200, struct {
		*workflowRun
		Status          string              `json:"status"`
		AsOf            int64               `json:"asOf"`
		Retryable       bool                `json:"retryable"`
		DecisionActions []runDecisionAction `json:"decisionActions"`
	}{run, status, now, status == "blocked" && run.Active != "" && len(run.Attempts) < workflowHistoryLimit, actions})
}

type runDecisionInput struct {
	Name     string `json:"name"`
	Required bool   `json:"required"`
}

type runDecisionAction struct {
	Action  string             `json:"action"`
	Attempt string             `json:"attempt"`
	Inputs  []runDecisionInput `json:"inputs"`
}

func (r *workflowRun) availableDecisions(access boardAccess) []runDecisionAction {
	actions := []runDecisionAction{}
	if access.Archived || !slices.Contains(access.Permissions, "manage") {
		return actions
	}
	review := r.attempt(r.Review)
	if r.canDecide(review, "approve") {
		actions = append(actions, runDecisionAction{"approve", review.ID, []runDecisionInput{}})
	}
	if r.canDecide(review, "request-changes") {
		actions = append(actions, runDecisionAction{"request-changes", review.ID, []runDecisionInput{{"reason", true}, {"text", false}}})
	}
	return actions
}

func (r *workflowRun) canDecide(attempt *runAttempt, action string) bool {
	return r.Stage == "approval" && attempt != nil && attempt.ID == r.Review && attempt.Decision == nil &&
		(action != "request-changes" || len(r.Attempts) < workflowHistoryLimit)
}

func (a *api) runArtifact(w http.ResponseWriter, r *http.Request, access boardAccess) {
	run, err := getRun(a.workflowQueries(r.Context()), access.ID, r.PathValue("run"))
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	attempt := run.attempt(r.PathValue("attempt"))
	if attempt == nil || attempt.Step != "draft" || attempt.Ended == 0 {
		writeError(w, 404, "artifact_not_found", "Draft artifact not found on this run.")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Disposition", `attachment; filename="revised-draft.txt"`)
	_, _ = w.Write([]byte(attempt.Output))
}

type runAction struct {
	Attempt string `json:"attempt"`
	Step    string `json:"step"`
	Output  string `json:"output"`
	Action  string `json:"action"`
	Reason  string `json:"reason"`
	Text    string `json:"text"`
}

type runClaim struct {
	Attempt   string `json:"attempt"`
	Text      string `json:"text"`
	Changes   string `json:"changes,omitempty"`
	LeaseEnds int64  `json:"leaseEnds"`
	RenewMs   int64  `json:"renewMs"`
}

func (a *api) mutateRun(operation string) func(http.ResponseWriter, *http.Request, boardAccess) {
	return func(w http.ResponseWriter, r *http.Request, access boardAccess) {
		input, err := decodeRequest[runAction](w, r)
		if err == nil && !workflowIDPattern.MatchString(input.Attempt) {
			err = invalidRequest("provide an attempt UUID")
		}
		if err == nil && operation == "complete" {
			err = validateWorkflowPayload(draftWorkflow().OutputSchema, map[string]any{"output": input.Output})
		}
		if err == nil && operation == "decision" {
			switch input.Action {
			case "approve":
				if input.Reason != "" || input.Text != "" {
					err = invalidRequest("approval does not take a reason or new draft")
				}
			case "request-changes":
				if strings.TrimSpace(input.Reason) == "" || len(input.Reason) > 4096 || strings.ContainsRune(input.Reason, 0) {
					err = invalidRequest("provide a nonblank reason of up to 4096 bytes without NUL characters")
				} else if input.Text != "" {
					err = validateWorkflowPayload(draftWorkflow().Schema, map[string]any{"title": "Revision", "text": input.Text})
				}
			default:
				err = invalidRequest("choose approve or request-changes")
			}
		}
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		if (operation == "claim" && !slices.Contains(access.Permissions, "post")) ||
			(operation == "complete" && !slices.Contains(access.Permissions, "take")) {
			writeError(w, 403, "forbidden", "Workers need both Take and Post permissions.")
			return
		}
		var claim *runClaim
		err = a.changeRun(r.Context(), access, func(q workflowQueries, now int64) error {
			run, err := getRun(q, access.ID, r.PathValue("run"))
			if err != nil {
				return err
			}
			claim, err = run.apply(operation, input, access, now)
			if err != nil {
				return err
			}
			return saveRun(q, access.ID, run, now)
		})
		if err != nil {
			writeFailure(w, r, err)
		} else if claim != nil {
			writeJSON(w, 200, claim)
		} else {
			w.WriteHeader(204)
		}
	}
}

func (r *workflowRun) apply(operation string, input runAction, access boardAccess, now int64) (*runClaim, error) {
	attempt := r.attempt(input.Attempt)
	owns := attempt != nil && attempt.Token == access.tokenID && r.Active == attempt.ID && attempt.LeaseEnds > now
	record := func() *runDecision {
		return &runDecision{Action: input.Action, Actor: access.Actor, Token: access.tokenID, At: now, Reason: input.Reason, Text: input.Text}
	}

	switch operation {
	case "claim":
		if attempt != nil {
			if !owns || attempt.Step != input.Step {
				return nil, claimExpired
			}
		} else {
			if r.Stage != input.Step || r.status(now) != "queued" {
				return nil, runUnavailable
			}
			r.Attempts = append(r.Attempts, runAttempt{
				ID: input.Attempt, Step: r.Stage, Actor: access.Actor, Token: access.tokenID,
				Started: now, LeaseEnds: now + workflowLease.Milliseconds(),
			})
			attempt = &r.Attempts[len(r.Attempts)-1]
			r.Active = attempt.ID
			r.Remaining--
		}
		text := r.Text
		if draft := r.attempt(r.Draft); draft != nil {
			text = draft.Output
		}
		if review := r.attempt(r.Review); attempt.Step == "draft" && review != nil && review.Decision != nil && review.Decision.Text != "" {
			text = review.Decision.Text
		}
		return &runClaim{attempt.ID, text, r.Changes, attempt.LeaseEnds, workflowLease.Milliseconds() / 3}, nil
	case "renew":
		if !owns {
			return nil, claimExpired
		}
		attempt.LeaseEnds = now + workflowLease.Milliseconds()
	case "complete":
		if attempt != nil && attempt.Token == access.tokenID && attempt.Ended != 0 {
			if attempt.Output != input.Output {
				return nil, runRequestConflict
			}
			return nil, nil
		}
		if !owns {
			return nil, claimExpired
		}
		step, ok := workflowStepByID(attempt.Step)
		if !ok {
			return nil, runUnavailable
		}
		attempt.Ended, attempt.Output = now, input.Output
		if step.ID == "draft" {
			r.Draft, r.Review = attempt.ID, ""
		} else {
			r.Review = attempt.ID
		}
		r.Stage, r.Active, r.Remaining = step.Next, "", autoAttempts
	case "decision":
		if attempt != nil && attempt.Decision != nil {
			previous := attempt.Decision
			if previous.Token == access.tokenID && previous.Action == input.Action && previous.Reason == input.Reason && previous.Text == input.Text {
				return nil, nil
			}
			return nil, runRequestConflict
		}
		if !r.canDecide(attempt, input.Action) {
			return nil, runUnavailable
		}
		if input.Action == "approve" {
			r.Stage = "approved"
		} else {
			r.Stage, r.Changes = "draft", input.Reason
		}
		attempt.Decision = record()
	case "retry":
		if attempt != nil && attempt.Retry != nil && attempt.Retry.Token == access.tokenID {
			return nil, nil
		}
		if r.status(now) != "blocked" || r.Active != input.Attempt || attempt == nil || len(r.Attempts) >= workflowHistoryLimit {
			return nil, runUnavailable
		}
		attempt.Retry = &runDecision{Action: "retry", Actor: access.Actor, Token: access.tokenID, At: now}
		r.Active, r.Remaining = "", autoAttempts
	}
	return nil, nil
}
