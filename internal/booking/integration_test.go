package booking

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Only TEST_DATABASE_URL is accepted. Two independent pools share a fresh,
// randomly named schema. Cleanup never truncates existing application data.
func emptyReplicas(t *testing.T) [2]*Server {
	t.Helper()
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("set TEST_DATABASE_URL to a disposable PostgreSQL database")
	}
	ctx := t.Context()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal("invalid TEST_DATABASE_URL")
	}
	t.Cleanup(admin.Close)
	schema := "test_" + strings.ToLower(rand.Text())
	name := pgx.Identifier{schema}.Sanitize()
	if _, err := admin.Exec(ctx, "CREATE SCHEMA "+name); err != nil {
		t.Fatal("cannot create isolated test schema")
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if _, err := admin.Exec(c, "DROP SCHEMA "+name+" CASCADE"); err != nil {
			t.Error("temporary schema cleanup failed")
		}
	})
	var servers [2]*Server
	for i := range servers {
		cfg := admin.Config()
		cfg.ConnConfig.RuntimeParams["search_path"] = schema
		cfg.MaxConns = 6
		pool, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			t.Fatal("unable to open replica pool")
		}
		t.Cleanup(pool.Close)
		servers[i] = New(pool, Options{LabEnabled: true, HoldTTL: time.Minute}, slog.New(slog.DiscardHandler))
	}
	return servers
}

func migrateTogether(t *testing.T, servers [2]*Server) {
	t.Helper()
	ctx := t.Context()
	migrations := make(chan error, 2)
	for _, s := range servers {
		go func() { migrations <- Migrate(ctx, s.db.pool) }()
	}
	for range servers {
		if err := <-migrations; err != nil {
			t.Errorf("concurrent migration failed: %v", err)
		}
	}
}

func replicas(t *testing.T) [2]*Server {
	t.Helper()
	servers := emptyReplicas(t)
	migrateTogether(t, servers)
	return servers
}

func TestIntegrationLineupUpgrade(t *testing.T) {
	s := emptyReplicas(t)
	// Start from the real first migration and its version marker.
	setup := "CREATE TABLE ticketdrop_migrations (version integer PRIMARY KEY); INSERT INTO ticketdrop_migrations VALUES (1);"
	if _, err := s[0].db.pool.Exec(t.Context(), setup+inventorySQL); err != nil {
		t.Fatal(err)
	}
	soldKey, heldKey := rand.Text(), rand.Text()
	buy := decode[hold](t, send(s[0], "POST", "/api/holds", soldKey, `{"event_id":"orbit","seat_id":"A1"}`), 201)
	sold := decode[hold](t, send(s[1], "POST", "/api/holds/"+buy.ID+"/confirm", soldKey, ""), 200)
	held := decode[hold](t, send(s[0], "POST", "/api/holds", heldKey, `{"event_id":"pulse","seat_id":"A1"}`), 201)
	migrateTogether(t, s)
	migrateTogether(t, s)
	events := decode[map[string][]event](t, send(s[0], "GET", "/api/events", "", ""), 200)["events"]
	if len(events) != 3 || events[1] != (event{"orbit", "ELDEN RING", 95, 96}) || events[2] != (event{"pulse", "LADY GAGA", 95, 96}) {
		t.Fatalf("incorrect inventory after upgrade: %+v", events)
	}
	if got := decode[ticket](t, send(s[1], "GET", "/api/tickets/"+sold.TicketID, "", ""), 200); got != (ticket{sold.TicketID, "orbit", "A1", "sold", 6500}) {
		t.Fatal("original QR ticket changed")
	}
	if got := decode[hold](t, send(s[1], "GET", "/api/holds/"+held.ID, heldKey, ""), 200); got != held {
		t.Fatal("original hold changed")
	}
	paid := decode[hold](t, send(s[0], "POST", "/api/holds/"+held.ID+"/confirm", heldKey, ""), 200)
	if paid.Status != "sold" || paid.EventID != "pulse" || paid.TicketID == sold.TicketID {
		t.Fatal("could not pay for the original reservation after upgrade")
	}
}

