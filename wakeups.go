package main

import (
	"context"
	"sync"
	"time"
)

type boardWakeups struct {
	mu      sync.Mutex
	waiters map[string]map[chan struct{}]struct{}
}

func (w *boardWakeups) signal(board string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for waiter := range w.waiters[board] {
		select {
		case waiter <- struct{}{}:
		default:
		}
	}
}

func (a *api) waitForEntry(ctx context.Context, board string, wait time.Duration, attempt func(context.Context) (entry, error)) (entry, error) {
	if wait == 0 {
		return attempt(ctx)
	}
	// Register before the first probe so commits during that probe can wake it.
	wake := make(chan struct{}, 1)
	w := &a.wakeups
	w.mu.Lock()
	if w.waiters == nil {
		w.waiters = make(map[string]map[chan struct{}]struct{})
	}
	if w.waiters[board] == nil {
		w.waiters[board] = make(map[chan struct{}]struct{})
	}
	w.waiters[board][wake] = struct{}{}
	w.mu.Unlock()
	defer func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		delete(w.waiters[board], wake)
		if len(w.waiters[board]) == 0 {
			delete(w.waiters, board)
		}
	}()
	return waitForEntry(ctx, wait, wake, attempt)
}
