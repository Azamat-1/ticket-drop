// A local feasibility check for the last-seat experiment, not a production API.
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const attempts, workers, rounds = 1000, 50, 5

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

type result struct {
	id, status int
	body       string
}

func main() {
	ignoreRows := flag.Bool("negative-control", false, "lab only: simulate a handler that ignores the number of reservations created")
	flag.Parse()
	if *ignoreRows {
		fmt.Println("NEGATIVE CONTROL: ignoring rows affected, failure expected")
	}
	if os.Getenv("PGHOST") != "127.0.0.1" || os.Getenv("PGDATABASE") != "seat_lab" {
		log.Fatal("Use ./run.sh with its disposable local database")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	db, err := pgxpool.New(ctx, "pool_max_conns=8 sslmode=disable")
	must(err)
	defer db.Close()
	var version string
	must(db.QueryRow(ctx, "SHOW server_version").Scan(&version))
	fmt.Printf("PostgreSQL %s, %d HTTP clients, 8 DB connections per pool, %d requests per round\n", version, workers, attempts)
	_, err = db.Exec(ctx, `CREATE TABLE reservations(event_id integer, seat text, buyer integer NOT NULL, PRIMARY KEY(event_id,seat))`)
	must(err)
	other, err := pgxpool.New(ctx, "pool_max_conns=8 sslmode=disable")
	must(err)
	defer other.Close()
	var active, peak atomic.Int64
	makeAPI := func(pool *pgxpool.Pool) *httptest.Server {
		mux := http.NewServeMux()
		mux.HandleFunc("POST /events/{event}/seats/A1", func(w http.ResponseWriter, r *http.Request) {
			n := active.Add(1)
			defer active.Add(-1)
			for p := peak.Load(); n > p; p = peak.Load() {
				if peak.CompareAndSwap(p, n) {
					break
				}
			}
			event, e1 := strconv.Atoi(r.PathValue("event"))
			buyer, e2 := strconv.Atoi(r.Header.Get("X-Buyer"))
			if e1 != nil || e2 != nil {
				w.WriteHeader(400)
				return
			}
			tag, err := pool.Exec(r.Context(), `INSERT INTO reservations(event_id,seat,buyer) VALUES ($1,'A1',$2)
        ON CONFLICT(event_id,seat) DO NOTHING`, event, buyer)
			switch {
			case err != nil:
				w.WriteHeader(http.StatusInternalServerError)
			case !*ignoreRows && tag.RowsAffected() == 0:
				w.WriteHeader(http.StatusConflict)
				fmt.Fprint(w, "seat_taken")
			default:
				w.WriteHeader(http.StatusCreated)
				fmt.Fprint(w, buyer)
			}
		})
		return httptest.NewServer(mux)
	}
	left, right := makeAPI(db), makeAPI(other)
	defer left.Close()
	defer right.Close()
	urls := []string{left.URL, right.URL}
	transport := &http.Transport{MaxIdleConnsPerHost: workers, MaxIdleConns: workers * 2}
	client := &http.Client{Transport: transport, Timeout: 10 * time.Second}
	defer client.CloseIdleConnections()
	fmt.Println("round  201  409  other  rows  winner_matches_db  peak_handlers")
	for run := 1; run <= rounds; run++ {
		peak.Store(0)
		out := make(chan result, attempts)
		start := make(chan struct{})
		var ready sync.WaitGroup
		ready.Add(workers)
		for i := 0; i < workers; i++ {
			go func() {
				url := fmt.Sprintf("%s/events/%d/seats/A1", urls[i%2], run)
				ready.Done()
				<-start
				for buyer := i + 1; buyer <= attempts; buyer += workers {
					req, err := http.NewRequestWithContext(ctx, "POST", url, nil)
					must(err)
					req.Header.Set("X-Buyer", strconv.Itoa(buyer))
					resp, err := client.Do(req)
					if err != nil {
						out <- result{buyer, 0, ""}
						continue
					}
					b, err := io.ReadAll(resp.Body)
					resp.Body.Close()
					if err != nil {
						out <- result{buyer, 0, ""}
						continue
					}
					out <- result{buyer, resp.StatusCode, string(b)}
				}
			}()
		}
		ready.Wait()
		close(start)
		success, conflict, otherCodes, winner := 0, 0, 0, 0
		for range attempts {
			r := <-out
			switch {
			case r.status == 201 && r.body == strconv.Itoa(r.id):
				success++
				winner = r.id
			case r.status == 409 && r.body == "seat_taken":
				conflict++
			default:
				otherCodes++
			}
		}
		var rows, actual int
		must(db.QueryRow(ctx, "SELECT count(*), coalesce(max(buyer),0) FROM reservations WHERE event_id=$1 AND seat='A1'", run).Scan(&rows, &actual))
		fmt.Printf("%5d %4d %4d %6d %5d %18t %14d\n", run, success, conflict, otherCodes, rows, success == 1 && rows == 1 && winner == actual, peak.Load())
		if success != 1 || conflict != attempts-1 || rows != 1 || winner != actual || peak.Load() < 2 {
			fmt.Println("FAIL: API confirmations and the reservation ledger must agree on exactly one buyer")
			os.Exit(1)
		}
	}
	fmt.Println("PASS")
}
