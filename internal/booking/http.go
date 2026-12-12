package booking

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Options struct {
	Version, Revision     string
	HoldTTL, DBLatency    time.Duration
	LabEnabled, Candidate bool
}

type Server struct {
	*http.ServeMux
	opts       Options
	db         store
	log        *slog.Logger
	metrics    *metrics
	delayUntil atomic.Int64
}

func New(pool *pgxpool.Pool, opts Options, logger *slog.Logger) *Server {
	s := &Server{ServeMux: http.NewServeMux(), opts: opts, db: store{pool: pool, ttl: opts.HoldTTL, lab: opts.LabEnabled}, log: logger, metrics: newMetrics(opts)}
	s.Handle("GET /metrics", s.metrics.handler)
	s.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]string{"status": "ok", "version": opts.Version, "revision": opts.Revision})
	})
	s.HandleFunc("GET /ready", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), time.Second)
		defer cancel()
		if s.db.pool.Ping(ctx) != nil {
			writeJSON(w, 503, failure{"database_unavailable"})
			return
		}
		writeJSON(w, 200, map[string]string{"status": "ok"})
	})
	s.route("GET", "/api/events", s.events)
	s.route("GET", "/api/events/{id}/seats", s.seats)
	s.route("POST", "/api/holds", s.reserve)
	s.route("GET", "/api/holds/{id}", s.manage)
	s.route("DELETE", "/api/holds/{id}", s.manage)
	s.route("POST", "/api/holds/{id}/confirm", s.manage)
	// These path-specific fallbacks take precedence over the global 404.
	s.HandleFunc("/api/holds/{id}", methodNotAllowed("GET, HEAD, DELETE"))
	s.HandleFunc("/api/holds/{id}/confirm", methodNotAllowed("POST"))
	s.route("GET", "/api/tickets/{ticket_id}", s.ticket)
	if opts.LabEnabled {
		s.route("POST", "/api/lab/reset", s.resetLab)
		s.route("GET", "/api/lab/audit", s.auditLab)
	}
	s.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, 404, failure{"not_found"}) })
	return s
}

type failure struct {
	Code string `json:"code"`
}

type response struct {
	status int
	body   any
	event  string
}

func fail(status int, code string) response { return response{status, failure{code}, ""} }

func methodNotAllowed(allow string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Allow", allow)
		writeJSON(w, http.StatusMethodNotAllowed, failure{"method_not_allowed"})
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// DelayFor enables temporary latency on the test stand without changing
// readiness or holding database connections. An absolute deadline avoids
// races between successive control requests and delayed timer callbacks.
func (s *Server) DelayFor(duration time.Duration) {
	if s.opts.LabEnabled {
		s.delayUntil.Store(time.Now().Add(duration).UnixNano())
	}
}

func (s *Server) latency() time.Duration {
	if time.Now().UnixNano() < s.delayUntil.Load() {
		return 800 * time.Millisecond
	}
	return s.opts.DBLatency
}

func (s *Server) route(method, path string, handle func(*http.Request) response) {
	s.HandleFunc(method+" "+path, func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		requestID := r.Header.Get("X-Request-ID")
		if !requestIDPattern.MatchString(requestID) {
			requestID = rand.Text()
		}
		w.Header().Set("X-Request-ID", requestID)
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		r.Body = http.MaxBytesReader(w, r.Body, 4096)
		if delay := s.latency(); delay > 0 {
			select {
			case <-time.After(delay):
			case <-ctx.Done():
			}
		}
		out := handle(r.WithContext(ctx))
		writeJSON(w, out.status, out.body)
		elapsed := time.Since(start)
		s.metrics.requests.WithLabelValues(path, strconv.Itoa(out.status)).Inc()
		s.metrics.duration.WithLabelValues(path).Observe(elapsed.Seconds())
		attrs := []slog.Attr{
			slog.String("method", r.Method), slog.String("route", path), slog.Int("status", out.status),
			slog.String("request_id", requestID), slog.Float64("latency_ms", float64(elapsed.Microseconds())/1000),
		}
		if out.event != "" {
			attrs = append(attrs, slog.String("event_id", out.event))
		}
		if f, ok := out.body.(failure); ok {
			attrs = append(attrs, slog.String("code", f.Code))
		}
		level := slog.LevelInfo
		if out.status >= 500 {
			level = slog.LevelError
		}
		s.log.LogAttrs(ctx, level, "http", attrs...)
	})
}

func (s *Server) known(id string) bool {
	return slices.Contains(eventIDs[:], id) && (id != "lab" || s.opts.LabEnabled)
}

func (s *Server) events(r *http.Request) response {
	data, err := s.db.inventory(r.Context(), "")
	if err != nil {
		return fail(503, "database_unavailable")
	}
	list := make([]event, 0, 3)
	for _, id := range eventIDs {
		if id == "lab" {
			continue
		}
		if data[id] == nil || data[id].event.Total != seatsPerEvent {
			return fail(503, "inventory_unavailable")
		}
		list = append(list, data[id].event)
	}
	return response{200, map[string][]event{"events": list}, ""}
}

