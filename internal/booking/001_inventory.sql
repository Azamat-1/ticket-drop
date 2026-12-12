CREATE TABLE events (
    id text PRIMARY KEY,
    name text NOT NULL
);

CREATE TABLE seats (
    event_id text NOT NULL REFERENCES events(id),
    seat_id text NOT NULL CHECK (seat_id ~ '^[A-H]([1-9]|1[0-2])$'),
    price integer NOT NULL CHECK (price > 0),
    PRIMARY KEY (event_id, seat_id)
);

CREATE TABLE holds (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id text NOT NULL,
    seat_id text NOT NULL,
    key_hash bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
    status text NOT NULL CHECK (status IN ('held','sold','expired','released')),
    expires_at timestamptz NOT NULL,
    ticket_id uuid UNIQUE,
    FOREIGN KEY (event_id, seat_id) REFERENCES seats(event_id, seat_id),
    CHECK ((status = 'sold') = (ticket_id IS NOT NULL))
);

-- A new attempt retires an expired hold before insertion. History stays
-- addressable by its original key, including after a successful re-sale.
CREATE UNIQUE INDEX one_active_hold ON holds (event_id, seat_id)
    WHERE status IN ('held', 'sold');

INSERT INTO events (id,name) VALUES
    ('neon','NEON TIDE'), ('orbit','ORBIT'), ('pulse','PULSE'), ('lab','LAB');

INSERT INTO seats (event_id,seat_id,price)
SELECT id, chr(row_no) || seat_no,
       CASE WHEN row_no <= ascii('B') THEN 6500
            WHEN row_no <= ascii('E') THEN 4500 ELSE 3000 END
FROM events
CROSS JOIN generate_series(ascii('A'),ascii('H')) AS row_no
CROSS JOIN generate_series(1,12) AS seat_no;
