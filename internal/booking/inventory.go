package booking

import (
	"context"
	"time"
)

const seatsPerEvent = 8 * 12

var eventIDs = [...]string{"neon", "orbit", "pulse", "lab"}

type seat struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Price  int    `json:"price"`
}

type event struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Available int    `json:"available"`
	Total     int    `json:"total"`
}

type seatMap struct {
	EventID   string    `json:"event_id"`
	Seats     []seat    `json:"seats"`
	UpdatedAt time.Time `json:"updated_at"`
}

type inventory struct {
	event  event
	layout seatMap
	held   int
}

// A single statement gives the list, map and monitoring queries the same
// definition of availability, with one database timestamp for every row.
func (s store) inventory(ctx context.Context, filter string) (map[string]*inventory, error) {
	rows, err := s.pool.Query(ctx, `SELECT e.id, e.name, s.seat_id, s.price, COALESCE(h.status,'free'), statement_timestamp()
		FROM events e JOIN seats s ON s.event_id=e.id
		LEFT JOIN holds h ON h.event_id=s.event_id AND h.seat_id=s.seat_id
			AND (h.status='sold' OR (h.status='held' AND h.expires_at > statement_timestamp()))
		WHERE ($1='' OR e.id=$1) ORDER BY e.id, left(s.seat_id,1), substr(s.seat_id,2)::int`, filter)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	data := make(map[string]*inventory)
	for rows.Next() {
		var id, name string
		var st seat
		var at time.Time
		if err := rows.Scan(&id, &name, &st.ID, &st.Price, &st.Status, &at); err != nil {
			return nil, err
		}
		v := data[id]
		if v == nil {
			v = &inventory{
				event:  event{ID: id, Name: name},
				layout: seatMap{EventID: id, UpdatedAt: at.UTC(), Seats: make([]seat, 0, seatsPerEvent)},
			}
			data[id] = v
		}
		v.layout.Seats = append(v.layout.Seats, st)
		v.event.Total++
		switch st.Status {
		case "free":
			v.event.Available++
		case "held":
			v.held++
		}
	}
	return data, rows.Err()
}

type audit struct {
	Sold       int `json:"sold"`
	Held       int `json:"held"`
	Duplicates int `json:"duplicates"`
	Available  int `json:"available"`
}

// Audit deliberately reads the ledger directly, independently of the map.
func (s store) audit(ctx context.Context) (audit, error) {
	var a audit
	err := s.pool.QueryRow(ctx, `SELECT count(*) FILTER (WHERE status='sold'),
		count(*) FILTER (WHERE status='held'), count(*)-count(DISTINCT seat_id),
		(SELECT count(*) FROM seats WHERE event_id='lab')-count(DISTINCT seat_id)
		FROM holds WHERE event_id='lab'
			AND (status='sold' OR (status='held' AND expires_at > statement_timestamp()))`).
		Scan(&a.Sold, &a.Held, &a.Duplicates, &a.Available)
	return a, err
}
