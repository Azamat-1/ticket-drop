package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type mapResponse struct {
	code int
	body string
}

func (m mapResponse) RoundTrip(*http.Request) (*http.Response, error) {
	return &http.Response{
		StatusCode: m.code, Body: io.NopCloser(strings.NewReader(m.body)),
	}, nil
}

func TestCanaryDistinguishesFailedReadFromIncompleteMap(t *testing.T) {
	before := labClient
	t.Cleanup(func() { labClient = before })
	for _, tc := range []struct {
		response mapResponse
		want     int
		problem  string
	}{
		{mapResponse{429, ""}, 0, "HTTP 429"},
		{mapResponse{200, `{"event_id":"neon","seats":[]}`}, 0, "некорректная карта мест"},
		{mapResponse{200, `{"event_id":"lab"}`}, 0, "некорректная карта мест"},
		{mapResponse{200, `{"event_id":"lab","seats":[]}`}, 0, ""},
		{mapResponse{200, `{"event_id":"lab","seats":[{"id":"A1"}]}`}, 1, ""},
		{mapResponse{200, `{"event_id":"lab","seats":[{"id":"A1"},{"id":"A1"}]}`}, 0, "некорректное или повторяющееся место"},
		{mapResponse{200, `{"event_id":"lab","seats":[{"id":"H13"}]}`}, 0, "некорректное или повторяющееся место"},
	} {
		labClient = &http.Client{Transport: tc.response}
		n, err := seatCount()
		if n != tc.want || (tc.problem == "" && err != nil) || (tc.problem != "" && (err == nil || err.Error() != tc.problem)) {
			t.Errorf("response %+v yielded count %d and error %v", tc.response, n, err)
		}
	}
}

type statusWriter struct {
	*httptest.ResponseRecorder
	onHeader func()
}

func (w *statusWriter) WriteHeader(code int) {
	w.onHeader()
	w.ResponseRecorder.WriteHeader(code)
}

func TestStatusSnapshotDoesNotBlockRecording(t *testing.T) {
	history, events := state.history, state.events
	t.Cleanup(func() { state.history, state.events = history, events })
	state.history = []point{{RPS: 12}}
	state.events = []message{{Text: "previous"}}
	w := &statusWriter{httptest.NewRecorder(), func() {
		// The socket can block here while new observations arrive.
		if !state.TryLock() {
			t.Fatal("status holds the recording lock while writing to the client")
		}
		state.history[0].RPS = 0
		state.events[0].Text = "new"
		state.Unlock()
	}}
	status(w, httptest.NewRequest("GET", "/control/status", nil))
	var got struct {
		History []point
		Events  []message
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if len(got.History) != 1 || len(got.Events) != 1 || got.History[0].RPS != 12 || got.Events[0].Text != "previous" {
		t.Fatalf("response changed after snapshot: %+v", got)
	}
}

func TestStatusGrafanaPort(t *testing.T) {
	for port, want := range map[string]string{"": "3000", "17300": "17300"} {
		t.Setenv("GRAFANA_PORT", port)
		w := httptest.NewRecorder()
		status(w, httptest.NewRequest("GET", "/control/status", nil))
		var got struct {
			Port string `json:"grafana_port"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || got.Port != want {
			t.Errorf("GRAFANA_PORT %q yielded %q, %v", port, got.Port, err)
		}
	}
}

func TestGroupedAlertsRetainIndividualStatus(t *testing.T) {
	events, stream := state.events, logs
	t.Cleanup(func() { state.events, logs = events, stream })
	state.events, logs = nil, make(chan entry, 2)
	r := httptest.NewRequest("POST", "http://gateway:8080/internal/alerts", strings.NewReader(`{
		"status":"firing", "commonLabels":{"alertname":"ReplicaDown"},
		"alerts":[
			{"status":"resolved","annotations":{"summary":"API 01"}},
			{"status":"firing","annotations":{"summary":"API 02"}}
		]
	}`))
	w := httptest.NewRecorder()
	alerts(w, r)
	if w.Code != http.StatusNoContent || len(state.events) != 2 {
		t.Fatalf("status %d, events %+v", w.Code, state.events)
	}
	if !strings.Contains(state.events[0].Text, "firing · ReplicaDown · API 02") ||
		!strings.Contains(state.events[1].Text, "resolved · ReplicaDown · API 01") {
		t.Fatal(state.events)
	}
}
