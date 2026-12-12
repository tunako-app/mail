CREATE TABLE booking_pages (
  id                    uuid PRIMARY KEY,
  host_id               text NOT NULL,
  name                  text NOT NULL,
  slug                  text NOT NULL UNIQUE,
  description           text,
  duration_minutes      integer NOT NULL,
  buffer_minutes        integer NOT NULL DEFAULT 0,
  max_per_day           integer,
  min_notice_hours      integer NOT NULL DEFAULT 24,
  cancel_until_hours    integer NOT NULL DEFAULT 24,
  allow_client_changes  boolean NOT NULL DEFAULT true,
  windows               jsonb NOT NULL DEFAULT '[]',
  timezone              text NOT NULL DEFAULT 'Europe/Paris',
  calendar_id           uuid REFERENCES calendars ON DELETE SET NULL,
  create_crm_contact    boolean NOT NULL DEFAULT false,
  with_call             boolean NOT NULL DEFAULT false,
  published             boolean NOT NULL DEFAULT false,
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bookings (
  id         uuid PRIMARY KEY,
  page_id    uuid NOT NULL REFERENCES booking_pages ON DELETE CASCADE,
  event_id   uuid REFERENCES events ON DELETE SET NULL,
  start_at   timestamptz NOT NULL,
  end_at     timestamptz NOT NULL,
  guest_name text NOT NULL,
  guest_email text NOT NULL,
  note       text,
  -- `moved` is a booking that is still held, at a slot it was moved to by the client.
  status     text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled', 'moved')),
  token      text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bookings_page ON bookings (page_id, start_at);
-- Two clients can never hold the same slot of a page: the database says no to the second one.
CREATE UNIQUE INDEX bookings_slot ON bookings (page_id, start_at) WHERE status IN ('booked', 'moved');
