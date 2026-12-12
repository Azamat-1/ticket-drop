package booking

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	dto "github.com/prometheus/client_model/go"
)

type metrics struct {
	snapshot     sync.RWMutex
	handler      http.Handler
	requests     *prometheus.CounterVec
	duration     *prometheus.HistogramVec
	dbUp         prometheus.Gauge
	seats        *prometheus.GaugeVec
	timestamp    *prometheus.GaugeVec
	completeness *prometheus.GaugeVec
}

func newMetrics(opts Options) *metrics {
	r := prometheus.NewRegistry()
	m := &metrics{
		requests:     prometheus.NewCounterVec(prometheus.CounterOpts{Name: "ticketdrop_http_requests_total", Help: "Completed API requests, excluding probes and scrapes."}, []string{"route", "code"}),
		duration:     prometheus.NewHistogramVec(prometheus.HistogramOpts{Name: "ticketdrop_http_request_duration_seconds", Help: "API handler duration in seconds.", Buckets: []float64{.0001, .00025, .0005, .001, .002, .005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10}}, []string{"route"}),
		dbUp:         prometheus.NewGauge(prometheus.GaugeOpts{Name: "ticketdrop_db_up", Help: "Whether the latest inventory query succeeded."}),
		seats:        prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "ticketdrop_seats", Help: "Seats in the most recent inventory sample."}, []string{"event", "status"}),
		timestamp:    prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "ticketdrop_seat_map_timestamp_seconds", Help: "Database timestamp of last successful seat map sample."}, []string{"event"}),
		completeness: prometheus.NewGaugeVec(prometheus.GaugeOpts{Name: "ticketdrop_seat_map_completeness_ratio", Help: "Observed seats divided by expected seat count."}, []string{"event"}),
	}
	build := prometheus.NewGauge(prometheus.GaugeOpts{Name: "ticketdrop_build_info", Help: "Build metadata.", ConstLabels: prometheus.Labels{"version": opts.Version, "revision": opts.Revision}})
	build.Set(1)
	r.MustRegister(m.requests, m.duration, m.dbUp, m.seats, m.timestamp, m.completeness, build)
	// A scrape must not combine the free count from one sample with the
	// sold count from the next. Release the lock before writing to the socket.
	m.handler = promhttp.HandlerFor(prometheus.GathererFunc(func() ([]*dto.MetricFamily, error) {
		m.snapshot.RLock()
		defer m.snapshot.RUnlock()
		return r.Gather()
	}), promhttp.HandlerOpts{})
	return m
}

// Monitor refreshes metrics independently of Prometheus and viewer traffic.
// On failure keep the last known values so their age remains measurable.
func (s *Server) Monitor(ctx context.Context) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		s.sample(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Server) sample(parent context.Context) {
	ctx, cancel := context.WithTimeout(parent, 1500*time.Millisecond)
	defer cancel()
	data, err := s.db.inventory(ctx, "")
	m := s.metrics
	m.snapshot.Lock()
	defer m.snapshot.Unlock()
	if err != nil {
		m.dbUp.Set(0)
		return
	}
	m.dbUp.Set(1)
	for _, id := range eventIDs {
		if id == "lab" && !s.opts.LabEnabled {
			continue
		}
		v := data[id]
		if v == nil {
			m.completeness.WithLabelValues(id).Set(0)
			continue
		}
		e := v.event
		m.completeness.WithLabelValues(id).Set(float64(len(s.visibleMap(v.layout).Seats)) / seatsPerEvent)
		m.timestamp.WithLabelValues(id).Set(float64(v.layout.UpdatedAt.UnixMicro()) / 1e6)
		m.seats.WithLabelValues(id, "free").Set(float64(e.Available))
		m.seats.WithLabelValues(id, "held").Set(float64(v.held))
		m.seats.WithLabelValues(id, "sold").Set(float64(e.Total - e.Available - v.held))
	}
}
