// Package booking serves the shared PostgreSQL inventory of Ticket Drop.
package booking

import (
	"context"
	_ "embed"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed 001_inventory.sql
var inventorySQL string

//go:embed 002_lineup.sql
var lineupSQL string

// Migrate serializes startup across replicas. Append new steps in version order.
// Each marker is committed atomically with the change it records.
func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(792512, 1)"); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "CREATE TABLE IF NOT EXISTS ticketdrop_migrations (version integer PRIMARY KEY)"); err != nil {
			return err
		}
		for i, migration := range []string{inventorySQL, lineupSQL} {
			tag, err := tx.Exec(ctx, "INSERT INTO ticketdrop_migrations VALUES ($1) ON CONFLICT DO NOTHING", i+1)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				continue
			}
			if _, err := tx.Exec(ctx, migration); err != nil {
				return err
			}
		}
		return nil
	})
}

type hold struct {
	ID        string    `json:"id"`
	EventID   string    `json:"event_id"`
	SeatID    string    `json:"seat_id"`
	Status    string    `json:"status"`
	ExpiresAt time.Time `json:"expires_at"`
	Price     int       `json:"price"`
	TicketID  string    `json:"ticket_id,omitempty"`
}

type ticket struct {
	TicketID string `json:"ticket_id"`
	EventID  string `json:"event_id"`
	SeatID   string `json:"seat_id"`
	Status   string `json:"status"`
	Price    int    `json:"price"`
}

var (
	errTaken       = errors.New("seat_taken")
	errKey         = errors.New("key_conflict")
	errExpired     = errors.New("hold_expired")
	errReleased    = errors.New("hold_released")
	errSold        = errors.New("already_sold")
	errMissingSeat = errors.New("missing inventory row")
)

const holdFields = `id, event_id, seat_id,
	CASE WHEN status='held' AND expires_at <= clock_timestamp() THEN 'expired' ELSE status END,
	expires_at, price, COALESCE(ticket_id::text, '')`

func readHold(row pgx.Row) (hold, error) {
	var h hold
	err := row.Scan(&h.ID, &h.EventID, &h.SeatID, &h.Status, &h.ExpiresAt, &h.Price, &h.TicketID)
	h.ExpiresAt = h.ExpiresAt.UTC()
	return h, err
}

type store struct {
	pool *pgxpool.Pool
	ttl  time.Duration
	lab  bool
}

type selection struct {
	EventID string `json:"event_id"`
	SeatID  string `json:"seat_id"`
}

func (s store) reserve(ctx context.Context, sel selection, hash []byte) (hold, bool, error) {
	var result hold
	var created bool
	err := pgx.BeginTxFunc(ctx, s.pool, pgx.TxOptions{IsoLevel: pgx.ReadCommitted}, func(tx pgx.Tx) error {
		// Expiry is lazy. No scheduled job or replica-local timer is required.
		_, err := tx.Exec(ctx, `UPDATE holds SET status='expired'
			WHERE event_id=$1 AND seat_id=$2 AND status='held' AND expires_at <= clock_timestamp()`,
			sel.EventID, sel.SeatID)
		if err != nil {
			return err
		}

		// A successful statement may still insert zero rows. Only RETURNING
		// establishes that this buyer actually won the seat.
		result, err = readHold(tx.QueryRow(ctx, `WITH inserted AS (
			INSERT INTO holds(event_id,seat_id,key_hash,status,expires_at)
			SELECT event_id,seat_id,$3,'held',clock_timestamp() + $4 * interval '1 second'
			FROM seats WHERE event_id=$1 AND seat_id=$2
			ON CONFLICT DO NOTHING RETURNING *
		) SELECT `+holdFields+` FROM inserted JOIN seats USING(event_id,seat_id)`,
			sel.EventID, sel.SeatID, hash, s.ttl.Seconds()))
		if err == nil {
			created = true
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}

		// A separate READ COMMITTED statement sees a competing transaction that
		// committed while our insert was waiting for the unique index.
		// As in get, wait for any subsequent payment before reporting expiry.
		result, err = readHold(tx.QueryRow(ctx, `SELECT `+holdFields+`
			FROM holds JOIN seats USING(event_id,seat_id) WHERE key_hash=$1 FOR SHARE OF holds`, hash))
		if errors.Is(err, pgx.ErrNoRows) {
			// A miss may mean a missing inventory row, not a competing buyer.
			var exists bool
			if err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM seats WHERE event_id=$1 AND seat_id=$2)",
				sel.EventID, sel.SeatID).Scan(&exists); err != nil {
				return err
			}
			if !exists {
				return errMissingSeat
			}
			return errTaken
		}
		if err != nil {
			return err
		}
		if result.EventID != sel.EventID || result.SeatID != sel.SeatID {
			return errKey
		}
		return nil
	})
	return result, created, err
}

func (s store) get(ctx context.Context, id string, hash []byte) (hold, error) {
	// A plain snapshot can show an expired hold while a sale is committing.
	// The browser discards its recovery key on expiry, so wait for the writer.
	return readHold(s.pool.QueryRow(ctx, `SELECT `+holdFields+`
		FROM holds JOIN seats USING(event_id,seat_id) WHERE id=$1 AND key_hash=$2 AND (event_id<>'lab' OR $3)
		FOR SHARE OF holds`, id, hash, s.lab))
}

// Lock before checking the deadline. A reader can delay an UPDATE without
// changing the row, in which case PostgreSQL need not recheck its predicates.
// Only the winner can create a ticket, and retries recover the same ticket.
func (s store) finish(ctx context.Context, id string, hash []byte, confirm bool) (hold, error) {
	next := "released"
	if confirm {
		next = "sold"
	}
	h, err := readHold(s.pool.QueryRow(ctx, `WITH locked AS MATERIALIZED (
		SELECT id,expires_at FROM holds
		WHERE id=$1 AND key_hash=$2 AND status='held' AND (event_id<>'lab' OR $4)
		FOR UPDATE
	), changed AS (
		UPDATE holds h SET status=$3, ticket_id=CASE WHEN $3='sold' THEN gen_random_uuid() END
		FROM locked WHERE h.id=locked.id AND locked.expires_at > clock_timestamp()
		RETURNING h.*
	) SELECT `+holdFields+` FROM changed JOIN seats USING(event_id,seat_id)`, id, hash, next, s.lab))
	if !errors.Is(err, pgx.ErrNoRows) {
		return h, err
	}
	h, err = s.get(ctx, id, hash)
	if err != nil || h.Status == next {
		return h, err
	}
	switch h.Status {
	case "released":
		return h, errReleased
	case "sold":
		return h, errSold
	default:
		return h, errExpired
	}
}

func (s store) verify(ctx context.Context, id string) (ticket, error) {
	var t ticket
	err := s.pool.QueryRow(ctx, `SELECT ticket_id,event_id,seat_id,status,price
		FROM holds JOIN seats USING(event_id,seat_id) WHERE ticket_id=$1 AND status='sold' AND (event_id<>'lab' OR $2)`, id, s.lab).
		Scan(&t.TicketID, &t.EventID, &t.SeatID, &t.Status, &t.Price)
	return t, err
}
