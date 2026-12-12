package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"net/http"
	"os"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type boardAccess struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	Actor             string   `json:"actor"`
	Permissions       []string `json:"permissions"`
	Archived          bool     `json:"archived"`
	LocalFiles        bool     `json:"localFiles,omitempty"`
	TaskView          string   `json:"taskView,omitempty"`
	Strict            bool     `json:"strict"`
	Workflow          string   `json:"workflow,omitempty"`
	tokenID           int64
	archiveGeneration int64
}

type api struct {
	wakeups    boardWakeups
	store      entryStore
	localFiles bool
	db         *pgxpool.Pool
	local      *localStore
}

func newHandler(db *pgxpool.Pool, webDir string, creation *boardCreation) http.Handler {
	return (&api{db: db}).handler(webDir, creation)
}

func (a *api) handler(webDir string, creation *boardCreation) http.Handler {
	if a.local != nil {
		a.store = a.local
	} else {
		a.store = postgresEntries{a.db}
	}
	mux := http.NewServeMux()
	if creation != nil {
		create := creation.handler(a)
		mux.HandleFunc("POST /api/boards", create)
		mux.HandleFunc("OPTIONS /api/boards", create)
	}
	mux.HandleFunc("GET /api/boards/{slug}", a.board)
	mux.HandleFunc("GET /api/boards/{slug}/{$}", a.board)
	mux.HandleFunc("POST /api/boards/{slug}/entries", a.withPermission("post", a.post))
	mux.HandleFunc("GET /api/boards/{slug}/entries/{id}", a.withPermission("read", a.entryDetails))
	mux.HandleFunc("POST /api/boards/{slug}/entries/{id}/repost", a.withPermission("read", a.repost))
	mux.HandleFunc("POST /api/boards/{slug}/browse", a.withPermission("read", a.browse))
	mux.HandleFunc("POST /api/boards/{slug}/read", a.withPermission("read", a.read))
	mux.HandleFunc("POST /api/boards/{slug}/take", a.withPermission("take", a.take))
	mux.HandleFunc("GET /api/boards/{slug}/history", a.withPermission("read", a.history))
	mux.HandleFunc("GET /api/boards/{slug}/agents", a.withPermission("manage", a.listAgents))
	mux.HandleFunc("POST /api/boards/{slug}/agents", a.withPermission("manage", a.addAgent))
	mux.HandleFunc("DELETE /api/boards/{slug}/agents/{id}", a.withPermission("manage", a.revokeAgent))
	mux.HandleFunc("GET /api/boards/{slug}/tokens", a.withPermission("manage", a.listBoardTokens))
	mux.HandleFunc("POST /api/boards/{slug}/tokens", a.withPermission("manage", a.addBoardToken))
	mux.HandleFunc("DELETE /api/boards/{slug}/tokens/{id}", a.withPermission("manage", a.revokeBoardToken))
	mux.HandleFunc("GET /api/boards/{slug}/schemas", a.withPermission("manage", a.listSchemas, "post"))
	mux.HandleFunc("POST /api/boards/{slug}/schemas", a.withPermission("manage", a.registerSchema))
	mux.HandleFunc("POST /api/boards/{slug}/schema-policy", a.withPermission("manage", a.changeSchemaPolicy))
	mux.HandleFunc("GET /api/boards/{slug}/entry-view", a.withPermission("read", a.getEntryView, "manage"))
	mux.HandleFunc("POST /api/boards/{slug}/entry-view", a.withPermission("manage", a.setEntryView))
	if applicationPresets {
		mux.HandleFunc("GET /api/boards/{slug}/tasks", a.withPermission("read", a.tasks))
		mux.HandleFunc("POST /api/boards/{slug}/task-view", a.withPermission("manage", a.changeTaskView))
	}
	mux.HandleFunc("GET /api/boards/{slug}/overview", a.withPermission("read", a.overview))
	a.workflowRoutes(mux)
	a.subscriptionRoutes(mux)
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		writeError(w, http.StatusNotFound, "not_found", "API route not found")
	})
	var assets fs.FS = bundledUI
	if webDir != "" {
		assets = os.DirFS(webDir)
	}
	if assets != nil {
		serveFile := func(name string) http.HandlerFunc {

			return func(w http.ResponseWriter, r *http.Request) { http.ServeFileFS(w, r, assets, name) }
		}
		index := serveFile("index.html")
		mux.HandleFunc("GET /{$}", index)
		mux.HandleFunc("GET /boards/{slug}", index)
		mux.HandleFunc("GET /boards/{slug}/{$}", index)
		mux.HandleFunc("GET /boards/{slug}/runs/{run}", index)
		for _, view := range []string{"tasks", "entries", "activity", "files", "agents", "access", "schemas", "runs"} {
			mux.HandleFunc("GET /boards/{slug}/"+view, index)
			mux.HandleFunc("GET /boards/{slug}/"+view+"/{$}", index)
		}
		mux.HandleFunc("GET /assets/app.js", serveFile("assets/app.js"))
		mux.HandleFunc("GET /assets/styles.css", serveFile("assets/styles.css"))
	}
	return mux
}