func TestIntegrationLifecycle(t *testing.T) {
	s := replicas(t)
	expect(t, send(s[0], "GET", "/ready", "", ""), 200, "")
	events := decode[map[string][]event](t, send(s[0], "GET", "/api/events", "", ""), 200)["events"]
	if len(events) != 3 || events[0] != (event{"neon", "NEON TIDE", 96, 96}) ||
		events[1] != (event{"orbit", "ELDEN RING", 96, 96}) || events[2] != (event{"pulse", "LADY GAGA", 96, 96}) {
		t.Fatalf("unexpected catalog: %+v", events)
	}
	readMap := func() seatMap { return decode[seatMap](t, send(s[1], "GET", "/api/events/neon/seats", "", ""), 200) }
	m := readMap()
	if len(m.Seats) != 96 || m.UpdatedAt.IsZero() {
		t.Fatal("incomplete map")
	}
	for i, st := range m.Seats {
		want := seat{fmt.Sprintf("%c%d", 'A'+i/12, 1+i%12), "free", []int{6500, 6500, 4500, 4500, 4500, 3000, 3000, 3000}[i/12]}
		if st != want {
			t.Fatalf("seat %d: got %+v, want %+v", i, st, want)
		}
	}
	key, other := rand.Text(), rand.Text()
	const body = `{"event_id":"neon","seat_id":"A1"}`
	first := decode[hold](t, send(s[0], "POST", "/api/holds", key, body), 201)
	if first.Status != "held" || first.Price != 6500 || !uuidPattern.MatchString(first.ID) || first.ExpiresAt.IsZero() || readMap().Seats[0].Status != "held" {
		t.Fatal("new hold is inconsistent")
	}
	if again := decode[hold](t, send(s[1], "POST", "/api/holds", key, body), 200); again != first {
		t.Fatal("idempotency mismatch between replicas")
	}
	expect(t, send(s[1], "POST", "/api/holds", key, `{"event_id":"neon","seat_id":"A2"}`), 409, "key_conflict")
	expect(t, send(s[1], "POST", "/api/holds", other, body), 409, "seat_taken")
	path := "/api/holds/" + first.ID
	expect(t, send(s[0], "GET", path, other, ""), 404, "hold_not_found")
	expect(t, send(s[0], "DELETE", path, other, ""), 404, "hold_not_found")
	expect(t, send(s[0], "POST", path+"/confirm", other, ""), 404, "hold_not_found")
	issued := decode[hold](t, send(s[1], "POST", path+"/confirm", key, ""), 200)
	if !uuidPattern.MatchString(issued.TicketID) || issued.Status != "sold" || readMap().Seats[0].Status != "sold" {
		t.Fatal("ticket was not issued")
	}
	if got := decode[hold](t, send(s[0], "POST", path+"/confirm", key, ""), 200); got != issued {
		t.Fatal("second ticket created")
	}
	if got := decode[hold](t, send(s[1], "GET", path, key, ""), 200); got != issued {
		t.Fatal("recovery failed")
	}
	expect(t, send(s[0], "DELETE", path, key, ""), 409, "already_sold")
	expect(t, send(s[0], "POST", "/api/holds", other, body), 409, "seat_taken")
	expect(t, send(s[0], "POST", "/api/lab/reset", "", ""), 204, "")
	if err := Migrate(t.Context(), s[1].db.pool); err != nil {
		t.Fatal(err)
	}
	w := send(s[0], "GET", "/api/tickets/"+issued.TicketID, "", "")
	if strings.Contains(w.Body.String(), first.ID) || strings.Contains(w.Body.String(), key) {
		t.Fatal("owner data in public response")
	}
	if got := decode[ticket](t, w, 200); got != (ticket{issued.TicketID, "neon", "A1", "sold", 6500}) {
		t.Fatal("ticket lost after redeployment")
	}
}

func TestIntegrationHeadKeepsHoldPayable(t *testing.T) {
	s := replicas(t)
	key := rand.Text()
	const body = `{"event_id":"neon","seat_id":"A1"}`
	first := decode[hold](t, send(s[0], "POST", "/api/holds", key, body), 201)
	path := "/api/holds/" + first.ID

	expect(t, send(s[1], "HEAD", path, key, ""), 200, "")
	if got := decode[hold](t, send(s[0], "GET", path, key, ""), 200); got != first || got.Status != "held" {
		t.Fatalf("HEAD changed the reservation: status=%s", got.Status)
	}
	issued := decode[hold](t, send(s[1], "POST", path+"/confirm", key, ""), 200)
	if issued.ID != first.ID || issued.Status != "sold" || !uuidPattern.MatchString(issued.TicketID) {
		t.Fatal("could not confirm the original hold after HEAD")
	}
}

