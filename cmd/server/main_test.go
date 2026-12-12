package main

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ticketdrop/internal/booking"
)

func TestSettings(t *testing.T) {
	for _, k := range []string{"LAB_ENABLED", "LAB_CANDIDATE", "DB_LATENCY_MS", "HOLD_TTL_SECONDS"} {
		t.Setenv(k, "")
	}
	opt, err := options()
	if err != nil || opt.HoldTTL != 180*time.Second || opt.LabEnabled || opt.Candidate || opt.DBLatency != 0 {
		t.Fatal("unsafe defaults")
	}
	for k, v := range map[string]string{"LAB_ENABLED": "invalid", "LAB_CANDIDATE": "true", "HOLD_TTL_SECONDS": "0", "DB_LATENCY_MS": "9999999999"} {
		t.Setenv(k, v)
		if _, err := options(); err == nil {
			t.Errorf("%s accepted invalid value", k)
		}
		t.Setenv(k, "")
	}
	t.Setenv("LAB_ENABLED", "true")
	t.Setenv("LAB_CANDIDATE", "true")
	opt, err = options()
	if err != nil || !opt.Candidate || !strings.HasSuffix(opt.Version, "-rc.bad") {
		t.Fatal("unmarked candidate")
	}
}

func TestURLFilePriority(t *testing.T) {
	path := filepath.Join(t.TempDir(), "db")
	t.Setenv("DATABASE_URL", "fallback")
	t.Setenv("DATABASE_URL_FILE", path)
	if _, err := databaseURL(); err == nil || strings.Contains(err.Error(), path) {
		t.Fatal("missing file must fail safely")
	}
	if err := os.WriteFile(path, []byte(" file-value\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if url, err := databaseURL(); err != nil || url != "file-value" {
		t.Fatal("bad connection setting precedence")
	}
	t.Setenv("DATABASE_URL_FILE", "")
	if url, err := databaseURL(); err != nil || url != "fallback" {
		t.Fatal("missing environment setting")
	}
}

func TestControlPortAndProbe(t *testing.T) {
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	log := slog.New(slog.DiscardHandler)
	api := booking.New(nil, booking.Options{LabEnabled: true}, log)
	ctl := control(api, stop, log)
	for _, path := range []string{"/delay", "/normal", "/stop"} {
		w := httptest.NewRecorder()
		api.ServeHTTP(w, httptest.NewRequest("POST", path, nil))
		if w.Code != 404 {
			t.Fatal("control path exposed by public API")
		}
		w = httptest.NewRecorder()
		ctl.ServeHTTP(w, httptest.NewRequest("POST", path, nil))
		if path == "/stop" {
			if w.Code != 202 || ctx.Err() == nil {
				t.Fatal("stop did not cancel server")
			}
		} else if w.Code != 200 || ctx.Err() != nil {
			t.Fatal("delay toggling failed")
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ready" {
			w.WriteHeader(503)
		}
	}))
	defer srv.Close()
	if err := healthcheck(srv.Listener.Addr().String()); err != nil {
		t.Fatal(err)
	}
}
