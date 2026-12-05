package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

func TestTypedBugTriageRoundTrip(t *testing.T) {
	f := newAPIFixture(t)
	_, manager := f.token(t, "demo", "Manager", "manage")
	_, submitter := f.token(t, "demo", "Submitter", "post,read")
	_, worker := f.token(t, "demo", "Worker", "take,post")
	for _, name := range []string{"bug-report", "bug-triage-result"} {
		definition, err := os.ReadFile("examples/schemas/" + name + ".json")
		if err != nil {
			t.Fatal(err)
		}
		f.call(t, "POST", "demo/schemas", manager, "", string(definition), 201, nil)
	}
	report := f.post(t, submitter, "report", `{"schema":"board/bug-report@1","kind":"work","task":"login-42","title":"Login fails","steps":["Submit the form"]}`)
	var work observedEntry
	f.call(t, "POST", "demo/take", worker, "triage", `{"pattern":{"schema":"board/bug-report@1","kind":"work"}}`, 200, &work)
	if work.ID != report.ID {
		t.Fatalf("worker took %s, want %s", work.ID, report.ID)
	}
	body := fmt.Sprintf(`{"payload":{"schema":"board/bug-triage-result@1","kind":"result","task":"login-42","sourceEntryId":%q,"outcome":"reproduced"}}`, work.ID)
	read := fmt.Sprintf(`{"pattern":{"schema":"board/bug-triage-result@1","sourceEntryId":%q}}`, report.ID)
	f.call(t, "POST", "demo/entries", worker, "result", strings.Replace(body, `"reproduced"`, `"unknown"`, 1), 400, nil)
	f.call(t, "POST", "demo/read", submitter, "", read, 204, nil)
	var result, received observedEntry
	f.call(t, "POST", "demo/entries", worker, "result", body, 201, &result)
	f.call(t, "POST", "demo/read", submitter, "", read, 200, &received)
	if received.ID != result.ID {
		t.Fatalf("submitter read %s, want %s", received.ID, result.ID)
	}
}

func TestDraftReviewEntrySchema(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Reviewer", "post,read,take")
	const typed = `{"schema":"whiteboard/draft-review-work@1","kind":"work","action":"review-draft","task":"release","text":"Ready.","issue":9007199254740993}`
	const take = `{"pattern":{"kind":"work","action":"review-draft","schema":"whiteboard/draft-review-work@1"}}`
	const untyped = `{"kind":"work","action":"review-draft","task":"release","text":"Legacy.","schema":"workflow-local"}`
	for _, tc := range []struct{ payload, message string }{
		{strings.Replace(typed, `"text":"Ready."`, `"text":12`, 1), "/text"},
		{strings.Replace(typed, `"Ready."`, `" \u00a0\ufeff "`, 1), "/text"},
		{strings.Replace(typed, `,"task":"release"`, "", 1), "task"},
		{strings.Replace(typed, "@1", "@2", 1), "unknown entry schema"},
	} {
		res := f.request(t.Context(), "POST", "demo/entries", token, "typed-post", `{"payload":`+tc.payload+`}`)
		res.want(t, 400, nil)
		if !strings.Contains(string(res.body), tc.message) {
			t.Fatalf("expected %q in %s", tc.message, res.body)
		}
	}
	f.call(t, "POST", "demo/take", token, "empty", take, 204, nil)
	legacy := f.post(t, token, "untyped-post", untyped)
	original := f.post(t, token, "typed-post", typed)
	var taken observedEntry
	f.call(t, "POST", "demo/take", token, "take", take, 200, &taken)
	if taken.ID != original.ID || !strings.Contains(string(taken.Payload), "9007199254740993") {
		t.Fatalf("took %+v, want typed entry %s with the exact issue number", taken, original.ID)
	}
	if replay := f.post(t, token, "typed-post", typed); replay.ID != original.ID {
		t.Fatalf("replay returned %s, want %s", replay.ID, original.ID)
	}
	f.call(t, "POST", "demo/entries", token, "typed-post", `{"payload":`+strings.Replace(typed, `"Ready."`, `null`, 1)+`}`, 409, nil)
	var reposted observedEntry
	f.call(t, "POST", "demo/entries/"+original.ID+"/repost", token, "repost", `{}`, 201, &reposted)
	if reposted.ID == original.ID || string(reposted.Payload) != string(original.Payload) {
		t.Fatalf("repost returned %+v, want a new entry with payload %s", reposted, original.Payload)
	}
	assertEntries(t, f.browse(t, token, `{"kind":"work"}`), legacy.ID, reposted.ID)
}

