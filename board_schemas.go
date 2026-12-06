package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"encoding/json/jsontext"
	"errors"
	"net/http"
	"regexp"

	"github.com/jackc/pgx/v5"
)

var boardSchemaID = regexp.MustCompile(`^board/[a-z][a-z0-9-]{0,62}@[1-9][0-9]{0,8}$`)

type boardSchema struct {
	ID         string          `json:"id"`
	Definition json.RawMessage `json:"definition"`
}

const schemaDefinition = "SELECT definition FROM board_schemas WHERE board = $1 AND id = $2"

func (a *api) changeSchemaPolicy(w http.ResponseWriter, r *http.Request, access boardAccess) {
	input, err := decodeRequest[struct {
		Strict *bool `json:"strict"`
	}](w, r)
	if err == nil {
		if input.Strict == nil {
			err = invalidRequest("provide strict as a boolean")
		} else {
			err = a.setSchemaPolicy(r.Context(), access.ID, *input.Strict)
		}
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) setSchemaPolicy(ctx context.Context, board string, strict bool) error {
	const insert = `INSERT INTO board_schema_policies(board, strict) SELECT slug, $2 FROM boards WHERE slug=$1`
	const upsert = ` ON CONFLICT(board) DO UPDATE SET strict=excluded.strict RETURNING board`
	var saved string
	var err error
	if a.local != nil {
		err = a.local.db.QueryRowContext(ctx, insert+upsert, board, strict).Scan(&saved)
	} else {
		// Post and Repost hold FOR SHARE on the board until they commit.
		err = a.db.QueryRow(ctx, insert+" FOR NO KEY UPDATE"+upsert, board, strict).Scan(&saved)
	}
	if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
		return &apiError{404, "not_found", "board not found"}
	}
	return err
}

func validateBoardSchema(record boardSchema) error {
	if !boardSchemaID.MatchString(record.ID) {
		return invalidRequest("schema ID must be a versioned board ID such as board/bug-report@1")
	}
	if len(record.Definition) == 0 || len(record.Definition) > 16<<10 || record.Definition[0] != '{' || !jsontext.Value(record.Definition).IsValid() {
		return invalidRequest("schema definition must be a JSON object of at most 16 KiB with unique keys and valid Unicode strings")
	}
	if _, err := compileEntrySchema(record.Definition); err != nil {
		return invalidRequest("invalid schema definition: " + err.Error())
	}
	return nil
}

func (a *api) registerSchema(w http.ResponseWriter, r *http.Request, access boardAccess) {
	record, err := decodeRequest[boardSchema](w, r)
	if err == nil {
		err = a.insertSchema(r.Context(), access.ID, &access, record)
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, record)
}

// The local operator CLI has direct database access and passes no board token.
func (a *api) insertSchema(ctx context.Context, board string, access *boardAccess, record boardSchema) error {
	if err := validateBoardSchema(record); err != nil {
		return err
	}
	const insert = `INSERT INTO board_schemas (board, id, definition) VALUES ($1, $2, $3)
		ON CONFLICT (board, id) DO NOTHING RETURNING id`
	save := func(row func(string, ...any) pgx.Row, tokenQuery, stateQuery string) error {
		if access != nil {
			var id int64
			if err := row(tokenQuery, board, access.tokenID).Scan(&id); err != nil {
				if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
					return unauthorized
				}
				return err
			}
			if err := access.checkArchive(row(stateQuery, board)); err != nil {
				return err
			}
		} else {
			var archived bool
			var generation int64
			if err := row(stateQuery, board).Scan(&archived, &generation); err != nil {
				if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
					return errors.New("board not found")
				}
				return err
			}
			if archived {
				return boardArchived
			}
		}
		var savedID string
		err := row(insert, board, record.ID, string(record.Definition)).Scan(&savedID)
		if errors.Is(err, pgx.ErrNoRows) || errors.Is(err, sql.ErrNoRows) {
			return &apiError{http.StatusConflict, "schema_exists", "this schema version already exists; register a new version"}
		}
		return err
	}
	if a.local != nil {
		tx, err := a.local.db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer tx.Rollback()
		if err := save(func(query string, args ...any) pgx.Row { return tx.QueryRowContext(ctx, query, args...) },
			`SELECT id FROM tokens WHERE board=$1 AND id=$2 AND NOT revoked`, boardState); err != nil {
			return err
		}
		return tx.Commit()
	}
	tx, err := a.db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := save(func(query string, args ...any) pgx.Row { return tx.QueryRow(ctx, query, args...) },
		`SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE`, boardState+" FOR SHARE"); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

func (a *api) listSchemas(w http.ResponseWriter, r *http.Request, access boardAccess) {
	result, err := a.boardSchemas(r.Context(), access.ID, r.URL.Query().Get("cursor"))
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}

type schemaPage struct {
	Schemas        []boardSchema `json:"schemas"`
	BuiltInSchemas []boardSchema `json:"builtInSchemas,omitempty"`
	NextCursor     string        `json:"nextCursor,omitempty"`
}

func (a *api) boardSchemas(ctx context.Context, board, cursor string) (schemaPage, error) {
	if cursor != "" && !boardSchemaID.MatchString(cursor) {
		return schemaPage{}, invalidRequest("cursor must be a board schema ID")
	}
	result := schemaPage{Schemas: make([]boardSchema, 0)}
	if cursor == "" {
		var err error
		result.BuiltInSchemas, err = builtInSchemaCatalog()
		if err != nil {
			return schemaPage{}, err
		}
	}
	const query = `SELECT id, definition FROM board_schemas WHERE board = $1 AND id > $2 ORDER BY id LIMIT $3`
	var rows tokenNameRows
	if a.local != nil {
		result, err := a.local.db.QueryContext(ctx, query, board, cursor, pageSize+1)
		if err != nil {
			return schemaPage{}, err
		}
		defer result.Close()
		rows = result
	} else {
		result, err := a.db.Query(ctx, query, board, cursor, pageSize+1)
		if err != nil {
			return schemaPage{}, err
		}
		defer result.Close()
		rows = result
	}
	for rows.Next() {
		var id, definition string
		if err := rows.Scan(&id, &definition); err != nil {
			return schemaPage{}, err
		}
		if len(result.Schemas) == pageSize {
			result.NextCursor = result.Schemas[pageSize-1].ID
			break
		}
		result.Schemas = append(result.Schemas, boardSchema{ID: id, Definition: json.RawMessage(definition)})
	}
	return result, rows.Err()
}
