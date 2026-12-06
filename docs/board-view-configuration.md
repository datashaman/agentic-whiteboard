# Proposal for a configurable board view

Whiteboard already has an opt-in **Tasks** preset. Managers can enable it under **Schemas → Tasks view**. The typed preset shows built-in work and result schemas. Legacy mode also recognizes entries that follow the original task conventions. The configurable view below would let managers define their own presentation rules.

An admin with Manage access could configure one shared view per board. A view gives entries from different schema versions a common title, group, and set of columns. JSON Schema continues to define what can be posted. The view describes how to read it on the board.

## Example

An intake board groups reports and replies by their shared task. A report uses its title, and a reply shows its outcome. Both retain links to the underlying entries and Activity.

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

Rules use exact schema IDs, including their version. Field paths are JSON Pointers into the payload. Scalar values render as text and missing fields leave empty cells. The title falls back to the entry's `title`, then its ID. Unmapped entries, including older schema versions and untyped entries, remain visible with the same fallback. Keep links to `sourceEntryId` visible even when a linked entry belongs to a different group.

Group by an ordered list of scalar fields and keep incomplete keys ungrouped. A board that reuses task IDs across issues can group by `["/issue", "/task"]`. Use exact scalar equality so large numeric IDs stay distinct and a number remains distinct from a string.

## First slice

Store a single view document alongside the board's other configuration. Use Manage access to replace it and Read access to retrieve and render it. Validate rule IDs against built-in and board-registered schemas, reject malformed pointers and unknown column names, and save the document atomically. Set the initial limits on rule and column counts alongside the config validator.

Use the existing paginated Entries surface for the first version, with grouping explicitly scoped to the loaded page. Start by projecting the entries the reader already has access to. A view rule does not grant access to any entry or file. Keep Tasks and Activity as they are. Tasks derives state from Post and Take events across pages, so a later board-wide view would need a bounded server projection if grouping across pages becomes important.

The first acceptance check should show a typed bug report plus its typed reply in one group, a nested file field in a column, and an older entry using the fallback. It should also cover a missing field, rejection of invalid configuration, and access checks for separate Manage and Read tokens. Compare the result with the existing [task grouping](../web/src/tasks.ts) and [board-scoped schema registration](../board_schemas.go).
