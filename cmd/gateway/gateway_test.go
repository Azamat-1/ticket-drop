package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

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
