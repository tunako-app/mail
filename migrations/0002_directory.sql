-- The people of the organization as People told Mail: names for the cards, the company address book (MAIL-040),
-- the autocomplete. Mirrored from `people.employee.*` and `id.user.created`; Mail never asks People for them.
CREATE TABLE directory (
  employee_urn text PRIMARY KEY,
  user_id      text UNIQUE,
  name         text NOT NULL,
  email        text,
  job_title    text NOT NULL DEFAULT '',
  team_ids     text[] NOT NULL DEFAULT '{}',
  manager_id   text,                          -- the manager's employee id (People's), for the departure redirect
  employee_id  text,                          -- People's own id of this record
  active       boolean NOT NULL DEFAULT true
);
CREATE INDEX directory_name ON directory (lower(name));
