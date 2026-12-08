package main

import (
	"strings"
	"testing"
)

func TestEntryFilterClauses(t *testing.T) {
	f := newAPIFixture(t)
	_, token := f.token(t, "demo", "Reviewer", "post,read,take")
	exhausted := f.post(t, token, "exhausted", `{"kind":"review","outcome":"changes-requested: style","round":3}`)
	other := f.post(t, token, "other", `{"kind":"note","outcome":"changes-requested: style","round":1}`)
	ready := f.post(t, token, "ready", `{"kind":"review","outcome":"changes-requested: café","round":2,"details":{"note":"needs \\fix\n\u0000","result":null},"steps":[{"note":"nested"}],"exact":9007199254740993}`)
	next := f.post(t, token, "next", `{"kind":"review","outcome":"changes-requested: \ud800café","round":2.9,"details":false,"exact":9007199254740992}`)
	malformed := f.post(t, token, "malformed", `{"kind":"review","outcome":"changes-requested: café","round":"2"}`)
	huge := f.post(t, token, "huge", `{"kind":"review","outcome":"changes-requested: café","round":1e1000000}`)
	eligible := `{"pattern":{"kind":"review"},"where":{"all":[{"path":["outcome"],"op":"startsWith","value":"changes-requested:"},{"path":["round"],"op":"lt","value":3}]}}`

	browse := func(path, body string, ids ...string) {
		t.Helper()
		var result struct{ Entries []observedEntry }
		f.call(t, "POST", path, token, "", body, 200, &result)
		assertEntries(t, result.Entries, ids...)
	}
	browse("demo/browse", eligible, ready.ID, next.ID)
	browse("demo/browse?cursor="+ready.ID, eligible, next.ID)
	browse("demo/browse", `{"where":{"all":[{"path":["outcome"],"op":"endsWith","value":"café"},{"path":["round"],"op":"lte","value":3}]}}`, ready.ID, next.ID)
	browse("demo/browse", `{"where":{"any":[{"path":["round"],"op":"gte","value":3},{"path":["details","result"],"op":"eq","value":null}]}}`, exhausted.ID, ready.ID)
	browse("demo/browse", `{"where":{"path":["exact"],"op":"gt","value":9007199254740992}}`, ready.ID)
	browse("demo/browse", `{"where":{"path":["details","note"],"op":"contains","value":"\\fix\n\u0000"}}`, ready.ID)
	browse("demo/browse", `{"where":{"path":["details","note"],"op":"contains","value":"x00"}}`)
	browse("demo/browse", `{"where":{"path":["outcome"],"op":"contains","value":"café"}}`, ready.ID, next.ID, malformed.ID, huge.ID)
	browse("demo/browse", `{"where":{"path":["steps","0","note"],"op":"exists"}}`)
	browse("demo/browse", `{"pattern":{"kind":"note"},"where":{"not":{"path":["details","result"],"op":"exists"}}}`, other.ID)
	browse("demo/browse", `{"where":{"path":["details"],"op":"eq","value":{"result":null,"note":"needs \\fix\n\u0000"}}}`, ready.ID)
	browse("demo/browse", `{"where":{"path":["outcome"],"op":"contains","value":"café.*"}}`)
	browse("demo/browse", `{"where":{"path":["outcome"],"op":"contains","value":"Café"}}`)
	browse("demo/browse", `{"where":{"path":["outcome"],"op":"contains","value":"`+strings.Repeat("a", 1024)+`"}}`)
	var found observedEntry
	f.call(t, "POST", "demo/read", token, "", eligible, 200, &found)
	assertEntries(t, []observedEntry{found}, ready.ID)
	f.call(t, "POST", "demo/take", token, "claim", eligible, 200, &found)
	assertEntries(t, []observedEntry{found}, ready.ID)
	f.call(t, "POST", "demo/take", token, "claim", strings.Replace(eligible, `"value":3`, `"value":3.0`, 1), 200, &found)
	assertEntries(t, []observedEntry{found}, ready.ID)
	f.call(t, "POST", "demo/take", token, "claim", strings.Replace(eligible, `"value":3`, `"value":4`, 1), 409, nil)
	f.call(t, "POST", "demo/take", token, "where-only", `{"where":{"path":["round"],"op":"lt","value":3}}`, 200, &found)
	assertEntries(t, []observedEntry{found}, other.ID)
	browse("demo/browse", eligible, next.ID)

	for _, where := range []string{
		`null`, `{}`, `{"any":[]}`, `{"not":null}`, `{"path":[null],"op":"exists"}`,
		`{"path":["round"],"op":"lt","value":"3"}`, `{"path":["round"],"op":"lt","value":1e10000}`,
		`{"path":["outcome"],"op":"startsWith","value":"` + strings.Repeat("a", 1025) + `"}`,
		`{"path":["outcome"],"op":"startsWith","value":2}`, `{"path":["round"],"op":"exists","value":null}`,
		`{"path":["round"],"op":"exists","op":"exists"}`, `{"path":["round"],"op":"unknown","value":3}`,
		strings.Repeat(`{"not":`, 8) + `{"path":["round"],"op":"exists"}` + strings.Repeat("}", 8),
	} {
		f.call(t, "POST", "demo/read", token, "", `{"where":`+where+`}`, 400, nil)
	}
	f.call(t, "POST", "demo/take", token, "conflicting-target", `{"entryId":"`+next.ID+`","where":{"path":["round"],"op":"exists"}}`, 400, nil)
}
