-- Long jobs an admin starts: a migration from Exchange Online, an export to Drive.
CREATE TABLE migrations (
  id               uuid PRIMARY KEY,
  source           text NOT NULL,
  tenant_id        text NOT NULL,
  client_id        text NOT NULL,
  vault_secret_urn text NOT NULL,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE migration_mailboxes (
  migration_id uuid NOT NULL REFERENCES migrations ON DELETE CASCADE,
  user_id      text NOT NULL,
  status       text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'running', 'done', 'error')),
  copied       integer NOT NULL DEFAULT 0,
  total        integer NOT NULL DEFAULT 0,
  parts        text[] NOT NULL DEFAULT '{}',
  resume_token text,                   -- where the last pass stopped, so a retry resumes from the last message copied
  error        text,
  PRIMARY KEY (migration_id, user_id)
);

CREATE TABLE exports (
  id              uuid PRIMARY KEY,
  format          text NOT NULL CHECK (format IN ('mbox', 'ics', 'vcf')),
  scope           jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  file_urn        text,
  link_expires_at timestamptz,
  error           text,
  created_by      text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE mailboxes ADD COLUMN quota_alerted_at timestamptz;

-- What a migration already copied, by the id the source gave it: a retry starts after the last one.
CREATE TABLE migration_copied (
  migration_id uuid NOT NULL REFERENCES migrations ON DELETE CASCADE,
  user_id      text NOT NULL,
  source_id    text NOT NULL,
  PRIMARY KEY (migration_id, user_id, source_id)
);