func TestIntegrationExpiryAndRelease(t *testing.T) {
	s := replicas(t)
	key := rand.Text()
	const body = `{"event_id":"lab","seat_id":"C8"}`
	h := decode[hold](t, send(s[0], "POST", "/api/holds", key, body), 201)
	// Move the deadline in this isolated schema; no sleeps or system clock changes.
	if _, err := s[1].db.pool.Exec(t.Context(), "UPDATE holds SET expires_at=now()-interval '1 second' WHERE id=$1", h.ID); err != nil {
		t.Fatal(err)
	}
	path := "/api/holds/" + h.ID
	expect(t, send(s[1], "POST", path+"/confirm", key, ""), 409, "hold_expired")
	if expired := decode[hold](t, send(s[1], "GET", path, key, ""), 200); expired.Status != "expired" {
		t.Fatal("expired hold still active")
	}
	if a := decode[audit](t, send(s[0], "GET", "/api/lab/audit", "", ""), 200); a != (audit{Available: 96}) {
		t.Fatal("expired seat was not released")
	}
	other := rand.Text()
	newHold := decode[hold](t, send(s[0], "POST", "/api/holds", other, body), 201)
	if newHold.ID == h.ID {
		t.Fatal("replacement reused expired hold")
	}
	if got := decode[hold](t, send(s[1], "POST", "/api/holds", key, body), 200); got.ID != h.ID || got.Status != "expired" {
		t.Fatal("retry revived an expired hold")
	}
	path = "/api/holds/" + newHold.ID
	for _, replica := range s {
		expect(t, send(replica, "DELETE", path, other, ""), 204, "")
	}
	expect(t, send(s[1], "POST", path+"/confirm", other, ""), 409, "hold_released")
	expect(t, send(s[1], "POST", "/api/holds", rand.Text(), body), 201, "")
}

func TestIntegrationContention(t *testing.T) {
	s := replicas(t)
	const attempts = 1000
	const workers = 50
	const body = `{"event_id":"lab","seat_id":"A1"}`
	type attempt struct {
		buyer string
		reply *httptest.ResponseRecorder
	}
	results := make(chan attempt, attempts)
	barrier := make(chan struct{})
	var ready sync.WaitGroup
	ready.Add(workers)
	for i := range workers {
		go func() {
			ready.Done()
			<-barrier
			for j := i; j < attempts; j += workers {
				buyer := rand.Text()
				results <- attempt{buyer, send(s[i%2], "POST", "/api/holds", buyer, body)}
			}
		}()
	}
	ready.Wait()
	close(barrier)
	var winner hold
	var buyer string
	success, conflict := 0, 0
	for range attempts {
		a := <-results
		switch a.reply.Code {
		case 201:
			success++
			buyer = a.buyer
			if err := json.Unmarshal(a.reply.Body.Bytes(), &winner); err != nil {
				t.Error(err)
			}
		case 409:
			conflict++
			var f failure
			if json.Unmarshal(a.reply.Body.Bytes(), &f) != nil || f.Code != "seat_taken" {
				t.Error("wrong rejection reason")
			}
		default:
			t.Errorf("unexpected status %d", a.reply.Code)
		}
	}
	if success != 1 || conflict != attempts-1 {
		t.Fatalf("201=%d, 409=%d", success, conflict)
	}
	hash := sha256.Sum256([]byte(buyer))
	var count, matching int
	err := s[0].db.pool.QueryRow(t.Context(), `SELECT count(*),count(*) FILTER (WHERE id=$1 AND key_hash=$2 AND status='held') FROM holds WHERE event_id='lab' AND seat_id='A1'`, winner.ID, hash[:]).Scan(&count, &matching)
	if err != nil || count != 1 || matching != 1 {
		t.Fatalf("ledger mismatch: rows=%d matching=%d err=%v", count, matching, err)
	}
	t.Logf("two replicas, 50 workers, %d attempts, 201=%d, 409=%d, ledger rows=%d, owner matches", attempts, success, conflict, count)
	// Concurrent confirmations by the same owner must issue the same ticket.
	out := make(chan *httptest.ResponseRecorder, workers)
	for i := range workers {
		go func() { out <- send(s[i%2], "POST", "/api/holds/"+winner.ID+"/confirm", buyer, "") }()
	}
	var ticketID string
	for range workers {
		h := decode[hold](t, <-out, 200)
		if h.TicketID == "" || (ticketID != "" && h.TicketID != ticketID) {
			t.Fatal("ticket not idempotent")
		}
		ticketID = h.TicketID
	}
	if got := decode[audit](t, send(s[0], "GET", "/api/lab/audit", "", ""), 200); got != (audit{Sold: 1, Available: 95}) {
		t.Fatalf("audit: %+v", got)
	}
	expect(t, send(s[1], "POST", "/api/lab/reset", "", ""), 204, "")
	if got := decode[audit](t, send(s[0], "GET", "/api/lab/audit", "", ""), 200); got != (audit{Available: 96}) {
		t.Fatal("lab reset failed")
	}
}

