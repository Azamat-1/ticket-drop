package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"ticketdrop/internal/booking"
)

var (
	version  = "dev"
	revision = "local"
)

func env(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func options() (booking.Options, error) {
	ttl, err := strconv.Atoi(env("HOLD_TTL_SECONDS", "180"))
	if err != nil || ttl < 1 || ttl > 86400 {
		return booking.Options{}, errors.New("HOLD_TTL_SECONDS must be between 1 and 86400")
	}
	delay, err := strconv.Atoi(env("DB_LATENCY_MS", "0"))
	// Leave time to read the request body before the server's 5 s deadline.
	if err != nil || delay < 0 || delay > 4000 {
		return booking.Options{}, errors.New("DB_LATENCY_MS must be between 0 and 4000")
	}
	lab, err := strconv.ParseBool(env("LAB_ENABLED", "false"))
	if err != nil {
		return booking.Options{}, errors.New("LAB_ENABLED must be true or false")
	}
	candidate, err := strconv.ParseBool(env("LAB_CANDIDATE", "false"))
	if err != nil || (candidate && !lab) {
		return booking.Options{}, errors.New("LAB_CANDIDATE must be boolean and requires LAB_ENABLED when active")
	}
	v := version
	if candidate {
		v += "-rc.bad"
	}
	return booking.Options{Version: v, Revision: revision, HoldTTL: time.Duration(ttl) * time.Second, DBLatency: time.Duration(delay) * time.Millisecond, LabEnabled: lab, Candidate: candidate}, nil
}

func healthcheck(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("invalid ADDR")
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{}}
	resp, err := client.Get("http://" + net.JoinHostPort(host, port) + "/ready")
	if err != nil {
		return errors.New("service unavailable")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("service not ready")
	}
	return nil
}

func databaseURL() (string, error) {
	url := os.Getenv("DATABASE_URL")
	if name := os.Getenv("DATABASE_URL_FILE"); name != "" {
		raw, err := os.ReadFile(name)
		if err != nil {
			return "", errors.New("unable to read DATABASE_URL_FILE")
		}
		url = strings.TrimSpace(string(raw))
	}
	if url == "" {
		return "", errors.New("DATABASE_URL or DATABASE_URL_FILE is required")
	}
	return url, nil
}

// Listen on the private Compose network only, never through the application mux.
func control(api *booking.Server, stop context.CancelFunc, log *slog.Logger) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /stop", func(w http.ResponseWriter, r *http.Request) {
		log.Warn("lab_stop")
		w.WriteHeader(http.StatusAccepted)
		_ = http.NewResponseController(w).Flush()
		stop()
	})
	mux.HandleFunc("POST /delay", func(w http.ResponseWriter, r *http.Request) {
		api.DelayFor(90 * time.Second)
		log.Warn("lab_delay", "duration_seconds", 90, "latency_ms", 800)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"delayed","duration_seconds":90}`))
	})
	mux.HandleFunc("POST /normal", func(w http.ResponseWriter, r *http.Request) {
		api.DelayFor(0)
		log.Info("lab_normal")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"normal"}`))
	})
	return mux
}

func run(ctx context.Context, log *slog.Logger) error {
	addr := env("ADDR", ":8080")
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		return healthcheck(addr)
	}
	opts, err := options()
	if err != nil {
		return err
	}
	url, err := databaseURL()
	if err != nil {
		return err
	}
	labControl, err := strconv.ParseBool(env("LAB_CONTROL", "false"))
	if err != nil || (labControl && !opts.LabEnabled) {
		return errors.New("LAB_CONTROL must be boolean and requires LAB_ENABLED when active")
	}
	// Driver errors can contain the connection string. Never log them verbatim.
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return errors.New("invalid database configuration")
	}
	defer pool.Close()
	initCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if err := booking.Migrate(initCtx, pool); err != nil {
		return errors.New("database connection or migration failed")
	}
	api := booking.New(pool, opts, log)
	srv := http.Server{
		Addr: addr, Handler: api, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second,
		WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16384,
	}
	bg, stop := context.WithCancel(ctx)
	defer stop()
	go api.Monitor(bg)
	done := make(chan error, 2)
	servers := []*http.Server{&srv}
	if labControl {
		servers = append(servers, &http.Server{Addr: ":9091", Handler: control(api, stop, log), ReadTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, IdleTimeout: 15 * time.Second})
	}
	for _, server := range servers {
		go func() { done <- server.ListenAndServe() }()
	}
	log.Info("start", "addr", addr, "version", opts.Version, "revision", revision, "hold_ttl", opts.HoldTTL.String(), "db_latency_ms", opts.DBLatency.Milliseconds(), "lab", opts.LabEnabled)
	select {
	case <-bg.Done():
	case err = <-done:
	}
	deadline, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	for _, server := range servers {
		err = errors.Join(err, server.Shutdown(deadline))
	}
	return err
}

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, log); err != nil {
		log.Error("stop", "error", err)
		os.Exit(1)
	}
}
