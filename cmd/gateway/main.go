// Package main serves the local storefront, limits concurrent work and
// runs fixed, bounded experiments. It never needs access to the Docker socket.
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"golang.org/x/sync/semaphore"
)

const capacity = 12

var (
	queue           = semaphore.NewWeighted(capacity)
	waiting, active atomic.Int64
	queued          atomic.Bool
	trial, turn     atomic.Uint64
	tick            atomic.Uint64
	live            [2]atomic.Bool
	probeMu         [2]sync.Mutex
	hosts           = [2]string{"api", "standby"}
	counts          = prometheus.NewCounterVec(prometheus.CounterOpts{Name: "ticketdrop_gateway_requests_total", Help: "Responses from the public API"}, []string{"code"})
	latency         = prometheus.NewHistogram(prometheus.HistogramOpts{Name: "ticketdrop_gateway_duration_seconds", Help: "Total duration including waiting", Buckets: []float64{.001, .0025, .005, .01, .02, .05, .1, .2, .3, .5, .75, 1, 2, 4, 8, 12}})
	rejected        = prometheus.NewCounter(prometheus.CounterOpts{Name: "ticketdrop_queue_rejected_total", Help: "Requests beyond admission budget"})
	client          = &http.Client{Timeout: 4 * time.Second}
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "healthcheck" {
		if !probe("http://127.0.0.1:8080/ready") {
			os.Exit(1)
		}
		return
	}
	queued.Store(true)
	for _, code := range []string{"200", "409", "503"} {
		counts.WithLabelValues(code)
	}
	prometheus.MustRegister(counts, latency, rejected,
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "ticketdrop_queue_waiting", Help: "Buyers waiting for a slot"}, func() float64 { return float64(waiting.Load()) }),
		prometheus.NewGaugeFunc(prometheus.GaugeOpts{Name: "ticketdrop_queue_enabled", Help: "FIFO enabled"}, func() float64 {
			if queued.Load() {
				return 1
			}
			return 0
		}))
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	for i, h := range hosts {
		go monitor(ctx, i, h)
	}
	go pushLogs(ctx)
	go collect(ctx)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/", proxyAPI)
	mux.HandleFunc("GET /health", proxyAPI)
	mux.HandleFunc("GET /ready", func(w http.ResponseWriter, r *http.Request) {
		if !live[0].Load() && !live[1].Load() {
			respond(w, 503, map[string]string{"status": "unavailable"})
			return
		}
		respond(w, 200, map[string]string{"status": "ready"})
	})
	mux.Handle("GET /metrics", promhttp.Handler())
	if os.Getenv("LAB_ENABLED") == "true" {
		mux.HandleFunc("GET /control/status", status)
		mux.HandleFunc("POST /control/{action}", action)
		mux.HandleFunc("POST /internal/alerts", alerts)
	}
	mux.Handle("/", http.FileServer(http.Dir("/www")))
	server := &http.Server{Addr: ":8080", Handler: security(mux), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 6 * time.Second, WriteTimeout: 20 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16384}
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		shutdown, done := context.WithTimeout(context.Background(), 18*time.Second)
		defer done()
		if err := server.Shutdown(shutdown); err != nil {
			log.Printf("drain: %v", err)
		}
	}()
	if err := server.ListenAndServe(); err != http.ErrServerClosed {
		log.Fatal(err)
	}
	<-stopped
}

func security(next http.Handler) http.Handler {
	csrf := http.NewCrossOriginProtection()
	return csrf.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		if !strings.HasPrefix(r.URL.Path, "/assets/") {
			w.Header().Set("Cache-Control", "no-store")
		}
		r.Body = http.MaxBytesReader(w, r.Body, 65536)
		next.ServeHTTP(w, r)
	}))
}

