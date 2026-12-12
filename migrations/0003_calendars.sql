-- Calendars and events. Mail keeps them itself (the people-made ones, and the two Mail writes from other apps:
-- "Mes tâches" and the teams' "Absences"). Rights are OpenFGA tuples; the shares are kept here to be listed.
CREATE TABLE calendars (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('personal', 'team', 'company', 'tasks', 'absences')),
  color      text,
  owner_id   text,
  team_id    text,
  read_only  boolean NOT NULL DEFAULT false,
  system     boolean NOT NULL DEFAULT false,   -- the one a person is given: it cannot be deleted
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX calendars_one_personal ON calendars (owner_id) WHERE system AND kind = 'personal';
CREATE UNIQUE INDEX calendars_one_tasks ON calendars (owner_id) WHERE kind = 'tasks';
CREATE UNIQUE INDEX calendars_one_absences ON calendars (team_id) WHERE kind = 'absences';

CREATE TABLE calendar_shares (
  calendar_id  uuid NOT NULL REFERENCES calendars ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'team', 'organization')),
  subject_id   text NOT NULL,
  role         text NOT NULL CHECK (role IN ('reader', 'editor')),
  PRIMARY KEY (calendar_id, subject_type, subject_id)
);

-- A timed event has start_at/end_at, an all-day one has start_date/end_date (end exclusive, as in iCalendar).
CREATE TABLE events (
  id           uuid PRIMARY KEY,
  calendar_id  uuid NOT NULL REFERENCES calendars ON DELETE CASCADE,
  uid          text NOT NULL UNIQUE,
  title        text NOT NULL,
  description  text,
  location     text,
  all_day      boolean NOT NULL DEFAULT false,
  start_at     timestamptz,
  end_at       timestamptz,
  start_date   date,
  end_date     date,
  timezone     text,
  recurrence   jsonb,
  kind         text NOT NULL DEFAULT 'event' CHECK (kind IN ('event', 'booking', 'task-due', 'absence')),
  organizer_id text,
  reminders    integer[] NOT NULL DEFAULT '{}',
  call_urn     text,
  call_url     text,
  source_urn   text,
  cancelled    boolean NOT NULL DEFAULT false,
  done         boolean NOT NULL DEFAULT false,
  sequence     integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((all_day AND start_date IS NOT NULL AND end_date IS NOT NULL) OR (NOT all_day AND start_at IS NOT NULL AND end_at IS NOT NULL))
);
CREATE INDEX events_calendar ON events (calendar_id, start_at);
CREATE INDEX events_source ON events (source_urn) WHERE source_urn IS NOT NULL;

CREATE TABLE event_attendees (
  event_id  uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  email     text NOT NULL,
  user_id   text,
  name      text,
  response  text NOT NULL DEFAULT 'needs-action' CHECK (response IN ('needs-action', 'accepted', 'declined', 'tentative')),
  organizer boolean NOT NULL DEFAULT false,
  optional  boolean NOT NULL DEFAULT false,
  PRIMARY KEY (event_id, email)
);
CREATE INDEX event_attendees_user ON event_attendees (user_id) WHERE user_id IS NOT NULL;

CREATE TABLE event_links (
  id       uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
  urn      text NOT NULL,
  rel      text NOT NULL CHECK (rel IN ('attachment', 'notes', 'other')),
  title    text,
  UNIQUE (event_id, urn)
);