func TestIntegrationMonitoring(t *testing.T) {
	s := replicas(t)
	s[1].opts.Candidate = true
	for i, api := range s {
		m := decode[seatMap](t, send(api, "GET", "/api/events/lab/seats", "", ""), 200)
		if len(m.Seats) != 96-i {
			t.Fatal("candidate mismatch")
		}
		api.sample(t.Context())
		report := send(api, "GET", "/metrics", "", "").Body.String()
		for _, line := range []string{
			"ticketdrop_db_up 1",
			`ticketdrop_seats{event="lab",status="free"} 96`,
			`ticketdrop_seat_map_completeness_ratio{event="neon"} 1`,
			`ticketdrop_seat_map_timestamp_seconds{event="lab"}`,
			fmt.Sprintf(`ticketdrop_seat_map_completeness_ratio{event="lab"} %g`, float64(96-i)/96),
		} {
			if !strings.Contains(report, line) {
				t.Errorf("missing sample %s", line)
			}
		}
	}
	// Simulate a failed connection without taking down PostgreSQL.
	s[0].db.pool.Close()
	s[0].sample(t.Context())
	expect(t, send(s[0], "GET", "/health", "", ""), 200, "")
	expect(t, send(s[0], "GET", "/ready", "", ""), 503, "database_unavailable")
	expect(t, send(s[0], "GET", "/api/events", "", ""), 503, "database_unavailable")
	if !strings.Contains(send(s[0], "GET", "/metrics", "", "").Body.String(), "ticketdrop_db_up 0") {
		t.Fatal("DB outage not reported")
	}
}

func TestIntegrationConcurrentReplayAndCancel(t *testing.T) {
	s := replicas(t)
	key := rand.Text()
	const body = `{"event_id":"neon","seat_id":"A1"}`
	// Two replicas receive the same purchase at once. Only one may create it.
	first := make(chan *httptest.ResponseRecorder, 1)
	go func() { first <- send(s[0], "POST", "/api/holds", key, body) }()
	a, b := send(s[1], "POST", "/api/holds", key, body), <-first
	if a.Code == 200 {
		a, b = b, a
	}
	h := decode[hold](t, a, 201)
	if got := decode[hold](t, b, 200); got != h {
		t.Fatal("different results for one key")
	}
	path := "/api/holds/" + h.ID
	expect(t, send(s[1], "POST", path+"/confirm", key, "{}"), 400, "unexpected_body")
	go func() { first <- send(s[0], "DELETE", path, key, "") }()
	paid, canceled := send(s[1], "POST", path+"/confirm", key, ""), <-first
	final := decode[hold](t, send(s[0], "GET", path, key, ""), 200)
	switch final.Status {
	case "sold":
		if got := decode[hold](t, paid, 200); got != final || got.TicketID == "" {
			t.Fatal("winning purchase lost")
		}
		expect(t, canceled, 409, "already_sold")
	case "released":
		expect(t, canceled, 204, "")
		expect(t, paid, 409, "hold_released")
	default:
		t.Fatalf("unexpected final status: %s", final.Status)
	}
}

func TestIntegrationMissingInventory(t *testing.T) {
	s := replicas(t)
	if _, err := s[0].db.pool.Exec(t.Context(), "DELETE FROM seats WHERE event_id='neon' AND seat_id='H12'"); err != nil {
		t.Fatal(err)
	}
	expect(t, send(s[1], "POST", "/api/holds", rand.Text(),
		`{"event_id":"neon","seat_id":"H12"}`), 503, "inventory_unavailable")
	expect(t, send(s[1], "GET", "/api/events/neon/seats", "", ""), 503, "inventory_unavailable")
	expect(t, send(s[0], "GET", "/api/events", "", ""), 503, "inventory_unavailable")
	expect(t, send(s[0], "GET", "/api/events/orbit/seats", "", ""), 200, "")
	if _, err := s[0].db.pool.Exec(t.Context(), "DELETE FROM seats WHERE event_id='neon'"); err != nil {
		t.Fatal(err)
	}
	expect(t, send(s[1], "GET", "/api/events", "", ""), 503, "inventory_unavailable")
}

func TestIntegrationLineupRollback(t *testing.T) {
	s := emptyReplicas(t)
	pool := s[0].db.pool
	ctx := t.Context()
	if _, err := pool.Exec(ctx, "CREATE TABLE ticketdrop_migrations (version integer PRIMARY KEY); INSERT INTO ticketdrop_migrations VALUES (1);"+inventorySQL+"DELETE FROM seats WHERE event_id='pulse'; DELETE FROM events WHERE id='pulse';"); err != nil {
		t.Fatal(err)
	}
	if err := Migrate(ctx, pool); err == nil {
		t.Fatal("migration accepted incomplete catalog")
	}
	var clean bool
	if err := pool.QueryRow(ctx, "SELECT name='ORBIT' AND NOT EXISTS (SELECT FROM ticketdrop_migrations WHERE version=2) FROM events WHERE id='orbit'").Scan(&clean); err != nil || !clean {
		t.Fatalf("name or migration marker changed after failure: %v", err)
	}
}
