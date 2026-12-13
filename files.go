package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

func (a *api) fileHandler(root *os.Root) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		board, name := r.PathValue("slug"), r.PathValue("name")
		listing := name == "" && r.Method != http.MethodPut
		if !listing && !validFileName(name) {
			http.NotFound(w, r)
			return
		}
		auth := r.Header.Get("Authorization")
		if _, password, ok := r.BasicAuth(); ok {
			auth = "Bearer " + password
		}
		access, err := a.authenticate(r.Context(), board, auth)
		if err != nil {
			if errors.Is(err, unauthorized) {
				w.Header().Set("WWW-Authenticate", `Basic realm="Whiteboard files", charset="UTF-8"`)
				writeJSON(w, 401, unauthorized)
			} else {
				writeFailure(w, r, err)
			}
			return
		}
		permission := "read"
		if r.Method == "PUT" {
			permission = "post"
		}
		if !slices.Contains(access.Permissions, permission) {
			writeError(w, 403, "forbidden", permission+" permission is required")
			return
		}
		// Board slugs are case-sensitive, even when the filesystem is not.
		digest := sha256.Sum256([]byte(board))
		dir := hex.EncodeToString(digest[:])
		if r.Method == "PUT" {
			if access.Archived {
				writeFailure(w, r, boardArchived)
				return
			}
			if err = root.Mkdir(dir, 0700); err != nil && !errors.Is(err, os.ErrExist) {
				writeFailure(w, r, err)
				return
			}
		}
		info, err := root.Lstat(dir)
		if listing && errors.Is(err, os.ErrNotExist) {
			writeJSON(w, http.StatusOK, []string{})
			return
		}
		if err != nil || !info.IsDir() {
			http.NotFound(w, r)
			return
		}
		files, err := root.OpenRoot(dir)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		defer files.Close()
		if listing {
			entries, err := fs.ReadDir(files.FS(), ".")
			if err != nil {
				writeFailure(w, r, err)
				return
			}
			names := []string{}
			for _, item := range entries {
				if item.Type().IsRegular() && validFileName(item.Name()) {
					names = append(names, item.Name())
				}
			}
			writeJSON(w, http.StatusOK, names)
			return
		}
		if r.Method != "PUT" {
			f, err := files.Open(name)
			if err != nil {
				http.NotFound(w, r)
				return
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil || !info.Mode().IsRegular() {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Disposition", "attachment")
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Cache-Control", "private, no-store")
			http.ServeContent(w, r, name, info.ModTime(), f)
			return
		}
		tmp := ".upload-" + rand.Text()
		f, err := files.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		defer files.Remove(tmp)
		_, err = io.Copy(f, http.MaxBytesReader(w, r.Body, 64<<20))
		if err == nil {
			err = f.Sync()
		}
		closeErr := f.Close()
		if err == nil {
			err = closeErr
		}
		if err == nil {
			err = a.publishUpload(r.Context(), access, func() error { return publishFile(root, files, tmp, name) })
		}
		if errors.Is(err, os.ErrExist) {
			writeError(w, 409, "file_exists", "file already exists")
			return
		}
		var tooBig *http.MaxBytesError
		if errors.As(err, &tooBig) {
			writeError(w, 413, "file_too_large", "upload exceeds 64 MiB")
			return
		}
		if err != nil {
			writeFailure(w, r, err)
			return
		}
		w.WriteHeader(201)
	}
}

func publishFile(root, files *os.Root, tmp, name string) error {
	// Sync the parent even if another upload won the race to create the board directory.
	if err := syncDirectory(root); err != nil {
		return err
	}
	linkErr := files.Link(tmp, name)
	if linkErr != nil && !errors.Is(linkErr, os.ErrExist) {
		return linkErr
	}
	// A retry can find a link whose first publication failed to sync.
	if err := syncDirectory(files); err != nil {
		return err
	}
	return linkErr
}

func syncDirectory(root *os.Root) error {
	// Windows does not support flushing directory handles with os.File.Sync.
	if runtime.GOOS == "windows" {
		return nil
	}
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

func (a *api) publishUpload(ctx context.Context, access boardAccess, publish func() error) error {
	var state pgx.Row
	var id int64
	var err error
	if a.local != nil {
		// Keep the write lock until the filesystem operation returns, even if the client disconnects.
		tx, beginErr := a.local.db.BeginTx(context.WithoutCancel(ctx), nil)
		if beginErr != nil {
			return beginErr
		}
		defer tx.Rollback()
		err = tx.QueryRowContext(ctx, "SELECT id FROM tokens WHERE board=$1 AND id=$2 AND NOT revoked", access.ID, access.tokenID).Scan(&id)
		if err == nil {
			state = tx.QueryRowContext(ctx, boardState, access.ID)
		}
	} else {
		tx, beginErr := a.db.Begin(ctx)
		if beginErr != nil {
			return beginErr
		}
		defer func() {
			cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancel()
			_ = tx.Rollback(cleanup)
		}()
		err = tx.QueryRow(ctx, "SELECT id FROM tokens WHERE board=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE", access.ID, access.tokenID).Scan(&id)
		if err == nil {
			state = tx.QueryRow(ctx, boardState+" FOR SHARE", access.ID)
		}
	}
	if errors.Is(err, sql.ErrNoRows) || errors.Is(err, pgx.ErrNoRows) {
		return unauthorized
	}
	if err != nil {
		return err
	}
	if err := access.checkArchive(state); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return publish()
}

func validFileName(name string) bool {
	return utf8.ValidString(name) && filepath.IsLocal(name) && filepath.Base(name) == name &&
		!strings.ContainsAny(name, "/\\:") && !strings.HasPrefix(name, ".")
}