func (a *api) withPermission(permission string, handle func(http.ResponseWriter, *http.Request, boardAccess), alternatives ...string) http.HandlerFunc {
	allowed := append([]string{permission}, alternatives...)
	return func(w http.ResponseWriter, r *http.Request) {
		access, err := a.authenticate(r.Context(), r.PathValue("slug"), r.Header.Get("Authorization"))
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		if !slices.ContainsFunc(allowed, func(permission string) bool { return slices.Contains(access.Permissions, permission) }) {
			writeError(w, http.StatusForbidden, "forbidden", strings.Join(allowed, " or ")+" permission is required")
			return
		}
		handle(w, r, access)
	}
}

func (a *api) board(w http.ResponseWriter, r *http.Request) {
	access, err := a.authenticate(r.Context(), r.PathValue("slug"), r.Header.Get("Authorization"))
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	access.LocalFiles = a.localFiles
	if a.local != nil {
		err = a.local.db.QueryRowContext(r.Context(), boardSchemaPolicy, access.ID).Scan(&access.Strict)
	} else {
		err = a.db.QueryRow(r.Context(), boardSchemaPolicy, access.ID).Scan(&access.Strict)
	}
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	if !applicationPresets {
		access.TaskView = ""
	}
	access.Workflow, err = a.workflowDefinitionID(r.Context(), access.ID)
	if err != nil {
		writeFailure(w, r, err)
		return
	}
	writeJSON(w, http.StatusOK, access)
}

type apiError struct {
	status  int
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *apiError) Error() string { return e.Message }

var unauthorized = &apiError{http.StatusUnauthorized, "unauthorized", "a valid bearer token for this board is required"}

var boardArchived = &apiError{http.StatusConflict, "board_archived", "Board archived. Check its status before retrying."}

const boardState = "SELECT archived, archive_generation FROM boards WHERE slug = $1"

func (access boardAccess) checkArchive(row pgx.Row) error {
	var archived bool
	var generation int64
	if err := row.Scan(&archived, &generation); err != nil {
		return err
	}
	// A waiting Take must observe even an archive followed by a quick reopen.
	if access.Archived || archived || generation != access.archiveGeneration {
		return boardArchived
	}
	return nil
}

func bearerDigest(authorization string) ([32]byte, bool) {
	header := strings.Fields(authorization)
	if len(header) != 2 || !strings.EqualFold(header[0], "Bearer") {
		return [32]byte{}, false
	}
	return sha256.Sum256([]byte(header[1])), true
}

func (a *api) authenticate(ctx context.Context, slug, authorization string) (boardAccess, error) {
	var access boardAccess
	digest, ok := bearerDigest(authorization)
	if !ok {
		return access, unauthorized
	}
	if a.local != nil {
		return a.local.authenticate(ctx, slug, digest[:])
	}
	err := a.db.QueryRow(ctx, `
		SELECT b.slug, b.name, t.actor, t.permissions, b.archived, t.id, b.archive_generation, coalesce(v.mode, 'off')
		FROM tokens t JOIN boards b ON b.slug = t.board
		LEFT JOIN board_task_views v ON v.board = b.slug
		WHERE t.board = $1 AND t.digest = $2 AND t.revoked_at IS NULL
	`, slug, digest[:]).Scan(&access.ID, &access.Name, &access.Actor, &access.Permissions, &access.Archived,
		&access.tokenID, &access.archiveGeneration, &access.TaskView)
	if errors.Is(err, pgx.ErrNoRows) {
		err = unauthorized
	}
	return access, err
}

func writeFailure(w http.ResponseWriter, r *http.Request, err error) {
	if r.Context().Err() != nil {
		writeError(w, http.StatusServiceUnavailable, "request_interrupted", "request interrupted; retry the request")
		return
	}
	var failure *apiError
	if errors.As(err, &failure) {
		writeError(w, failure.status, failure.Code, failure.Message)
		return
	}
	log.Printf("%s %s: %v", r.Method, r.URL.Path, err)
	writeError(w, http.StatusInternalServerError, "internal_error", "internal server error")
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", "Bearer")
	}
	writeJSON(w, status, &apiError{status, code, message})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
