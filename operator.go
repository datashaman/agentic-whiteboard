package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schemaSQL string

const usage = "usage: whiteboard [--config PATH] serve | migrate | board create SLUG NAME | board archive SLUG | board reopen SLUG | board task-view SLUG off|typed|legacy | access list SLUG | access issue SLUG ACTOR post,read,take,manage | access revoke SLUG ID | schemas list SLUG [CURSOR] | schemas register SLUG FILE | schemas strict SLUG on|off | workflow install SLUG draft-review@1 | subscriptions list SLUG | subscriptions create SLUG URL [PATTERN] | subscriptions delete SLUG ID | subscriptions rotate SLUG ID"

var slugPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

func runOperator(ctx context.Context, db *pgxpool.Pool, output io.Writer, args []string) error {
	return (&api{db: db}).operator(ctx, output, args)
}

func (a *api) operator(ctx context.Context, output io.Writer, args []string) error {
	db := a.db
	accessCommand := len(args) > 0 && (args[0] == "access" || args[0] == "token")
	switch {
	case len(args) == 1 && args[0] == "migrate":
		if a.local != nil {
			return nil
		} // SQLite initializes its schema when opened.
		return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(782620435, 1)"); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, schemaSQL+workflowSQL+subscriptionsSQL); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, "ALTER TABLE outbound_subscriptions ADD COLUMN IF NOT EXISTS pattern_json text"); err != nil {
				return err
			}
			return migrateUnicode(ctx, tx)
		})
	case len(args) == 3 && args[0] == "subscriptions" && args[1] == "list":
		records, err := a.boardSubscriptions(ctx, args[2])
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(records)
	case (len(args) == 4 || len(args) == 5) && args[0] == "subscriptions" && args[1] == "create":
		var pattern json.RawMessage
		if len(args) == 5 {
			pattern = json.RawMessage(strings.TrimSpace(args[4]))
		}
		record, err := a.addSubscription(ctx, args[2], nil, args[3], pattern)
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(record)
	case len(args) == 4 && args[0] == "subscriptions" && args[1] == "delete":
		return a.removeSubscription(ctx, args[2], nil, args[3])
	case len(args) == 4 && args[0] == "subscriptions" && args[1] == "rotate":
		secret, err := a.rotateSubscriptionSecret(ctx, args[2], nil, args[3])
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(map[string]string{"secret": secret})
	case len(args) == 4 && args[0] == "workflow" && args[1] == "install":
		return a.installWorkflow(ctx, args[2], args[3])
	case len(args) == 4 && args[0] == "board" && args[1] == "create":
		if !slugPattern.MatchString(args[2]) || strings.TrimSpace(args[3]) == "" {
			return errors.New("board create requires a URL slug and a nonempty name")
		}
		if a.local != nil {
			_, err := a.local.db.ExecContext(ctx, "INSERT INTO boards(slug,name) VALUES(?,?)", args[2], args[3])
			return err
		}
		_, err := db.Exec(ctx, "INSERT INTO boards (slug, name) VALUES ($1, $2)", args[2], args[3])
		return err
	case len(args) == 4 && args[0] == "board" && args[1] == "task-view":
		return a.setTaskView(ctx, args[2], args[3])
	case len(args) == 3 && args[0] == "board" && (args[1] == "archive" || args[1] == "reopen"):
		archived := args[1] == "archive"
		if a.local != nil {
			return a.local.update(ctx, "UPDATE boards SET archived=?,archive_generation=archive_generation+(? AND NOT archived) WHERE slug=?", archived, archived, args[2])
		}
		tag, err := db.Exec(ctx, `
			UPDATE boards SET archived = $2,
				archive_generation = archive_generation + CASE WHEN $2 AND NOT archived THEN 1 ELSE 0 END
			WHERE slug = $1
		`, args[2], archived)
		if err == nil && tag.RowsAffected() == 0 {
			return errors.New("board not found")
		}
		return err
	case len(args) == 3 && accessCommand && args[1] == "list":
		records, err := a.boardTokens(ctx, args[2], false)
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(records)
	case len(args) == 5 && accessCommand && args[1] == "issue":
		if strings.TrimSpace(args[3]) == "" {
			return errors.New("access issue requires a nonempty actor name")
		}
		permissions, err := parsePermissions(args[4])
		if err != nil {
			return err
		}
		var entropy [32]byte
		if _, err := rand.Read(entropy[:]); err != nil {
			return err
		}
		secret := base64.RawURLEncoding.EncodeToString(entropy[:])
		digest := sha256.Sum256([]byte(secret))
		var id string
		if a.local != nil {
			err = a.local.db.QueryRowContext(ctx, "INSERT INTO tokens(board,actor,digest,permissions) VALUES(?,?,?,?) RETURNING id", args[2], args[3], digest[:], strings.Join(permissions, ",")).Scan(&id)
		} else {
			err = db.QueryRow(ctx, `
			INSERT INTO tokens (board, actor, digest, permissions)
			VALUES ($1, $2, $3, $4) RETURNING id::text
		`, args[2], args[3], digest[:], permissions).Scan(&id)
		}
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(struct {
			ID    string `json:"id"`
			Token string `json:"token"`
		}{ID: id, Token: secret})
	case len(args) == 4 && accessCommand && args[1] == "revoke":
		id, err := strconv.ParseInt(args[3], 10, 64)
		if err != nil || id < 1 {
			return errors.New("access revoke requires a valid token ID")
		}
		if a.local != nil {
			return a.local.update(ctx, "UPDATE tokens SET revoked=1 WHERE board=? AND id=?", args[2], id)
		}
		tag, err := db.Exec(ctx, `
			UPDATE tokens SET revoked_at = COALESCE(revoked_at, clock_timestamp())
			WHERE board = $1 AND id = $2
		`, args[2], id)
		if err == nil && tag.RowsAffected() == 0 {
			return errors.New("token not found on this board")
		}
		return err
	case (len(args) == 3 || len(args) == 4) && args[0] == "schemas" && args[1] == "list":
		var cursor string
		if len(args) == 4 {
			cursor = args[3]
		}
		page, err := a.boardSchemas(ctx, args[2], cursor)
		if err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(page)
	case len(args) == 4 && args[0] == "schemas" && args[1] == "register":
		file, err := os.Open(args[3])
		if err != nil {
			return err
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, maxRequestBytes+1))
		if err != nil {
			return err
		}
		if len(data) > maxRequestBytes {
			return errors.New("schema registration file exceeds 4 MiB")
		}
		record, err := decodeJSONObject[boardSchema](data)
		if err != nil {
			return err
		}
		if err := a.insertSchema(ctx, args[2], nil, record); err != nil {
			return err
		}
		return json.NewEncoder(output).Encode(record)
	case len(args) == 4 && args[0] == "schemas" && args[1] == "strict":
		if args[3] != "on" && args[3] != "off" {
			return errors.New("use schemas strict SLUG on|off")
		}
		return a.setSchemaPolicy(ctx, args[2], args[3] == "on")
	default:
		return errors.New(usage)
	}
}

func parsePermissions(input string) ([]string, error) {
	permissions := []string{}
	for _, part := range strings.Split(input, ",") {
		permission := strings.TrimSpace(part)
		switch permission {
		case "post", "read", "take", "manage":
			if !slices.Contains(permissions, permission) {
				permissions = append(permissions, permission)
			}
		default:
			return nil, errors.New("permissions must be a comma-separated list of post, read, take, manage")
		}
	}
	return permissions, nil
}
