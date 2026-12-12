-- Calendars, events, address books and contacts live in Stalwart (JMAP, and so CalDAV and CardDAV). These tables are
-- Mail's side of them: the ids that map to Stalwart's objects, the rights, the links to other apps' objects, and an
-- index of what Stalwart holds (rebuilt from it by `CalSync` on every read), so that a screen can query by time.
ALTER TABLE calendars ADD COLUMN jmap_account text, ADD COLUMN jmap_id text;
ALTER TABLE events ADD COLUMN jmap_account text, ADD COLUMN jmap_id text, ADD COLUMN jmap_updated timestamptz;
ALTER TABLE address_books ADD COLUMN jmap_account text, ADD COLUMN jmap_id text;
ALTER TABLE contacts ADD COLUMN jmap_account text, ADD COLUMN jmap_id text, ADD COLUMN jmap_updated timestamptz;
CREATE INDEX events_jmap ON events (jmap_account, jmap_id) WHERE jmap_id IS NOT NULL;
CREATE INDEX contacts_jmap ON contacts (jmap_account, jmap_id) WHERE jmap_id IS NOT NULL;
