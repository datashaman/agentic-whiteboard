//go:build !linda

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"testing"
	"time"
)

func TestManagedDraftRunRecoverySQLite(t *testing.T) {
	t.Setenv("WHITEBOARD_TEST_BACKEND", "sqlite")
	TestManagedDraftRunRecovery(t)
}

func TestManagedDraftRunRecovery(t *testing.T) {
	f := newAPIFixture(t)
	ctx := context.Background()
	_, author := f.token(t, "demo", "Author", "post")
	_, manager := f.token(t, "demo", "Manager", "read,manage")
	_, reader := f.token(t, "demo", "Observer", "read")
	_, writer := f.token(t, "demo", "Writer", "post,take")
	_, first := f.token(t, "demo", "Original reviewer", "post,take")
	_, replacement := f.token(t, "demo", "Replacement reviewer", "post,take")
	f.operator(t, "board", "create", "other", "Other")
	_, outside := f.token(t, "other", "Other manager", "read,manage")

	const id = "10000000-0000-0000-0000-000000000000"
	const runPath = "demo/runs/" + id
	const artifact = "Reviewed draft.\n"
	attemptID := func(number int) string { return fmt.Sprintf("20000000-0000-0000-0000-%012d", number) }
	draft, stalled, second, final := attemptID(1), attemptID(2), attemptID(3), attemptID(4)
	makeBody := func(fields map[string]string) string {
		data, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	call := func(token, op string, data map[string]string, expected int, dest any) {
		t.Helper()
		f.call(t, http.MethodPost, runPath+"/"+op, token, "", makeBody(data), expected, dest)
	}
	expire := func(id string) {
		t.Helper()
		q := (&api{local: f.local, db: f.db}).queries(ctx)
		run, err := getRun(q, "demo", id)
		if err != nil {
			t.Fatal(err)
		}
		run.attempt(run.Active).LeaseEnds = time.Now().Add(-time.Second).UnixMilli()
		if err := saveRun(q, "demo", run, time.Now().UnixMilli()); err != nil {
			t.Fatal(err)
		}
	}

	input := makeBody(map[string]string{"id": id, "title": "Draft", "text": "reviewed draft"})
	f.call(t, "POST", "demo/runs", author, "", input, 409, nil)
	f.operator(t, "workflow", "install", "demo", draftWorkflowID)
	f.operator(t, "workflow", "install", "demo", draftWorkflowID)
	f.operator(t, "schemas", "strict", "demo", "on")
	f.call(t, "POST", "demo/runs", author, "", makeBody(map[string]string{"id": id, "title": "Draft", "text": " "}), 400, nil)
	f.call(t, "POST", "demo/runs", author, "", input, 201, nil)
	f.call(t, "POST", "demo/runs", author, "", input, 201, nil)
	f.call(t, "GET", "other/runs/"+id, outside, "", "", 404, nil)
	f.call(t, "GET", runPath, author, "", "", 403, nil)

	var claim runClaim
	call(writer, "claim", map[string]string{"attempt": draft, "step": "draft"}, 200, &claim)
	if claim.Text != "reviewed draft" || claim.RenewMs <= 0 {
		t.Fatalf("invalid claim: %+v", claim)
	}
	call(first, "claim", map[string]string{"attempt": draft, "step": "draft"}, 409, nil)
	call(writer, "renew", map[string]string{"attempt": draft}, 204, nil)
	call(writer, "complete", map[string]string{"attempt": draft, "output": artifact}, 204, nil)
	call(writer, "complete", map[string]string{"attempt": draft, "output": artifact}, 204, nil)
	call(writer, "complete", map[string]string{"attempt": draft, "output": "Other text"}, 409, nil)
	call(first, "claim", map[string]string{"attempt": stalled, "step": "review"}, 200, &claim)
	if claim.Text != artifact {
		t.Fatalf("review did not receive exact draft %q", claim.Text)
	}
	f.call(t, "GET", "demo/runs/next?step=review", replacement, "", "", 204, nil)

	f.restart(t)
	f.call(t, "POST", "demo/runs", author, "", input, 201, nil)
	expire(id)
	f.call(t, "GET", "demo/runs/next?step=review", replacement, "", "", 200, nil)
	call(replacement, "claim", map[string]string{"attempt": second, "step": "review"}, 200, nil)
	call(first, "complete", map[string]string{"attempt": stalled, "output": "Late original"}, 409, nil)
	expire(id)
	f.call(t, "GET", "demo/runs/next?step=review", replacement, "", "", 204, nil)
	checkRetry := func(token, status string, retryable bool, want *runActionOffer) {
		t.Helper()
		var response struct {
			Status      string
			Retryable   bool
			RetryAction *runActionOffer
		}
		f.call(t, "GET", runPath, token, "", "", 200, &response)
		if response.Status != status || response.Retryable != retryable || !reflect.DeepEqual(response.RetryAction, want) {
			t.Fatalf("status = %q, retryable = %v, retry action = %+v; want %q, %v, %+v",
				response.Status, response.Retryable, response.RetryAction, status, retryable, want)
		}
	}
	retry := &runActionOffer{"retry", second, []runDecisionInput{}}
	checkRetry(manager, "blocked", true, retry)
	checkRetry(reader, "blocked", true, nil)
	f.operator(t, "board", "archive", "demo")
	checkRetry(manager, "blocked", true, nil)
	f.operator(t, "board", "reopen", "demo")
	call(manager, "retry", map[string]string{"attempt": stalled}, 409, nil)
	call(reader, "retry", map[string]string{"attempt": second}, 403, nil)
	call(manager, retry.Action, map[string]string{"attempt": retry.Attempt}, 204, nil)
	call(manager, retry.Action, map[string]string{"attempt": retry.Attempt}, 204, nil)
	checkRetry(manager, "queued", false, nil)
	call(replacement, "claim", map[string]string{"attempt": final, "step": "review"}, 200, nil)
	call(replacement, "complete", map[string]string{"attempt": final, "output": "Replacement result"}, 204, nil)
	checkDecisions := func(token string, want []runActionOffer) {
		t.Helper()
		var response struct {
			Actions []runActionOffer `json:"decisionActions"`
		}
		f.call(t, "GET", runPath, token, "", "", 200, &response)
		if !reflect.DeepEqual(response.Actions, want) {
			t.Fatalf("decision actions = %+v, want %+v", response.Actions, want)
		}
	}
	checkDecisions(manager, []runActionOffer{
		{"approve", final, []runDecisionInput{}},
		{"request-changes", final, []runDecisionInput{{"reason", true}, {"text", false}}},
	})
	checkDecisions(reader, []runActionOffer{})
	f.operator(t, "board", "archive", "demo")
	checkDecisions(manager, []runActionOffer{})
	f.operator(t, "board", "reopen", "demo")
	call(manager, "decision", map[string]string{"attempt": stalled, "action": "approve"}, 409, nil)
	call(reader, "decision", map[string]string{"attempt": final, "action": "approve"}, 403, nil)
	call(manager, "decision", map[string]string{"attempt": final, "action": "approve"}, 204, nil)
	call(manager, "decision", map[string]string{"attempt": final, "action": "approve"}, 204, nil)
	checkDecisions(manager, []runActionOffer{})
	call(manager, "decision", map[string]string{"attempt": final, "action": "request-changes", "reason": "Stale decision"}, 409, nil)
	var done workflowRun
	f.call(t, "GET", runPath, manager, "", "", 200, &done)
	if done.Stage != "approved" || done.Review != final || len(done.Attempts) != 4 ||
		done.attempt(final).Decision.Actor != "Manager" || done.attempt(stalled).Output != "" ||
		done.attempt(second).Retry.Actor != "Manager" {
		t.Fatalf("unexpected run history: %+v", done)
	}
	file := f.request(ctx, "GET", runPath+"/artifacts/"+draft, reader, "", "")
	file.want(t, 200, nil)
	if string(file.body) != artifact {
		t.Fatalf("downloaded %q, want exact bytes %q", file.body, artifact)
	}

	const nextID = "30000000-0000-0000-0000-000000000000"
	f.call(t, "POST", "demo/runs", author, "", makeBody(map[string]string{
		"id": nextID, "title": "Concurrent claims", "text": "only one writer owns this",
	}), 201, nil)
	type claimant struct{ token, attempt string }
	contenders := []claimant{{writer, attemptID(5)}, {first, attemptID(6)}}
	start := make(chan struct{})
	replies := make(chan apiResponse, len(contenders))
	for _, contender := range contenders {
		body := makeBody(map[string]string{"attempt": contender.attempt, "step": "draft"})
		go func() {
			<-start
			replies <- f.request(ctx, "POST", "demo/runs/"+nextID+"/claim", contender.token, "", body)
		}()
	}
	close(start)
	codes := map[int]int{}
	for range contenders {
		reply := <-replies
		if reply.err != nil {
			t.Fatal(reply.err)
		}
		codes[reply.status]++
	}
	if codes[200] != 1 || codes[409] != 1 {
		t.Fatalf("concurrent claims returned %v", codes)
	}
	var page struct {
		Runs []struct{ ID, Status string }
	}
	f.call(t, "GET", "demo/runs", manager, "", "", 200, &page)
	if len(page.Runs) != 2 || page.Runs[0].ID != nextID || page.Runs[0].Status != "running" || page.Runs[1].Status != "approved" {
		t.Fatalf("unexpected run list: %+v", page)
	}

}
