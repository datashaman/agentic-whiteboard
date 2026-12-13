package main

import (
	"path/filepath"
	"testing"
)

func BenchmarkSQLiteMatch(b *testing.B) {
	ctx := b.Context()
	s, err := openLocal(ctx, filepath.Join(b.TempDir(), "board.db"))
	if err != nil {
		b.Fatal(err)
	}
	defer s.db.Close()
	const query = `WITH RECURSIVE candidates(id) AS (
 VALUES(1) UNION ALL SELECT id+1 FROM candidates WHERE id<1000
 ) SELECT count(*) FROM candidates WHERE board_matches('{"kind":"work","task":"task-' || id || '"}',?)`
	for b.Loop() {
		var count int
		if err := s.db.QueryRowContext(ctx, query, `{"kind":"work","task":"task-900"}`).Scan(&count); err != nil || count != 1 {
			b.Fatalf("matches=%d err=%v", count, err)
		}
	}
}
