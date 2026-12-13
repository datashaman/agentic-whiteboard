package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	cfg, args, err := loadSettings(args)
	if err != nil {
		return err
	}
	if len(args) == 0 {
		return errors.New(usage)
	}
	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" {
		if err = cfg.checkRoots(); err != nil {
			return err
		}
		if err = os.MkdirAll(cfg.data, 0700); err != nil {
			return err
		}
		if err = cfg.checkRoots(); err != nil {
			return err
		}
		dbPath := filepath.Join(cfg.data, "whiteboard.db")
		if stat, e := os.Lstat(dbPath); e == nil && !stat.Mode().IsRegular() {
			return errors.New("database must be a regular file")
		}
		local, err := openLocal(ctx, dbPath)
		if err != nil {
			return err
		}
		defer local.db.Close()
		if len(args) == 1 && args[0] == "serve" {
			return serve(ctx, &api{local: local}, cfg.files)
		}
		return (&api{local: local}).operator(ctx, os.Stdout, args)
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return err
	}
	// Generic plans can't see how selective a pattern is, so they skip entries_match.
	config.ConnConfig.RuntimeParams["plan_cache_mode"] = "force_custom_plan"
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return err
	}
	defer db.Close()
	if len(args) == 1 && args[0] == "serve" {
		if err := db.Ping(ctx); err != nil {
			return fmt.Errorf("connect to PostgreSQL: %w", err)
		}
		var files string
		if cfg.configured {
			files = cfg.files
		}
		return serve(ctx, &api{db: db}, files)
	}
	return runOperator(ctx, db, os.Stdout, args)
}

func serve(ctx context.Context, a *api, files string) error {
	addr := os.Getenv("WHITEBOARD_ADDR")
	if addr == "" {
		addr = "127.0.0.1:8080"
	}
	cert, key := os.Getenv("WHITEBOARD_TLS_CERT"), os.Getenv("WHITEBOARD_TLS_KEY")
	if (cert == "") != (key == "") {
		return errors.New("set both WHITEBOARD_TLS_CERT and WHITEBOARD_TLS_KEY to serve HTTPS")
	}
	creation, err := newBoardCreation(os.Getenv("WHITEBOARD_CREATE_TOKEN"), os.Getenv("WHITEBOARD_CREATE_ORIGIN"))
	if err != nil {
		return err
	}
	a.localFiles = files != ""
	handler := a.handler(os.Getenv("WHITEBOARD_WEB_DIR"), creation)
	if files != "" {
		if err := os.MkdirAll(files, 0700); err != nil {
			return err
		}
		root, err := os.OpenRoot(files)
		if err != nil {
			return err
		}
		defer root.Close()
		mux := http.NewServeMux()
		mux.Handle("/", handler)
		mux.HandleFunc("GET /files/{slug}", a.fileHandler(root))
		for _, method := range []string{"GET", "PUT"} {
			mux.HandleFunc(method+" /files/{slug}/{name}", a.fileHandler(root))
		}
		handler = mux
	}
	server := &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      45 * time.Second,
		IdleTimeout:       60 * time.Second,
		BaseContext:       func(_ net.Listener) context.Context { return ctx },
	}
	workerCtx, stopWorker := context.WithCancel(ctx)
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		a.dispatchDeliveries(workerCtx, newWebhookClient())
	}()
	defer func() {
		stopWorker()
		<-workerDone
	}()
	done := make(chan error, 1)
	go func() {
		if cert != "" {
			done <- server.ListenAndServeTLS(cert, key)
		} else {
			done <- server.ListenAndServe()
		}
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdown); err != nil {
			_ = server.Close()
			return err
		}
		return nil
	}
}
