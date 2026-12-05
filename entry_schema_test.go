package main

import (
	"strings"
	"testing"
)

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
