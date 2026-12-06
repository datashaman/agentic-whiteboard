package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestExampleWorkerTakesMatchingWorkAndPostsResult(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("install Node.js 22 or later to run the example worker test")
	}
	f := newAPIFixture(t)
	_, poster := f.token(t, "demo", "Maintainer", "post,read")
	_, worker := f.token(t, "demo", "Uppercase worker", "take,post")
	_, taker := f.token(t, "demo", "Take-only worker", "take")
	unrelated := f.post(t, poster, "unrelated", `{"kind":"work","action":"review"}`)
	work := f.post(t, poster, "example", `{"schema":"whiteboard/uppercase-work@1","kind":"work","action":"uppercase","task":"uppercase-demo","text":"Hello, whiteboard!"}`)

	cert := filepath.Join(t.TempDir(), "whiteboard.pem")
	trust := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.server.Certificate().Raw})
	if err := os.WriteFile(cert, trust, 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	run := func(token string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, node, "examples/uppercase-worker.mjs")
		cmd.Env = append(cmd.Environ(),
			"BOARD_URL="+f.server.URL+"/api/boards/demo",
			"BOARD_TOKEN="+token,
			"NODE_EXTRA_CA_CERTS="+cert,
		)
		return cmd.CombinedOutput()
	}
	if output, err := run(taker); err == nil || !strings.Contains(string(output), "needs both Take and Post") {
		t.Fatalf("take-only worker should fail before claiming: %v\n%s", err, output)
	}
	f.operator(t, "board", "archive", "demo")
	if output, err := run(worker); err == nil || !strings.Contains(string(output), "Board archived") {
		t.Fatalf("worker should stop on an archived board: %v\n%s", err, output)
	}
	assertEntries(t, f.browse(t, poster, `{"action":"uppercase"}`), work.ID)
	f.operator(t, "board", "reopen", "demo")
	if output, err := run(worker); err != nil {
		t.Fatalf("run worker: %v\n%s", err, output)
	}

	assertEntries(t, f.browse(t, poster, `{"kind":"work"}`), unrelated.ID)
	results := f.browse(t, poster, `{"kind":"result","task":"uppercase-demo"}`)
	if len(results) != 1 {
		t.Fatalf("wanted one result, got %d", len(results))
	}
	var payload struct{ Schema, SourceEntryID, Text string }
	if err := json.Unmarshal(results[0].Payload, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Schema != "whiteboard/uppercase-result@1" || payload.SourceEntryID != work.ID || payload.Text != "HELLO, WHITEBOARD!" {
		t.Fatalf("unexpected result: %+v", payload)
	}
}

func TestWatchingWorkerSurvivesIdleWaitAndFinishesOnShutdown(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX process signals")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("install Node.js 22 or later to run the example worker test")
	}
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Worker", "read,post,take")
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()

	lastPost := make(chan struct{})
	finishPost := make(chan struct{})
	takeKeys := make(chan string, 3)
	var takes atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/boards/demo/take" {
			attempt := takes.Add(1)
			if attempt <= 3 {
				takeKeys <- r.Header.Get("Idempotency-Key")
			}
			if attempt <= 2 {
				writeError(w, 503, "lookup_timed_out", "test interruption")
				return
			}
		}
		if r.URL.Path == "/api/boards/demo/entries" {
			body, err := io.ReadAll(r.Body)
			if err != nil {
				t.Errorf("read intercepted post: %v", err)
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
			if bytes.Contains(body, []byte(`"task":"last"`)) {
				close(lastPost)
				select {
				case <-finishPost:
				case <-ctx.Done():
					return
				}
			}
		}
		f.server.Config.Handler.ServeHTTP(w, r)
	}))
	defer server.Close()
	defer cancel()

	cert := filepath.Join(t.TempDir(), "watch.pem")
	trust := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(cert, trust, 0600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(ctx, node, "examples/uppercase-worker.mjs", "--watch")
	cmd.Env = append(cmd.Environ(), "BOARD_URL="+server.URL+"/api/boards/demo", "BOARD_TOKEN="+token, "NODE_EXTRA_CA_CERTS="+cert)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	idle := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		lines := bufio.NewScanner(stdout)
		for lines.Scan() {
			if strings.HasPrefix(lines.Text(), "No work") {
				select {
				case <-idle:
				default:
					close(idle)
				}
			}
		}
		done <- cmd.Wait()
	}()
	select {
	case <-idle:
	case err := <-done:
		t.Fatalf("worker stopped before it could resume waiting: %v\n%s", err, &stderr)
	case <-ctx.Done():
		t.Fatal("worker did not finish an idle wait")
	}
	if first, retry, afterBackoff := <-takeKeys, <-takeKeys, <-takeKeys; first == "" || first != retry || first != afterBackoff {
		t.Fatal("transient Take retries changed request identity")
	}

	first := f.post(t, token, "first", `{"kind":"work","action":"uppercase","task":"first","text":"one"}`)
	last := f.post(t, token, "last", `{"kind":"work","action":"uppercase","task":"last","text":"two"}`)
	select {
	case <-lastPost:
	case err := <-done:
		t.Fatalf("worker stopped before posting its second result: %v\n%s", err, &stderr)
	case <-ctx.Done():
		t.Fatal("worker did not attempt its second result")
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	close(finishPost)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("worker shutdown: %v\n%s", err, &stderr)
		}
	case <-ctx.Done():
		t.Fatal("worker did not shut down")
	}
	for _, want := range []struct{ id, text string }{{first.ID, "ONE"}, {last.ID, "TWO"}} {
		result := f.browse(t, token, `{"kind":"result","sourceEntryId":"`+want.id+`","text":"`+want.text+`"}`)
		if len(result) != 1 {
			t.Fatalf("entry %s has %d matching results", want.id, len(result))
		}
	}
}
