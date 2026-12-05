package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml/v2"
)

type settings struct {
	data, files string
	configured  bool
}

func loadSettings(args []string) (settings, []string, error) {
	name := "whiteboard.toml"
	explicit := false
	rest := []string{}
	for i := 0; i < len(args); i++ {
		if args[i] != "--config" {
			rest = append(rest, args[i])
			continue
		}
		if explicit || i+1 >= len(args) {
			return settings{}, nil, errors.New("provide one --config PATH")
		}
		i++
		name = args[i]
		explicit = true
	}
	path, err := filepath.Abs(name)
	if err != nil {
		return settings{}, nil, err
	}
	var cfg struct {
		Files struct {
			Directory string `toml:"directory"`
		} `toml:"files"`
	}
	cfg.Files.Directory = "files"
	f, err := os.Open(path)
	found := err == nil
	if found {
		defer f.Close()
		err = toml.NewDecoder(f).DisallowUnknownFields().Decode(&cfg)
	} else if !explicit && errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if err != nil {
		return settings{}, nil, fmt.Errorf("read config %s: %w", path, err)
	}
	files := cfg.Files.Directory
	if strings.TrimSpace(files) == "" {
		return settings{}, nil, errors.New("files.directory must be nonempty")
	}
	base := filepath.Dir(path)
	if !filepath.IsAbs(files) {
		files = filepath.Join(base, files)
	}
	return settings{filepath.Join(base, ".whiteboard"), filepath.Clean(files), found}, rest, nil
}

// Resolve existing ancestors too, so a new directory below a symlink is checked before creation.
func resolved(path string) (string, error) {
	p, err := filepath.EvalSymlinks(path)
	if !errors.Is(err, os.ErrNotExist) {
		return p, err
	}
	if _, e := os.Lstat(path); e == nil {
		return "", err
	}
	base := filepath.Dir(path)
	if base == path {
		return "", err
	}
	base, err = resolved(base)
	return filepath.Join(base, filepath.Base(path)), err
}

func overlap(a, b string) bool {
	rel, err := filepath.Rel(a, b)
	if err == nil && (rel == "." || filepath.IsLocal(rel)) {
		return true
	}
	// Case-insensitive filesystems can alias two different path spellings.
	info, err := os.Stat(a)
	if err != nil {
		return false
	}
	for {
		if other, e := os.Stat(b); e == nil && os.SameFile(info, other) {
			return true
		}
		parent := filepath.Dir(b)
		if parent == b {
			return false
		}
		b = parent
	}
}

func (c *settings) checkRoots() error {
	a, err := resolved(c.data)
	if err != nil {
		return err
	}
	b, err := resolved(c.files)
	if err != nil {
		return err
	}
	if overlap(a, b) || overlap(b, a) {
		return errors.New("files.directory and the database directory must be separate, non-overlapping directories")
	}
	c.data = a
	c.files = b
	return nil
}
