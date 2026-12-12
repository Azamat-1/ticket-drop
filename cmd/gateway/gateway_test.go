package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

func TestBookingBodyBeforeQueue(t *testing.T) {
	// A full semaphore makes the boundary between reading and admission visible.
	if !queue.TryAcquire(capacity) {
		t.Fatal("unexpected existing work")
	}
	defer queue.Release(capacity)
	previous := queued.Swap(false)
	defer queued.Store(previous)
	const data = `{"event_id":"neon","seat_id":"A1"}`
	for _, tc := range []struct {
		name string
		body io.Reader
		code int
	}{
		{"complete", strings.NewReader(data), 429},
		{"oversize", strings.NewReader(strings.Repeat("a", 4097)), 413},
		{"timeout", iotest.ErrReader(os.ErrDeadlineExceeded), 408},
		{"read error", iotest.ErrReader(io.ErrUnexpectedEOF), 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/api/holds", tc.body)
			w := httptest.NewRecorder()
			proxyAPI(w, r)
			if w.Code != tc.code {
				t.Fatalf("HTTP %d, want %d", w.Code, tc.code)
			}
			if tc.name == "complete" {
				if tc.body.(*strings.Reader).Len() != 0 {
					t.Fatal("request body still on client connection at admission")
				}
				payload, err := io.ReadAll(r.Body)
				if err != nil || string(payload) != data {
					t.Errorf("upstream body %q, %v", payload, err)
				}
			}
		})
	}
}

func TestAdmission(t *testing.T) {
	if !queue.TryAcquire(capacity) {
		t.Fatal("unexpected existing work")
	}
	defer queue.Release(capacity)
	queued.Store(false)
	if admit(context.Background()) {
		t.Fatal("accepted excess work")
	}
	queued.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
	defer cancel()
	if admit(ctx) || waiting.Load() != 0 {
		t.Fatal("cancelled waiter leaked")
	}
}

func TestPrivateControl(t *testing.T) {
	for _, test := range []struct {
		host, header string
		allowed      bool
	}{
		{"localhost:8080", "lab", true}, {"127.0.0.1:8070", "lab", true}, {"[::1]:8080", "lab", true},
		{"localhost.evil", "lab", false}, {"localhost", "", false}, {"example.org", "lab", false},
	} {
		r := httptest.NewRequest("POST", "http://"+test.host+"/control/stop", nil)
		r.Header.Set("X-Ticket-Drop", test.header)
		if localRequest(r) != test.allowed {
			t.Errorf("unexpected host policy for %s", test.host)
		}
	}
	r := httptest.NewRequest("POST", "http://localhost/control/stop", nil)
	r.Header.Set("Origin", "https://example.org")
	w := httptest.NewRecorder()
	security(http.HandlerFunc(action)).ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatalf("cross-origin request returned %d", w.Code)
	}
}

func TestNoIDsInLogs(t *testing.T) {
	for input, want := range map[string]string{"/api/tickets/private-id": "/api/tickets/{id}", "/api/holds/id/confirm": "/api/holds/{id}/confirm", "/api/unknown/personal": "other", "/api/events/lab/seats": "/api/events/{id}/seats"} {
		if got := route(input); got != want {
			t.Errorf("%s -> %s", input, got)
		}
	}
}

func TestFailoverOnlyReplaysSafeReads(t *testing.T) {
	oldTransport := http.DefaultTransport
	first, second := live[0].Swap(true), live[1].Swap(true)
	oldTick, oldTrial := tick.Load(), trial.Load()
	t.Cleanup(func() {
		http.DefaultTransport = oldTransport
		live[0].Store(first)
		live[1].Store(second)
		tick.Store(oldTick)
		trial.Store(oldTrial)
	})
	for _, tc := range []struct {
		method    string
		path      string
		candidate uint64
		want      int
		upstreams string
	}{
		{"GET", "/api/events", 0, 200, "api standby"},
		{"HEAD", "/api/events", 0, 200, "api standby"},
		{"GET", "/health", 0, 200, "standby api"},
		{"DELETE", "/api/holds/id", 0, 502, "api"},
		{"POST", "/api/holds", 0, 502, "api"},
		{"GET", "/api/events/lab/seats", 1, 502, "candidate"},
	} {
		tick.Store(1)
		live[0].Store(tc.path != "/health")
		live[1].Store(tc.path != "/health")
		trial.Store(tc.candidate)
		var attempts []string
		var id string
		http.DefaultTransport = proxyTransport(func(r *http.Request) (*http.Response, error) {
			attempts = append(attempts, r.URL.Hostname())
			if len(attempts) == 1 {
				id = r.Header.Get("X-Request-ID")
				return nil, io.ErrUnexpectedEOF
			}
			if id == "" || r.Header.Get("X-Request-ID") != id || r.Host != r.URL.Host {
				t.Fatal("retry lost request identity or target host")
			}
			return &http.Response{StatusCode: 200, Header: http.Header{}, Body: http.NoBody}, nil
		})
		w := httptest.NewRecorder()
		proxyAPI(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.want || strings.Join(attempts, " ") != tc.upstreams {
			t.Errorf("%s %s: HTTP %d, attempts %v", tc.method, tc.path, w.Code, attempts)
		}
	}
}

func TestPlannedStopSerializesProbe(t *testing.T) {
	before, previous := http.DefaultTransport, client
	first, second := live[0].Swap(true), live[1].Swap(true)
	t.Cleanup(func() {
		http.DefaultTransport, client = before, previous
		live[0].Store(first)
		live[1].Store(second)
	})
	http.DefaultTransport = proxyTransport(func(req *http.Request) (*http.Response, error) {
		if probeMu[0].TryLock() {
			probeMu[0].Unlock()
			t.Errorf("request %s raced with planned stop", req.URL.Path)
		}
		if req.URL.Path == "/stop" && live[0].Load() {
			t.Error("traffic not drained before stop")
		}
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})
	client = &http.Client{}
	if ok, _ := checkReplica(0, hosts[0]); !ok {
		t.Fatal("probe failed")
	}
	r := httptest.NewRequest("POST", "http://localhost/control/stop", nil)
	r.Header.Set("X-Ticket-Drop", "lab")
	r.SetPathValue("action", "stop")
	w := httptest.NewRecorder()
	action(w, r)
	if w.Code != 202 || live[0].Load() || !live[1].Load() {
		t.Errorf("stop failed: %d", w.Code)
	}
}
