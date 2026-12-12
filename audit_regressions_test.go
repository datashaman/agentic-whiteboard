package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestFinalLookupDistinguishesTimeoutFromNoMatch(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, probeErr := range []error{context.DeadlineExceeded, pgx.ErrNoRows} {
			_, err := waitForEntry(t.Context(), time.Millisecond, nil, func(ctx context.Context) (entry, error) {
				<-ctx.Done()
				return entry{}, probeErr
			})
			if probeErr == pgx.ErrNoRows {
				if !errors.Is(err, probeErr) {
					t.Fatalf("empty final probe returned %v", err)
				}
			} else {
				var apiErr *apiError
				if !errors.As(err, &apiErr) || apiErr.status != 503 || apiErr.Code != "lookup_timed_out" {
					t.Fatalf("timed-out final probe returned %v", err)
				}
			}
		}
	})
}

func TestStagedUploadChecksCurrentAccess(t *testing.T) {
	f := newAPIFixture(t)
	a := &api{db: f.db, local: f.local}
	id, token := f.token(t, "demo", "Uploader", "post")
	access, err := a.authenticate(t.Context(), "demo", "Bearer "+token)
	if err != nil {
		t.Fatal(err)
	}
	published := 0
	publish := func() error { published++; return nil }
	if err := a.publishUpload(t.Context(), access, publish); err != nil {
		t.Fatal(err)
	}
	f.operator(t, "board", "archive", "demo")
	f.operator(t, "board", "reopen", "demo")
	if err := a.publishUpload(t.Context(), access, publish); !errors.Is(err, boardArchived) {
		t.Fatalf("upload across archive and reopen: %v", err)
	}
	access, err = a.authenticate(t.Context(), "demo", "Bearer "+token)
	if err != nil {
		t.Fatal(err)
	}
	f.operator(t, "access", "revoke", "demo", id)
	if err := a.publishUpload(t.Context(), access, publish); !errors.Is(err, unauthorized) || published != 1 {
		t.Fatalf("revoked upload returned %v, published %d files", err, published)
	}
}

func TestPagedTasksPreserveTypedIssuesAndAttributeResults(t *testing.T) {
	if !applicationPresets {
		t.Skip("requires the Tasks preset")
	}
	f := newAPIFixture(t)
	f.operator(t, "board", "task-view", "demo", "legacy")
	_, token := f.token(t, "demo", "Operator", "read,post,take")
	number := f.post(t, token, "number", `{"kind":"work","task":"same","issue":42}`)
	str := f.post(t, token, "string", `{"kind":"work","task":"same","issue":"42"}`)
	f.post(t, token, "blank", `{"kind":"work","task":" \t\u00a0\ufeff "}`)
	for i := 0; i < pageSize; i++ {
		f.post(t, token, fmt.Sprintf("new-%d", i), fmt.Sprintf(`{"kind":"work","task":"new-%d"}`, i))
	}
	getTasks := func(query string) (cards []taskCard, cursor string) {
		t.Helper()
		var page struct {
			Cards      []taskCard
			NextCursor string
		}
		f.call(t, "GET", "demo/tasks"+query, token, "", "", 200, &page)
		return page.Cards, page.NextCursor
	}
	cards, cursor := getTasks("")
	if len(cards) != pageSize || cursor == "" {
		t.Fatalf("first page has %d cards and cursor %q", len(cards), cursor)
	}
	cards, cursor = getTasks("?cursor=" + cursor)
	if len(cards) != 2 || cards[0].Entry.ID != str.ID || cards[1].Entry.ID != number.ID || cursor != "" {
		t.Fatalf("second page: %+v, cursor %q", cards, cursor)
	}

	f.call(t, "POST", "demo/take", token, "claim", fmt.Sprintf(`{"entryId":%q}`, number.ID), 200, nil)
	f.post(t, token, "ambiguous", `{"kind":"result","task":"same"}`)
	if cards, _ := getTasks("?filter=result"); len(cards) != 0 {
		t.Fatalf("ambiguous legacy result advanced a task: %+v", cards)
	}
	linked := f.post(t, token, "linked", fmt.Sprintf(`{"kind":"result","task":"same","sourceEntryId":%q}`, number.ID))
	if cards, _ := getTasks("?filter=result&issue=42.0"); len(cards) != 1 || cards[0].Entry.ID != number.ID || cards[0].Actor != "Operator" {
		t.Fatalf("linked result did not advance the numeric issue: %+v", cards)
	}
	if cards, _ := getTasks("?issue=" + url.QueryEscape(`"42"`)); len(cards) != 1 || cards[0].Entry.ID != str.ID {
		t.Fatalf("string issue selected the wrong task: %+v", cards)
	}

	scope := "?issue=42&task=" + url.QueryEscape(`"same"`)
	var live struct{ Entries []observedEntry }
	f.call(t, "POST", "demo/browse"+scope, token, "", "{}", 200, &live)
	if len(live.Entries) != 1 || live.Entries[0].ID != linked.ID {
		t.Fatalf("filtered live entries: %+v", live.Entries)
	}
	var history struct{ Events []observedEvent }
	f.call(t, "GET", "demo/history"+scope, token, "", "", 200, &history)
	if len(history.Events) != 3 || history.Events[0].Entry.ID != linked.ID || history.Events[1].Entry.ID != number.ID || history.Events[2].Entry.ID != number.ID {
		t.Fatalf("filtered history: %+v", history.Events)
	}
}

