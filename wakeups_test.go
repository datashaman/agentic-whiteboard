package main

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestWaitingLookupWakesOnItsBoard(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &api{}
		start := time.Now()
		attempts := 0
		result, err := a.waitForEntry(t.Context(), "demo", 3*time.Second, func(context.Context) (entry, error) {
			attempts++
			switch attempts {
			case 1:
				a.wakeups.signal("other")
			case 2:
				// A commit can signal while the probe is returning its old result.
				a.wakeups.signal("demo")
			case 3:
				return entry{ID: "1"}, nil
			}
			return entry{}, pgx.ErrNoRows
		})
		if err != nil || result.ID != "1" || time.Since(start) != time.Second {
			t.Fatalf("got entry %q, error %v after %s", result.ID, err, time.Since(start))
		}
		if len(a.wakeups.waiters) != 0 {
			t.Fatal("completed lookup left a waiter registered")
		}

		ctx, cancel := context.WithCancel(t.Context())
		_, err = a.waitForEntry(ctx, "demo", 3*time.Second, func(context.Context) (entry, error) {
			cancel()
			return entry{}, pgx.ErrNoRows
		})
		if !errors.Is(err, context.Canceled) || len(a.wakeups.waiters) != 0 {
			t.Fatalf("canceled lookup returned %v, waiters: %v", err, a.wakeups.waiters)
		}
	})
}

func TestPostAndRepostSignalWaitingRequests(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Worker", "post,read,take")
	claimed := f.post(t, token, "original", `{"kind":"work"}`)
	f.call(t, "POST", "demo/take", token, "take", `{"entryId":"`+claimed.ID+`"}`, 200, nil)

	wake := make(chan struct{}, 1)
	a := &api{db: f.db, local: f.local}
	a.wakeups.waiters = map[string]map[chan struct{}]struct{}{"demo": {wake: {}}}
	handler := a.handler("", nil)
	for _, operation := range []struct{ path, body string }{
		{"/entries", `{"payload":{"kind":"work"}}`},
		{"/entries/" + claimed.ID + "/repost", `{}`},
	} {
		r := httptest.NewRequest("POST", "/api/boards/demo"+operation.path, strings.NewReader(operation.body))
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Idempotency-Key", operation.path)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, r)
		if response.Code != 201 {
			t.Fatalf("%s returned %d: %s", operation.path, response.Code, response.Body)
		}
		select {
		case <-wake:
		default:
			t.Fatalf("%s did not signal the waiting request", operation.path)
		}
	}
}
