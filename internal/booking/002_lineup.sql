-- Event IDs are part of existing reservations and QR tickets.
DO $$
BEGIN
    UPDATE events SET name = 'ELDEN RING' WHERE id = 'orbit';
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing event orbit'; END IF;
    UPDATE events SET name = 'LADY GAGA' WHERE id = 'pulse';
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing event pulse'; END IF;
END $$;
