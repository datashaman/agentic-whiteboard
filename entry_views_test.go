package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEntryViewConfigurationAndProjection(t *testing.T) {
	f := newAPIFixture(t)
	_, manager := f.token(t, "demo", "Manager", "manage")
	_, reader := f.token(t, "demo", "Reader", "read")
	_, writer := f.token(t, "demo", "Writer", "post")
	f.call(t, "GET", "demo/entry-view", reader, "", "", 200, nil)
	f.call(t, "GET", "demo/entry-view", writer, "", "", 403, nil)
	for _, id := range []string{"board/report@1", "board/reply@1"} {
		f.call(t, "POST", "demo/schemas", manager, "", `{"id":"`+id+`","definition":{"type":"object"}}`, 201, nil)
	}
	const config = `{"view":{"name":"Intake","columns":["Stage","File"],"rules":{
		"board/report@1":{"title":"/name","groupBy":["/task"],"cells":{"Stage":{"text":"Reported"},"File":{"path":"/files/0/download~1url"}}},
		"board/reply@1":{"title":"/outcome","groupBy":["/task"],"cells":{"Stage":{"text":"Triaged"}}}
	}}}`
	f.call(t, "POST", "demo/entry-view", reader, "", config, 403, nil)
	f.call(t, "POST", "demo/entry-view", manager, "", config, 204, nil)
	for _, bad := range []string{
		strings.Replace(config, "report@1", "report@2", 1),
		strings.Replace(config, "download~1url", "download~2url", 1),
		strings.Replace(config, `"File":{"path"`, `"Unknown":{"path"`, 1),
		`{"view":{"name":"a","name":"b","rules":{"board/report@1":{}}}}`,
	} {
		f.call(t, "POST", "demo/entry-view", manager, "", bad, 400, nil)
	}
	f.post(t, writer, "report", `{"schema":"board/report@1","name":"Login fails","task":9007199254740993,"files":[{"download/url":"https://files.example.test/screen.png"}],"extra":"full payload"}`)
	f.post(t, writer, "reply", `{"schema":"board/reply@1","outcome":"Reproduced","task":9007199254740993.0}`)
	f.post(t, writer, "string", `{"schema":"board/reply@1","outcome":"Different group","task":"9007199254740993"}`)
	f.post(t, writer, "other-number", `{"schema":"board/reply@1","outcome":"Adjacent number","task":9007199254740992}`)
	f.post(t, writer, "missing", `{"schema":"board/reply@1","outcome":"No task"}`)
	f.post(t, writer, "legacy", `{"title":"Older entry"}`)
	f.restart(t)
	var saved entryViewConfig
	f.call(t, "GET", "demo/entry-view", reader, "", "", 200, &saved)
	if saved.Name != "Intake" || len(saved.Rules) != 2 {
		t.Fatal(saved)
	}
	var page struct {
		Entries []entry               `json:"entries"`
		View    struct{ Name string } `json:"view"`
	}
	f.call(t, "POST", "demo/browse?view=1", reader, "", `{"pattern":{}}`, 200, &page)
	if page.View.Name != "Intake" || len(page.Entries) != 6 {
		t.Fatalf("unexpected projected page: %+v", page)
	}
	a, b, c, d, missing := page.Entries[0].Presentation, page.Entries[1].Presentation, page.Entries[2].Presentation, page.Entries[3].Presentation, page.Entries[4].Presentation
	if a == nil || b == nil || c == nil || d == nil || missing == nil || page.Entries[5].Presentation != nil {
		t.Fatal("entries did not use the expected view rules")
	}
	if a.Title != "Login fails" || a.Cells[1] != "https://files.example.test/screen.png" || b.Cells[1] != "" {
		t.Fatalf("unexpected projection: %+v, %+v", a, b)
	}
	if a.GroupKey == "" || a.GroupKey != b.GroupKey || a.GroupKey == c.GroupKey || a.GroupKey == d.GroupKey || missing.GroupKey != "" {
		t.Fatalf("unexpected exact groups: %+v, %+v, %+v, %+v, %+v", a, b, c, d, missing)
	}
	if strings.Contains(string(page.Entries[0].Payload), "full payload") {
		t.Fatal("projected page sent the full payload")
	}
	var full entry
	f.call(t, "GET", "demo/entries/"+page.Entries[0].ID, reader, "", "", 200, &full)
	if !strings.Contains(string(full.Payload), "full payload") {
		t.Fatal("full entry was changed")
	}
	f.call(t, "POST", "demo/entry-view", manager, "", `{"view":null}`, 204, nil)
	var disabled json.RawMessage
	f.call(t, "GET", "demo/entry-view", reader, "", "", 200, &disabled)
	if string(disabled) != "null" {
		t.Fatal(string(disabled))
	}
}