func (s *Server) seats(r *http.Request) response {
	id := r.PathValue("id")
	if !s.known(id) {
		return fail(404, "event_not_found")
	}
	data, err := s.db.inventory(r.Context(), id)
	if err != nil || data[id] == nil || data[id].event.Total != seatsPerEvent {
		return fail(503, "inventory_unavailable")
	}
	return response{200, s.visibleMap(data[id].layout), id}
}

// Only the deliberately faulty lab candidate omits H12. Neither the database
// nor the live event map is modified.
func (s *Server) visibleMap(m seatMap) seatMap {
	if s.opts.LabEnabled && s.opts.Candidate && m.EventID == "lab" && len(m.Seats) > 0 {
		m.Seats = m.Seats[:len(m.Seats)-1]
	}
	return m
}

var (
	requestIDPattern = regexp.MustCompile(`^[0-9a-f]{24}$`)
	seatPattern      = regexp.MustCompile(`^[A-H]([1-9]|1[0-2])$`)
	uuidPattern      = regexp.MustCompile(`^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$`)
	keyPattern       = regexp.MustCompile(`^[!-~]{8,100}$`)
)

func owner(r *http.Request) []byte {
	keys := r.Header.Values("Idempotency-Key")
	if len(keys) != 1 || !keyPattern.MatchString(keys[0]) {
		return nil
	}
	digest := sha256.Sum256([]byte(keys[0]))
	return digest[:]
}

func (s *Server) reserve(r *http.Request) response {
	hash := owner(r)
	if hash == nil {
		return fail(400, "invalid_key")
	}
	// Read through MaxBytesReader first so oversized input always returns 413.
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var large *http.MaxBytesError
		if errors.As(err, &large) {
			return fail(413, "body_too_large")
		}
		return fail(400, "invalid_json")
	}
	// JSON v2 uses exact field names and rejects duplicate object members.
	var sel selection
	if err := jsonv2.Unmarshal(body, &sel, jsonv2.RejectUnknownMembers(true)); err != nil || sel.EventID == "" || sel.SeatID == "" {
		return fail(400, "invalid_json")
	}
	if !s.known(sel.EventID) {
		return fail(404, "event_not_found")
	}
	if !seatPattern.MatchString(sel.SeatID) {
		return fail(400, "invalid_seat")
	}
	h, created, err := s.db.reserve(r.Context(), sel, hash)
	if err != nil {
		return holdError(err)
	}
	if created {
		return response{201, h, h.EventID}
	}
	return response{200, h, h.EventID}
}

func holdError(err error) response {
	switch {
	case errors.Is(err, errMissingSeat):
		return fail(503, "inventory_unavailable")
	case errors.Is(err, pgx.ErrNoRows):
		return fail(404, "hold_not_found")
	case errors.Is(err, errTaken), errors.Is(err, errKey), errors.Is(err, errExpired), errors.Is(err, errReleased), errors.Is(err, errSold):
		return fail(409, err.Error())
	default:
		return fail(503, "database_unavailable")
	}
}

func (s *Server) manage(r *http.Request) response {
	hash := owner(r)
	if hash == nil {
		return fail(400, "invalid_key")
	}
	id := r.PathValue("id")
	if !uuidPattern.MatchString(id) {
		return fail(404, "hold_not_found")
	}
	var h hold
	var err error
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		h, err = s.db.get(r.Context(), id, hash)
	case http.MethodDelete:
		h, err = s.db.finish(r.Context(), id, hash, false)
	case http.MethodPost:
		if body, err := io.ReadAll(io.LimitReader(r.Body, 1)); err != nil || len(body) != 0 {
			return fail(400, "unexpected_body")
		}
		h, err = s.db.finish(r.Context(), id, hash, true)
	default:
		return fail(http.StatusMethodNotAllowed, "method_not_allowed")
	}
	if err != nil {
		return holdError(err)
	}
	if r.Method == http.MethodDelete {
		return response{204, nil, h.EventID}
	}
	return response{200, h, h.EventID}
}

func (s *Server) ticket(r *http.Request) response {
	id := r.PathValue("ticket_id")
	if !uuidPattern.MatchString(id) {
		return fail(404, "ticket_not_found")
	}
	t, err := s.db.verify(r.Context(), id)
	if errors.Is(err, pgx.ErrNoRows) {
		return fail(404, "ticket_not_found")
	}
	if err != nil {
		return fail(503, "database_unavailable")
	}
	return response{200, t, t.EventID}
}

func (s *Server) resetLab(r *http.Request) response {
	if _, err := s.db.pool.Exec(r.Context(), "DELETE FROM holds WHERE event_id='lab'"); err != nil {
		return fail(503, "database_unavailable")
	}
	return response{204, nil, "lab"}
}

func (s *Server) auditLab(r *http.Request) response {
	a, err := s.db.audit(r.Context())
	if err != nil {
		return fail(503, "database_unavailable")
	}
	return response{200, a, "lab"}
}
