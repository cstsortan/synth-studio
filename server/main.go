// The Synth studio server: stores and serves shared songs, runs the song
// maker, and is the MCP server through which Claude composes for the studio.
// One process, configured from the environment; see docs/deploy.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"synthstudio/server/internal/agent"
	"synthstudio/server/internal/api"
	"synthstudio/server/internal/auth"
	"synthstudio/server/internal/faust"
	"synthstudio/server/internal/store"
	"synthstudio/server/internal/studio"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	slog.SetDefault(log)
	if err := run(log); err != nil {
		log.Error("the server stopped", "err", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger) error {
	cfg, err := api.LoadConfig(os.Getenv)
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if os.Getenv("FIRESTORE_EMULATOR_HOST") != "" {
		log.Warn("using the Firebase emulators: sign-in tokens are not verified against Google. Development only.",
			"firestore", os.Getenv("FIRESTORE_EMULATOR_HOST"), "auth", os.Getenv("FIREBASE_AUTH_EMULATOR_HOST"))
	}

	// The compiler loads in the background (about a second): the server
	// listens straight away, and an instrument that arrives early waits.
	compiler := faust.Start(faust.Options{Node: cfg.NodeBin, Worker: cfg.FaustWorker, Workers: cfg.FaustWorkers, Logger: log})
	defer compiler.Close()

	db, err := store.Open(ctx, cfg.Project, cfg.Database)
	if err != nil {
		return err
	}
	defer db.Close()
	firebase, err := auth.New(ctx, cfg.Project, cfg.Tenant)
	if err != nil {
		return err
	}

	server := &api.Server{Config: cfg, Store: db, Compiler: compiler, Auth: firebase, Log: log}
	if cfg.AppCheckEnforce {
		server.AppCheck = firebase.AppCheck(cfg.AppCheckAppID)
	}
	if cfg.AnthropicKey != "" {
		model, err := agent.NewClaude(cfg.AnthropicKey, cfg.Model, cfg.Effort, cfg.Fallbacks, studio.Guide())
		if err != nil {
			return err
		}
		server.Agent = &agent.Agent{Model: model, Compiler: compiler, MaxTurns: 8, MaxMicros: cfg.AgentMaxMicros, Prices: agent.Prices{Override: cfg.Price}, Log: log}
	}

	httpServer := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           server.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		// No ReadTimeout: it would keep running while a handler works and end
		// the request when it passed. Bodies are read against their own clock
		// (30 seconds, see api.limited).
		//
		// Storing a song can mean compiling six new instruments. The song
		// maker's stream sets its own, longer deadline.
		WriteTimeout:   2 * time.Minute,
		IdleTimeout:    2 * time.Minute,
		MaxHeaderBytes: 64 << 10,
	}
	failed := make(chan error, 1)
	go func() { failed <- httpServer.ListenAndServe() }()
	log.Info("listening", "port", cfg.Port, "site", cfg.SiteURL, "mcp", cfg.MCPURL(), "project", cfg.Project, "database", cfg.Database,
		"song_maker", server.Agent != nil, "model", cfg.Model, "app_check", cfg.AppCheckEnforce, "tenant", cfg.Tenant)

	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	log.Info("shutting down")
	wait, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(wait); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}
