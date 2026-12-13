package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSQLiteContract(t *testing.T) {
	t.Setenv("WHITEBOARD_TEST_BACKEND", "sqlite")
	for _, tc := range []struct {
		name string
		run  func(*testing.T)
	}{
		{"BoardTokens", TestBoardTokensAreScopedAndRevocable}, {"CreateBoard", TestBoardCreationRequiresTheServerCredentialAndReplaysSafely},
		{"Unicode", TestUnpairedSurrogateIdentity}, {"Expiry", TestEntryDeadlinePreservesActivityAndIdempotency}, {"Archive", TestArchivePreservesReadsAndRecoveryWhilePausingMutations},
		{"Matching", TestBrowseMatchesExactTopLevelValuesOldestFirst}, {"Clauses", TestEntryFilterClauses}, {"Exponents", TestBrowseMatchesEquivalentLongExponents},
		{"Read", TestReadReturnsOldestMatchWithoutTakingIt}, {"ConcurrentTake", TestConcurrentTakeClaimsOneEntryAndExactTakeKeepsItsTarget},
		{"Retries", TestConcurrentRetriesShareOneMutation}, {"Restart", TestHistoryPreservesSuccessfulMutationsAndReplayAcrossRestart},
		{"Recovery", TestPermissionsAndRecoveryAreBoardScoped}, {"Pagination", TestPagedListsKeepFullEntryAvailable}, {"Wait", TestWaitTimesOutOrCompletesAfterAMatchingPost},
		{"EntrySchema", TestDraftReviewEntrySchema},
		{"ArtifactAcceptance", TestArtifactAcceptanceSchema},
		{"BoardSchemas", TestBoardSchemaRegistration},
		{"StrictSchemaPolicy", TestStrictBoardSchemaPolicy},
		{"SubscriptionManagement", TestOutboundSubscriptionManagement},
		{"PayloadPageCursor", TestPayloadPageCursor},
		{"ParallelDelivery", TestOutboundDispatchOverlapsDestinations},
		{"DeliveryAcrossRestart", TestOutboundDeliveryAcrossRestart},
		{"DeliveryRetry", TestOutboundRetryUsesRotatedSecret},
		{"DeliveryRollback", TestOutboundEnqueueFailureRollsBackPost},
		{"DeliveryExpiry", TestOutboundStopsAtEntryExpiry},
		{"DeliveryClaimRecovery", TestAbandonedOutboundClaimIsRecovered},
		{"TypedBugTriage", TestTypedBugTriageRoundTrip},
		{"TaskView", TestTaskViewOptIn},
		{"Overview", TestOverviewListsDistinctIssues},
		{"EntryView", TestEntryViewConfigurationAndProjection},
		{"PagedTasks", TestPagedTasksPreserveTypedIssuesAndAttributeResults},
	} {
		t.Run(tc.name, tc.run)
	}
}

func TestLocalPaths(t *testing.T) {
	home := t.TempDir()
	cfg := filepath.Join(home, "board.toml")
	if err := os.WriteFile(cfg, []byte("[files]\ndirectory='outputs'"), 0600); err != nil {
		t.Fatal(err)
	}
	c, args, err := loadSettings([]string{"serve", "--config", cfg})
	if err != nil || len(args) != 1 || c.files != filepath.Join(home, "outputs") {
		t.Fatal(c, args, err)
	}
	if err := os.Mkdir(c.data, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(home, "alias")
	if err := os.Symlink(c.data, link); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{home, c.data, filepath.Join(c.data, "child"), filepath.Join(link, "child")} {
		c.files = bad
		if c.checkRoots() == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestLocalFiles(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "db")
	s, err := openLocal(t.Context(), dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer s.db.Close()
	f := &apiFixture{local: s}
	f.operator(t, "board", "create", "demo", "Test")
	_, token := f.token(t, "demo", "user", "post,read")
	_, reader := f.token(t, "demo", "reviewer", "read")
	directory := t.TempDir()
	root, err := os.OpenRoot(directory)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	handle := (&api{local: s}).fileHandler(root)
	call := func(method, name, secret string, status int) string {
		t.Helper()
		r := httptest.NewRequest(method, "/", strings.NewReader("bytes"))
		r.SetPathValue("slug", "demo")
		r.SetPathValue("name", name)
		r.Header.Set("Authorization", "Bearer "+secret)
		w := httptest.NewRecorder()
		handle(w, r)
		if w.Code != status {
			t.Fatalf("%s %s: %d %s", method, name, w.Code, w.Body)
		}
		return w.Body.String()
	}
	if call("GET", "", reader, 200) != "[]\n" {
		t.Fatal("new board must have an empty file list")
	}
	call(http.MethodPut, "draft", token, 201)
	call("PUT", "draft", token, 409)
	if call("GET", "draft", reader, 200) != "bytes" {
		t.Fatal("wrong bytes")
	}
	call("PUT", "other", reader, 403)
	call("GET", "draft", "wrong", 401)
	call("PUT", "../whiteboard.db", token, 404)
	dirs, err := os.ReadDir(directory)
	if err != nil || len(dirs) != 1 {
		t.Fatal(dirs, err)
	}
	if err = os.Symlink(dbPath, filepath.Join(directory, dirs[0].Name(), "escape")); err != nil {
		t.Fatal(err)
	}
	call("GET", "escape", token, 404)
	call("PUT", "escape", token, 409)
	if call("GET", "", reader, 200) != "[\"draft\"]\n" {
		t.Fatal("list must contain regular files only")
	}
	call("GET", "", "wrong", 401)
}

func TestFilePublishRequiresADurableParent(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not support syncing directory handles")
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Close(); err != nil {
		t.Fatal(err)
	}
	files, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer files.Close()
	if err := files.WriteFile(".upload-temp", []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := publishFile(root, files, ".upload-temp", "draft"); err == nil {
		t.Fatal("published despite the parent sync failing")
	}
	if _, err := files.Stat("draft"); !os.IsNotExist(err) {
		t.Fatalf("expected no public link, got %v", err)
	}
}
