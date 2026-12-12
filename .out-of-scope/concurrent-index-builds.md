# Concurrent index builds in migrate

`whiteboard migrate` builds indexes with a plain `CREATE INDEX` inside its single migration transaction. It does not use `CREATE INDEX CONCURRENTLY`, so a build blocks writes to that table until it finishes.

## Why this is out of scope

**The documented upgrade already stops writers.** The README tells operators to stop the old writers, run `whiteboard migrate`, then start the updated server. Writes are blocked only for writers that procedure has already stopped.

**`CONCURRENTLY` doesn't fit the migration model.** `migrate` runs all of `schema.sql` in one transaction, under an advisory lock that keeps two migrations from running at once:

```go
// operator.go
return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
    tx.Exec(ctx, "SELECT pg_advisory_xact_lock(782620435, 1)")
    tx.Exec(ctx, schemaSQL+workflowSQL)
    return migrateUnicode(ctx, tx)
})
```

PostgreSQL refuses to run `CREATE INDEX CONCURRENTLY` inside a transaction. Supporting it would need a second migration phase outside the lock. That phase would also have to detect and drop the `INVALID` index a failed concurrent build leaves behind, then retry. That is a lot of machinery for a step operators run with writers stopped anyway.

**The builds are short.** Partial indexes such as `entries_match` (`WHERE live`) index only live entries. On 1 million entries with 100k live, `entries_match` built in about 0.6 s on a laptop.

Revisit this if the project ever supports rolling upgrades, where old and new servers keep writing during `migrate`.

## Prior requests

- #52: "Build entries_match without blocking writes on existing installs"
