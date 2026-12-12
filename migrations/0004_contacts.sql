-- Address books and contacts. The directory book is the company's people as People announced them (read only),
-- the crm book is written by the CRM through `POST /api/contacts` with a `source`.
CREATE TABLE address_books (
  id         uuid PRIMARY KEY,
  name       text NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('personal', 'shared', 'directory', 'crm')),
  owner_id   text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX address_books_one_personal ON address_books (owner_id) WHERE kind = 'personal';
CREATE UNIQUE INDEX address_books_one_directory ON address_books (kind) WHERE kind = 'directory';
CREATE UNIQUE INDEX address_books_one_crm ON address_books (kind) WHERE kind = 'crm';

CREATE TABLE address_book_shares (
  address_book_id uuid NOT NULL REFERENCES address_books ON DELETE CASCADE,
  subject_type    text NOT NULL CHECK (subject_type IN ('user', 'team', 'organization')),
  subject_id      text NOT NULL,
  role            text NOT NULL CHECK (role IN ('reader', 'editor')),
  PRIMARY KEY (address_book_id, subject_type, subject_id)
);

CREATE TABLE contacts (
  id              uuid PRIMARY KEY,
  address_book_id uuid NOT NULL REFERENCES address_books ON DELETE CASCADE,
  name            text NOT NULL,
  emails          jsonb NOT NULL DEFAULT '[]',
  phones          jsonb NOT NULL DEFAULT '[]',
  organization    text,
  job_title       text,
  notes           text,
  source_app      text,
  source_urn      text,
  photo_url       text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX contacts_book ON contacts (address_book_id, lower(name));
CREATE UNIQUE INDEX contacts_source ON contacts (address_book_id, source_urn) WHERE source_urn IS NOT NULL;

CREATE TABLE contact_groups (
  id              uuid PRIMARY KEY,
  address_book_id uuid NOT NULL REFERENCES address_books ON DELETE CASCADE,
  name            text NOT NULL,
  UNIQUE (address_book_id, name)
);
CREATE TABLE contact_group_members (
  group_id   uuid NOT NULL REFERENCES contact_groups ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  PRIMARY KEY (group_id, contact_id)
);