func probe(url string) bool {
	c := http.Client{Timeout: 950 * time.Millisecond}
	resp, err := c.Get(url)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)
	return resp.StatusCode == 200
}
func monitor(ctx context.Context, i int, h string) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	first := true
	for {
		ok, changed := checkReplica(i, h)
		if changed || first {
			first = false
			label := "нет связи"
			if ok {
				label = "готов"
			}
			note(h + " · " + label)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// Serialize a probe with a planned stop of this replica. A probe that started
// before the drain must not put a stopped instance back into rotation.
func checkReplica(i int, h string) (ok, changed bool) {
	probeMu[i].Lock()
	defer probeMu[i].Unlock()
	ok = probe("http://" + h + ":8080/ready")
	return ok, live[i].Swap(ok) != ok
}

type proxyTransport func(*http.Request) (*http.Response, error)

func (f proxyTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func respond(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}
func requestID() string { var b [12]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }

func route(p string) string {
	fields := strings.Split(p, "/")
	if len(fields) >= 4 && (fields[2] == "tickets" || fields[2] == "events" || fields[2] == "holds") {
		fields[3] = "{id}"
	}
	name := strings.Join(fields, "/")
	switch name {
	case "/api/holds", "/api/holds/{id}", "/api/holds/{id}/confirm", "/api/tickets/{id}", "/api/events", "/api/events/{id}/seats", "/api/lab/reset", "/api/lab/audit", "/health":
		return name
	}
	return "other"
}

// All API calls compete for the same bounded set of service slots. In
// pass-through mode overload is refused immediately, without waiting.
func admit(ctx context.Context) bool {
	if !queued.Load() {
		return queue.TryAcquire(1)
	}
	if waiting.Add(1) > 192 {
		waiting.Add(-1)
		return false
	}
	defer waiting.Add(-1)
	limit, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return queue.Acquire(limit, 1) == nil
}

func proxyAPI(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	code := 503
	target := "none"
	rid := requestID()
	w.Header().Set("X-Request-ID", rid)
	if r.URL.Path != "/health" {
		defer func() {
			elapsed := time.Since(start)
			counts.WithLabelValues(strconv.Itoa(code)).Inc()
			latency.Observe(elapsed.Seconds())
			record(code, elapsed)
			enqueue(entry{Route: route(r.URL.Path), Code: code, Latency: elapsed.Milliseconds(), RequestID: rid, Upstream: target})
		}()
		// The queue can wait 8 s, beyond the client's 6 s read deadline.
		// Buffer only the bounded reservation payload before taking a slot.
		if r.Method == http.MethodPost && r.URL.Path == "/api/holds" {
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
			if err != nil {
				reason := "invalid_json"
				code = http.StatusBadRequest
				var large *http.MaxBytesError
				var timeout net.Error
				switch {
				case errors.As(err, &large):
					code, reason = http.StatusRequestEntityTooLarge, "body_too_large"
				case errors.As(err, &timeout) && timeout.Timeout():
					code, reason = http.StatusRequestTimeout, "request_timeout"
				}
				respond(w, code, map[string]string{"code": reason})
				return
			}
			r.Body = io.NopCloser(bytes.NewReader(body))
			r.ContentLength = int64(len(body))
			r.TransferEncoding = nil
		}
		if !admit(r.Context()) {
			rejected.Inc()
			code = 429
			w.Header().Set("Retry-After", "1")
			respond(w, code, map[string]string{"code": "queue_full"})
			return
		}
		defer queue.Release(1)
		active.Add(1)
		defer active.Add(-1)
	}
	i := int(tick.Add(1) % 2)
	if !live[i].Load() {
		i = 1 - i
	}
	if !live[i].Load() && r.URL.Path != "/health" {
		respond(w, 503, map[string]string{"code": "not_ready"})
		return
	}
	target = hosts[i]
	if trial.Load() != 0 && r.URL.Path == "/api/events/lab/seats" {
		target = "candidate"
	}
	proxy := httputil.ReverseProxy{
		// A replica can exit between readiness checks. Only retry bodyless
		// reads on transport errors, under the original deadline. Never mask
		// a canary failure or replay a write.
		Transport: proxyTransport(func(req *http.Request) (*http.Response, error) {
			resp, err := http.DefaultTransport.RoundTrip(req)
			if err == nil || req.Context().Err() != nil || target == "candidate" ||
				(req.Method != "GET" && req.Method != "HEAD") || req.Body != nil ||
				(req.URL.Path != "/health" && !live[1-i].Load()) {
				return resp, err
			}
			retry := req.Clone(req.Context())
			target = hosts[1-i]
			retry.URL.Host = target + ":8080"
			retry.Host = retry.URL.Host
			return http.DefaultTransport.RoundTrip(retry)
		}),
		Rewrite: func(p *httputil.ProxyRequest) {
			p.Out.URL.Scheme = "http"
			p.Out.URL.Host = target + ":8080"
			p.Out.Host = p.Out.URL.Host
			p.Out.Header.Set("X-Request-ID", rid)
		},
		ModifyResponse: func(resp *http.Response) error { code = resp.StatusCode; resp.Header.Del("X-Request-ID"); return nil },
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, e error) {
			code = 502
			respond(w, code, map[string]string{"code": "upstream_unavailable"})
		},
	}
	bounded, done := context.WithTimeout(r.Context(), 8*time.Second)
	defer done()
	proxy.ServeHTTP(w, r.WithContext(bounded))
}

func localRequest(r *http.Request) bool {
	h := r.Host
	if host, _, e := net.SplitHostPort(h); e == nil {
		h = host
	}
	return (h == "localhost" || net.ParseIP(h).IsLoopback()) && r.Header.Get("X-Ticket-Drop") == "lab"
}

type entry struct {
	Route     string `json:"route"`
	Code      int    `json:"code"`
	Latency   int64  `json:"latency_ms"`
	RequestID string `json:"request_id"`
	Upstream  string `json:"upstream"`
	Action    string `json:"action,omitempty"`
}

var logs = make(chan entry, 2048)

func enqueue(e entry) {
	select {
	case logs <- e:
	default:
		lost.Add(1)
	}
}
func pushLogs(ctx context.Context) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	values := make([][2]string, 0, 256)
	for {
		select {
		case <-ctx.Done():
			return
		case e := <-logs:
			blob, _ := json.Marshal(e)
			values = append(values, [2]string{strconv.FormatInt(time.Now().UnixNano(), 10), string(blob)})
			if len(values) < 256 {
				continue
			}
		case <-t.C:
			if len(values) == 0 {
				continue
			}
		}
		body, _ := json.Marshal(map[string]any{"streams": []any{map[string]any{"stream": map[string]string{"job": "ticketdrop"}, "values": values}}})
		resp, err := client.Post("http://loki:3100/loki/api/v1/push", "application/json", bytes.NewReader(body))
		if err != nil || resp.StatusCode >= 300 {
			lost.Add(int64(len(values)))
		}
		if resp != nil {
			resp.Body.Close()
		}
		values = values[:0]
	}
}