func TestTaskViewOptIn(t *testing.T) {
	if !applicationPresets {
		t.Skip("requires the Tasks preset")
	}
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Operator", "read,post,take,manage")
	_, reader := f.token(t, "demo", "Reader", "read")
	var board boardAccess
	f.call(t, "GET", "demo", reader, "", "", 200, &board)
	if board.TaskView != "off" {
		t.Fatal(board.TaskView)
	}
	f.call(t, "GET", "demo/tasks", reader, "", "", 404, nil)
	f.call(t, "POST", "demo/task-view", reader, "", `{"mode":"typed"}`, 403, nil)
	f.call(t, "POST", "demo/task-view", token, "", `{"mode":"unknown"}`, 400, nil)
	f.call(t, "POST", "demo/task-view", token, "", `{"mode":"typed"}`, 204, nil)
	legacy := f.post(t, token, "legacy", `{"kind":"work","task":"old"}`)
	typed := f.post(t, token, "typed", `{"schema":"whiteboard/uppercase-work@1","kind":"work","action":"uppercase","task":"new","text":"draft"}`)
	f.restart(t)
	f.call(t, "GET", "demo", reader, "", "", 200, &board)
	if board.TaskView != "typed" {
		t.Fatal(board.TaskView)
	}
	var page struct{ Cards []taskCard }
	f.call(t, "GET", "demo/tasks", reader, "", "", 200, &page)
	if len(page.Cards) != 1 || page.Cards[0].Entry.ID != typed.ID {
		t.Fatal(page.Cards)
	}
	f.operator(t, "board", "task-view", "demo", "legacy")
	f.call(t, "GET", "demo/tasks", reader, "", "", 200, &page)
	if len(page.Cards) != 2 || page.Cards[1].Entry.ID != legacy.ID {
		t.Fatal(page.Cards)
	}
	f.call(t, "POST", "demo/task-view", token, "", `{"mode":"typed"}`, 204, nil)
	f.call(t, "POST", "demo/take", token, "take-typed", fmt.Sprintf(`{"entryId":%q}`, typed.ID), 200, nil)
	f.post(t, token, "untyped-result", fmt.Sprintf(`{"kind":"result","task":"new","sourceEntryId":%q}`, typed.ID))
	f.call(t, "GET", "demo/tasks?filter=result", reader, "", "", 200, &page)
	if len(page.Cards) != 0 {
		t.Fatal(page.Cards)
	}
	f.post(t, token, "typed-result", fmt.Sprintf(`{"schema":"whiteboard/uppercase-result@1","kind":"result","task":"new","sourceEntryId":%q,"text":"DRAFT"}`, typed.ID))
	f.call(t, "GET", "demo/tasks?filter=result", reader, "", "", 200, &page)
	if len(page.Cards) != 1 || page.Cards[0].Entry.ID != typed.ID || page.Cards[0].Lane != "result" {
		t.Fatal(page.Cards)
	}
	f.call(t, "POST", "demo/task-view", token, "", `{"mode":"off"}`, 204, nil)
	f.call(t, "GET", "demo/tasks", reader, "", "", 404, nil)
}