func TestArtifactAcceptanceSchema(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Reviewer", "post,read")
	const payload = `{"schema":"whiteboard/artifact-acceptance@1","kind":"acceptance","task":"draft","sourceEntryId":"1","report":{"uri":"http://127.0.0.1:8080/files/demo/report.txt"}}`
	for _, field := range []string{`,"sourceEntryId":"1"`, `,"report":{"uri":"http://127.0.0.1:8080/files/demo/report.txt"}`} {
		f.call(t, "POST", "demo/entries", token, "accept", `{"payload":`+strings.Replace(payload, field, "", 1)+`}`, 400, nil)
	}
	accepted := f.post(t, token, "accept", payload)
	assertEntries(t, f.browse(t, token, `{"schema":"whiteboard/artifact-acceptance@1"}`), accepted.ID)
}

func TestBoardSchemaRegistration(t *testing.T) {
	f := newAPIFixture(t)
	_, manager := f.token(t, "demo", "Manager", "manage")
	_, poster := f.token(t, "demo", "Poster", "post,take")
	f.operator(t, "board", "create", "other", "Other board")
	_, other := f.token(t, "other", "Other manager", "manage,post")
	const registration = `{"id":"board/bug-report@1","definition":{"type":"object","required":["title"],"properties":{"title":{"$ref":"#/$defs/title"},"issue":{"const":9007199254740993}},"$defs":{"title":{"type":"string","minLength":1}}}}`
	const invalid = `{"payload":{"schema":"board/bug-report@1","issue":9007199254740993}}`
	const valid = `{"payload":{"schema":"board/bug-report@1","title":"Login fails","issue":9007199254740993}}`
	f.call(t, "POST", "demo/schemas", poster, "", registration, 403, nil)
	f.call(t, "GET", "demo/schemas", poster, "", "", 403, nil)
	f.call(t, "POST", "demo/entries", poster, "bug", valid, 400, nil)
	for _, definition := range []string{`{"type":42}`, `{"$ref":"file:///unavailable.json"}`, `{"$ref":"https://example.invalid/schema"}`} {
		f.call(t, "POST", "demo/schemas", manager, "", `{"id":"board/bug-report@1","definition":`+definition+`}`, 400, nil)
	}
	f.call(t, "POST", "demo/schemas", manager, "", registration, 201, nil)
	f.call(t, "POST", "demo/schemas", manager, "", strings.Replace(registration, `"title"`, `"body"`, 1), 409, nil)
	f.call(t, "POST", "demo/schemas", manager, "", strings.Replace(registration, "@1", "@2", 1), 201, nil)
	f.restart(t)
	var listed struct{ Schemas []boardSchema }
	f.call(t, "GET", "demo/schemas", manager, "", "", 200, &listed)
	if len(listed.Schemas) != 2 || listed.Schemas[0].ID != "board/bug-report@1" || listed.Schemas[1].ID != "board/bug-report@2" || !strings.Contains(string(listed.Schemas[0].Definition), "9007199254740993") {
		t.Fatalf("unexpected persisted schemas: %+v", listed)
	}
	f.call(t, "GET", "demo/schemas?cursor=board%2Fbug-report%401", manager, "", "", 200, &listed)
	if len(listed.Schemas) != 1 || listed.Schemas[0].ID != "board/bug-report@2" {
		t.Fatalf("unexpected schemas after cursor: %+v", listed)
	}
	f.call(t, "GET", "other/schemas", other, "", "", 200, &listed)
	if len(listed.Schemas) != 0 {
		t.Fatal("schemas leaked across boards")
	}
	f.call(t, "POST", "other/entries", other, "bug", valid, 400, nil)
	f.call(t, "POST", "demo/entries", poster, "bug", invalid, 400, nil)
	f.call(t, "POST", "demo/entries", poster, "bug", strings.Replace(valid, "9007199254740993", "9007199254740992", 1), 400, nil)
	f.call(t, "POST", "demo/entries", poster, "bug", strings.Replace(valid, "9007199254740993", "1e99999999999999999999", 1), 400, nil)
	const pattern = `{"pattern":{"schema":"board/bug-report@1"}}`
	f.call(t, "POST", "demo/take", poster, "no-invalid-jobs", pattern, 204, nil)
	var posted, taken, replayed observedEntry
	f.call(t, "POST", "demo/entries", poster, "bug", valid, 201, &posted)
	f.call(t, "POST", "demo/take", poster, "take-bug", pattern, 200, &taken)
	f.call(t, "POST", "demo/entries", poster, "bug", valid, 201, &replayed)
	if taken.ID != posted.ID || replayed.ID != posted.ID {
		t.Fatalf("posted %s, took %s, replayed %s", posted.ID, taken.ID, replayed.ID)
	}
	const otherDefinition = `{"id":"board/bug-report@1","definition":{"required":["other"]}}`
	f.call(t, "POST", "other/schemas", other, "", otherDefinition, 201, nil)
	f.call(t, "POST", "other/entries", other, "bug", valid, 400, nil)
	f.call(t, "POST", "other/entries", other, "bug", `{"payload":{"schema":"board/bug-report@1","other":true}}`, 201, nil)
	f.call(t, "POST", "demo/entries", poster, "still-valid", valid, 201, nil)
}
