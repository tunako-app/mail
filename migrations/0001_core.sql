-- Mailboxes, addresses, drafts, sending limits and what a person sets for themselves. Calendars, contacts and
-- booking pages are in the next files. Messages are NOT here: they live in Stalwart and are read through JMAP.

CREATE TABLE settings (
  key   text PRIMARY KEY,
  value jsonb NOT NULL
);

-- A domain mail is enabled on. ID owns the list of domains; this is Mail's side of it.
CREATE TABLE domains (
  name         text PRIMARY KEY,
  mail_enabled boolean NOT NULL DEFAULT false,
  is_primary   boolean NOT NULL DEFAULT false,
  stalwart_id  text,
  zone         text NOT NULL DEFAULT '',
  dns          jsonb NOT NULL DEFAULT '[]',
  checked_at   timestamptz
);
CREATE UNIQUE INDEX domains_one_primary ON domains (is_primary) WHERE is_primary;

CREATE TABLE mailboxes (
  id           uuid PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('personal', 'shared')),
  name         text NOT NULL,
  local_part   text NOT NULL,
  domain       text NOT NULL,
  address      text NOT NULL UNIQUE,
  user_id      text UNIQUE,                 -- the owner of a personal mailbox, null until ID has made the account
  employee_urn text UNIQUE,
  stalwart_id  text NOT NULL,               -- the account in the mail server
  quota_bytes  bigint,                      -- null: the default of the settings
  state        text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'departed')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- Who runs and who uses a shared mailbox (a user or an ID group). The same facts are OpenFGA tuples.
CREATE TABLE mailbox_members (
  mailbox_id   uuid NOT NULL REFERENCES mailboxes ON DELETE CASCADE,
  subject_type text NOT NULL CHECK (subject_type IN ('user', 'team')),
  subject_id   text NOT NULL,
  role         text NOT NULL CHECK (role IN ('manager', 'member')),
  PRIMARY KEY (mailbox_id, subject_type, subject_id)
);

-- An address a person can send from: the mailbox's own, its aliases.
CREATE TABLE identities (
  id             uuid PRIMARY KEY,
  mailbox_id     uuid NOT NULL REFERENCES mailboxes ON DELETE CASCADE,
  address        text NOT NULL UNIQUE,
  name           text NOT NULL DEFAULT '',
  signature_html text NOT NULL DEFAULT '',
  jmap_id        text,
  is_primary     boolean NOT NULL DEFAULT false
);

-- An address that is not a mailbox: an alias of one box, or a list with several recipients.
CREATE TABLE aliases (
  id                 uuid PRIMARY KEY,
  address            text NOT NULL UNIQUE,
  kind               text NOT NULL CHECK (kind IN ('alias', 'list')),
  target_mailbox_ids uuid[] NOT NULL DEFAULT '{}',
  member_user_ids    text[] NOT NULL DEFAULT '{}',
  team_id            text,
  accept_external    boolean NOT NULL DEFAULT false,
  stalwart_id        text,                  -- the list in the mail server
  stalwart_kind      text NOT NULL DEFAULT 'list' CHECK (stalwart_kind IN ('account', 'list'))
);

