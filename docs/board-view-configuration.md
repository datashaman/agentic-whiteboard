# Configure an Entries view

Open **Schemas → Configure Entries view** with a Manage token. Paste one JSON view for the board and save it. Readers see the view in **Entries**. Open a row to see the full entry and its Activity links. To restore the default list, save `null` in the editor.

A view gives entries from different schema versions a common title, group, and set of columns. JSON Schema defines what can be posted. The Entries view defines how to present it. The separate **Tasks** preset retains its own grouping and lifecycle.

## Example

An intake board groups reports and replies by their shared task. A report uses its title, and a reply shows its outcome. First register the [bug report](../examples/schemas/bug-report.json) and [bug triage result](../examples/schemas/bug-triage-result.json) schemas on the board.

```json
{
  "name": "Bug intake",
  "columns": ["Stage", "Outcome"],
  "rules": {
    "board/bug-report@1": {
      "title": "/title",
      "groupBy": ["/task"],
      "cells": {"Stage": {"text": "Reported"}}
    },
    "board/bug-triage-result@1": {
      "title": "/outcome",
      "groupBy": ["/task"],
      "cells": {"Stage": {"text": "Triaged"}, "Outcome": {"path": "/outcome"}}
    }
  }
}
```

Rules use exact schema IDs, including the version. Use JSON Pointers to select fields such as `/report/uri` or `/files/0/name`. A cell can render a string, number, or boolean from `path`, or show constant `text`. Missing fields leave cells blank. Titles fall back to the entry's `title` and then its ID. Unmapped entries stay visible. Open any row to follow its `sourceEntryId` even when the source is in another group.

Groups cover the current Browse page. Grouping uses the ordered list of field values and exact equality. A board that reuses task IDs across issues can group by `["/issue", "/task"]`. Large numeric IDs remain distinct, and a number and a string with the same digits form different groups. Entries with missing, null, or non-scalar group fields stay ungrouped.

## API and SDK

Use `GET /entry-view` with Read or Manage to fetch the configuration. Use `POST /entry-view` with Manage and a `view` property to save a replacement or clear the view with `{"view":null}`. In JavaScript, use `board.entryView()` and `board.setEntryView(view)`.

Request `POST /browse?view=1` with Read, or call `board.browse(pattern, { view: true })`, to get the configured name, columns, and per-entry display values alongside the entry summaries. Use the normal entry endpoint to get the complete payload. The configuration can contain up to 32 rules, 8 columns, and 4 group fields per rule in a document of up to 16 KiB.

Run `whiteboard migrate` before starting an upgraded PostgreSQL deployment. SQLite creates the settings table on open.
