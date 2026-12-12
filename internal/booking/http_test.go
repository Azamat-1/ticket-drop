package booking

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func send(api http.Handler, method, path, key, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if key != "" {
		r.Header.Set("Idempotency-Key", key)
	}
	api.ServeHTTP(w, r)
	return w
}

func expect(t *testing.T, w *httptest.ResponseRecorder, code int, reason string) {
	t.Helper()
	if w.Code != code {
		t.Fatalf("want HTTP %d, got %d: %s", code, w.Code, w.Body.String())
	}
	if reason != "" {
		var f failure
		if json.Unmarshal(w.Body.Bytes(), &f) != nil || f.Code != reason {
			t.Fatalf("want error %q, got %q", reason, w.Body.String())
		}
	}
}

func decode[T any](t *testing.T, w *httptest.ResponseRecorder, code int) T {
	t.Helper()
	expect(t, w, code, "")
	var v T
	if err := json.Unmarshal(w.Body.Bytes(), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestValidationBeforeDatabase(t *testing.T) {
	key := "validation-test-buyer"
	s := New(nil, Options{}, slog.New(slog.DiscardHandler))
	for _, tc := range []struct {
		name, key, body string
		status          int
		reason          string
	}{
		{"missing key", "", "{}", 400, "invalid_key"},
		{"key too short", "one", "{}", 400, "invalid_key"},
		{"key too long", strings.Repeat("x", 101), "{}", 400, "invalid_key"},
		{"key contains space", "two words", "{}", 400, "invalid_key"},
		{"empty", key, "", 400, "invalid_json"},
		{"empty object", key, "{}", 400, "invalid_json"},
		{"null", key, "null", 400, "invalid_json"},
		{"missing event", key, `{"seat_id":"A1"}`, 400, "invalid_json"},
		{"missing seat", key, `{"event_id":"neon"}`, 400, "invalid_json"},
		{"null event", key, `{"event_id":null,"seat_id":"A1"}`, 400, "invalid_json"},
		{"empty seat", key, `{"event_id":"neon","seat_id":""}`, 400, "invalid_json"},
		{"wrong type", key, `{"event_id":"neon","seat_id":1}`, 400, "invalid_json"},
		{"duplicate event", key, `{"event_id":"orbit","event_id":"neon","seat_id":"A1"}`, 400, "invalid_json"},
		{"duplicate seat", key, `{"event_id":"neon","seat_id":"A1","seat_id":"A1"}`, 400, "invalid_json"},
		{"escaped duplicate", key, `{"event_id":"neon","seat_id":"A1","seat_\u0069d":"B1"}`, 400, "invalid_json"},
		{"event key case", key, `{"EVENT_ID":"neon","seat_id":"A1"}`, 400, "invalid_json"},
		{"seat key case", key, `{"event_id":"neon","Seat_ID":"A1"}`, 400, "invalid_json"},
		{"misspelled key", key, `{"event_id":"neon","seat":"A1"}`, 400, "invalid_json"},
		{"trailing JSON", key, `{"event_id":"neon","seat_id":"A1"}{}`, 400, "invalid_json"},
		{"trailing bytes", key, `{"event_id":"neon","seat_id":"A1"}a`, 400, "invalid_json"},
		{"tampered price", key, `{"event_id":"neon","seat_id":"D5","price":1}`, 400, "invalid_json"},
		{"oversized", key, strings.Repeat(" ", 4097) + "{}", 413, "body_too_large"},
		{"hidden event", key, `{"event_id":"lab","seat_id":"B8"}`, 404, "event_not_found"},
		{"seat outside grid", key, `{"event_id":"neon","seat_id":"H13"}`, 400, "invalid_seat"},
		{"seat alias", key, `{"event_id":"orbit","seat_id":"A01"}`, 400, "invalid_seat"},
	} {
		t.Run(tc.name, func(t *testing.T) { expect(t, send(s, "POST", "/api/holds", tc.key, tc.body), tc.status, tc.reason) })
	}
	expect(t, send(s, "POST", "/api/lab/reset", "", ""), 404, "not_found")
	expect(t, send(s, "GET", "/api/lab/audit", "", ""), 404, "not_found")
	expect(t, send(s, "GET", "/api/events/lab/seats", "", ""), 404, "event_not_found")
	expect(t, send(s, "GET", "/api/tickets/unknown", "", ""), 404, "ticket_not_found")
	expect(t, send(s, "GET", "/api/holds/unknown", key, ""), 404, "hold_not_found")
	expect(t, send(s, "GET", "/api/holds/unknown", "", ""), 400, "invalid_key")
}

func TestUnsupportedHoldMethods(t *testing.T) {
	s := New(nil, Options{}, slog.New(slog.DiscardHandler))
	const path = "/api/holds/bda9d313-5e83-4f20-ab6b-e20e99c24fc6"
	for _, tc := range []struct{ method, path, allow string }{
		{"PATCH", path, "GET, HEAD, DELETE"},
		{"POST", path, "GET, HEAD, DELETE"},
		{"DELETE", path + "/confirm", "POST"},
	} {
		w := send(s, tc.method, tc.path, "method-test", "")
		expect(t, w, http.StatusMethodNotAllowed, "method_not_allowed")
		if got := w.Header().Get("Allow"); got != tc.allow {
			t.Fatalf("%s %s: Allow = %q, want %q", tc.method, tc.path, got, tc.allow)
		}
	}
}

func TestTelemetryContainsNoIdentifiers(t *testing.T) {
	var logs bytes.Buffer
	s := New(nil, Options{Version: "v1.0.0", Revision: "sample"}, slog.New(slog.NewJSONHandler(&logs, nil)))
	health := decode[map[string]string](t, send(s, "GET", "/health", "", ""), 200)
	if health["status"] != "ok" || health["version"] != "v1.0.0" || health["revision"] != "sample" {
		t.Fatal("wrong build metadata")
	}
	key := "private-random-client-value"
	id := "untrusted-purchase-path"
	w := send(s, "GET", "/api/holds/"+id, key, "")
	expect(t, w, 404, "hold_not_found")
	metrics := send(s, "GET", "/metrics", "", "").Body.String()
	for _, text := range []string{logs.String(), metrics} {
		if strings.Contains(text, key) || strings.Contains(text, id) {
			t.Fatal("request identifier leaked to telemetry")
		}
	}
	if strings.Contains(metrics, "/health") || !strings.Contains(metrics, `ticketdrop_http_requests_total{code="404",route="/api/holds/{id}"} 1`) {
		t.Fatal("invalid route aggregation")
	}
	var line map[string]any
	if err := json.Unmarshal(logs.Bytes(), &line); err != nil {
		t.Fatal(err)
	}
	if line["request_id"] != w.Header().Get("X-Request-ID") || line["code"] != "hold_not_found" || line["latency_ms"] == nil || line["status"] != float64(404) {
		t.Fatal("missing correlation fields")
	}
}

func TestDelayIsolation(t *testing.T) {
	s := New(nil, Options{LabEnabled: true}, slog.New(slog.DiscardHandler))
	s.DelayFor(time.Minute)
	if s.latency() != 800*time.Millisecond {
		t.Fatal("delay not enabled")
	}
	s.DelayFor(-time.Second)
	if s.latency() != 0 {
		t.Fatal("delay persisted after deadline")
	}
	off := New(nil, Options{}, slog.New(slog.DiscardHandler))
	off.DelayFor(time.Minute)
	if off.latency() != 0 {
		t.Fatal("unexpected delay outside lab")
	}
}