-- What People tells Mail about teams: names and members, to keep the lists and the team calendars.
CREATE TABLE teams (
  id   text PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE team_members (
  team_id text NOT NULL,
  user_id text NOT NULL,
  PRIMARY KEY (team_id, user_id)
);

CREATE TABLE user_settings (
  user_id             text PRIMARY KEY,
  default_identity_id uuid,
  view                text NOT NULL DEFAULT 'threads',
  external_images     text NOT NULL DEFAULT 'ask',
  language            text,
  auto_reply          jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE rules (
  id                uuid PRIMARY KEY,
  user_id           text NOT NULL,
  name              text NOT NULL,
  enabled           boolean NOT NULL DEFAULT true,
  conditions        jsonb NOT NULL,
  actions           jsonb NOT NULL,
  position          integer NOT NULL,
  external_redirect boolean NOT NULL DEFAULT false
);
CREATE INDEX rules_user ON rules (user_id, position);

CREATE TABLE app_passwords (
  id           uuid PRIMARY KEY,
  user_id      text NOT NULL,
  name         text NOT NULL,
  stalwart_id  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);

CREATE TABLE drafts (
  id          uuid PRIMARY KEY,
  author_id   text NOT NULL,
  identity_id uuid NOT NULL REFERENCES identities ON DELETE CASCADE,
  in_reply_to text,
  to_addrs    jsonb NOT NULL DEFAULT '[]',
  cc_addrs    jsonb NOT NULL DEFAULT '[]',
  bcc_addrs   jsonb NOT NULL DEFAULT '[]',
  subject     text NOT NULL DEFAULT '',
  body_html   text NOT NULL DEFAULT '',
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE draft_attachments (
  id          uuid PRIMARY KEY,
  draft_id    uuid NOT NULL REFERENCES drafts ON DELETE CASCADE,
  file_urn    text NOT NULL,
  name        text NOT NULL,
  size        bigint NOT NULL,
  mode        text NOT NULL CHECK (mode IN ('link', 'copy')),
  auto_linked boolean NOT NULL DEFAULT false
);

-- Human-pace sending: one row per message sent by a person, the window is read from here.
CREATE TABLE sent_log (
  user_id text NOT NULL,
  at      timestamptz NOT NULL
);
CREATE INDEX sent_log_user ON sent_log (user_id, at DESC);

CREATE TABLE send_suspensions (
  user_id text PRIMARY KEY,
  since   timestamptz NOT NULL DEFAULT now(),
  reason  text NOT NULL
);

-- The automatic mail of the other apps: queued here, sent at the pace of the settings.
CREATE TABLE transactional (
  id              uuid PRIMARY KEY,
  client_id       text NOT NULL,
  idempotency_key text NOT NULL,
  from_address    text NOT NULL,
  payload         jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  queued_at       timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz,
  message_id      text,
  error           text,
  UNIQUE (client_id, idempotency_key)
);
CREATE INDEX transactional_waiting ON transactional (queued_at) WHERE status = 'queued';

CREATE TABLE audit (
  id       uuid PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  type     text NOT NULL,
  actor_id text NOT NULL,
  subject  text,
  detail   jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX audit_at ON audit (at DESC);

-- A thread is not an OpenFGA object until another app cites it.
CREATE TABLE citable_threads (
  mailbox_id uuid NOT NULL REFERENCES mailboxes ON DELETE CASCADE,
  thread_id  text NOT NULL,
  PRIMARY KEY (mailbox_id, thread_id)
);

-- Received attachments copied to Drive: the message keeps the link.
CREATE TABLE received_attachments (
  mailbox_id uuid NOT NULL REFERENCES mailboxes ON DELETE CASCADE,
  email_id   text NOT NULL,
  blob_id    text NOT NULL,
  name       text NOT NULL,
  size       bigint NOT NULL,
  mime       text NOT NULL,
  status     text NOT NULL CHECK (status IN ('saving', 'saved', 'blocked', 'failed')),
  file_urn   text,
  PRIMARY KEY (mailbox_id, email_id, blob_id)
);

-- Kept after the mailbox is archived or deleted, so there is a record of it: no foreign key on the mailbox.
CREATE TABLE departures (
  user_id        text PRIMARY KEY,
  mailbox_id     uuid NOT NULL,
  departed_on    date NOT NULL,
  redirect_to    text NOT NULL,
  redirect_until date NOT NULL,
  then_do        text NOT NULL CHECK (then_do IN ('archive', 'delete')),
  applied        boolean NOT NULL DEFAULT false,   -- the redirect is in place
  state          text NOT NULL DEFAULT 'redirecting' CHECK (state IN ('redirecting', 'archived', 'deleted')),
  archive_file_urn text
);
