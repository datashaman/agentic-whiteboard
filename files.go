package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

func (a *api) fileHandler(root *os.Root) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		board, name := r.PathValue("slug"), r.PathValue("name")
		if !filepath.IsLocal(name) || filepath.Base(name) != name || strings.ContainsAny(name, "/\\:") || strings.HasPrefix(name, ".") {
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
			err = files.Link(tmp, name)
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
