import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Db } from '@tunako/nest';
import type { AttendeeRow, EventRow } from '../calendar/calendar.service';
import { calendar as ics, vcard } from '../calendar/ics';
import { icsOf } from '../calendar/invitations';
import { Drive } from '../drive';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { bad, missing } from '../util';

/** A mailbox as one mbox file: every folder, one `From ` line before each message, the attachments inside the message. */
export async function buildMbox(store: MailStore, box: MailboxRow): Promise<Buffer> {
  const parts: Buffer[] = [];
  const ids = await store.queryIds(box.stalwart_id, {}, 0, 100_000);
  for (let i = 0; i < ids.length; i += 50) {
    for (const e of await store.emails(box.stalwart_id, ids.slice(i, i + 50), false)) {
      const raw = await store.rawMessage(box.stalwart_id, e.id);
      const text = raw
        .toString('latin1')
        .replace(/\r\n/g, '\n')
        .replace(/^(>*From )/gm, '>$1');
      const from = e.from?.[0]?.email ?? 'MAILER-DAEMON';
      parts.push(
        Buffer.from(
          `From ${from} ${new Date(e.receivedAt).toUTCString()}\n${text}${text.endsWith('\n') ? '' : '\n'}\n`,
          'latin1',
        ),
      );
    }
  }
  return Buffer.concat(parts);
}

interface ExportRow {
  id: string;
  format: 'mbox' | 'ics' | 'vcf';
  scope: Record<string, unknown>;
  status: 'running' | 'done' | 'failed';
  file_urn: string | null;
  link_expires_at: Date | null;
  created_at: Date;
  created_by: string;
  error: string | null;
}

/**
 * An admin's export of mailboxes (mbox), calendars (iCalendar) or contacts (vCard) to one Drive file with an external
 * link valid 7 days (P-116). The owner is not told; the journal records who, what scope and when.
 */
@Injectable()
export class Exports {
  private readonly log = new Logger('Exports');
  readonly running = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly store: MailStore,
    private readonly drive: Drive,
    private readonly boxes: Mailboxes,
  ) {}

  private view(r: ExportRow) {
    return {
      id: r.id,
      format: r.format,
      status: r.status,
      fileUrn: r.file_urn,
      linkExpiresAt: r.link_expires_at?.toISOString() ?? null,
      createdAt: r.created_at.toISOString(),
      ...(r.error ? { error: r.error } : {}),
    };
  }

  async start(adminId: string, auth: string, b: { format?: string; scope?: Record<string, unknown> }) {
    if (!['mbox', 'ics', 'vcf'].includes(b.format ?? '')) bad('format must be mbox, ics or vcf');
    const scope = b.scope ?? {};
    const given = ['all', 'mailboxId', 'userId'].filter((k) => scope[k] !== undefined && scope[k] !== false);
    if (given.length !== 1) bad('give exactly one scope: all, mailboxId or userId');
    if (scope.mailboxId && !(await this.boxes.byId(String(scope.mailboxId)))) bad('unknown mailbox');
    const id = randomUUID();
    const { rows } = await this.db.query<ExportRow>(
      'INSERT INTO exports (id, format, scope, created_by) VALUES ($1, $2, $3, $4) RETURNING *',
      [id, b.format, JSON.stringify(scope), adminId],
    );
    await this.boxes.journal(this.db, 'export.started', adminId, null, { format: b.format, scope });
    const job = this.run(id, auth, rows[0]).finally(() => this.running.delete(job));
    this.running.add(job);
    return this.view(rows[0]);
  }

  async get(id: string) {
    const r = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<ExportRow>('SELECT * FROM exports WHERE id = $1', [id])).rows[0]
      : undefined;
    return r ? this.view(r) : missing();
  }

  private async mailboxesOf(scope: Record<string, unknown>): Promise<MailboxRow[]> {
    if (scope.mailboxId) return [(await this.boxes.byId(String(scope.mailboxId))) as MailboxRow];
    if (scope.userId)
      return (await this.db.query<MailboxRow>('SELECT * FROM mailboxes WHERE user_id = $1', [scope.userId]))
        .rows;
    return (await this.db.query<MailboxRow>('SELECT * FROM mailboxes ORDER BY address')).rows;
  }

  async build(
    format: string,
    scope: Record<string, unknown>,
  ): Promise<{ bytes: Buffer; name: string; type: string }> {
    const day = new Date().toISOString().slice(0, 10);
    if (format === 'mbox') {
      const parts = [];
      for (const box of await this.mailboxesOf(scope)) parts.push(await buildMbox(this.store, box));
      return { bytes: Buffer.concat(parts), name: `export-mail-${day}.mbox`, type: 'application/mbox' };
    }
    const owner = scope.userId ? String(scope.userId) : null;
    if (format === 'ics') {
      const { rows } = await this.db.query<EventRow>(
        `SELECT e.* FROM events e JOIN calendars c ON c.id = e.calendar_id WHERE e.kind IN ('event', 'booking') AND ($1::text IS NULL OR c.owner_id = $1) ORDER BY e.created_at`,
        [owner],
      );
      const events = [];
      for (const e of rows)
        events.push(
          icsOf(
            e,
            (await this.db.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [e.id]))
              .rows,
          ),
        );
      return {
        bytes: Buffer.from(ics(events)),
        name: `export-calendriers-${day}.ics`,
        type: 'text/calendar',
      };
    }
    const { rows } = await this.db.query<{
      name: string;
      emails: Array<{ address: string; label?: string }>;
      phones: Array<{ number: string; label?: string }>;
      organization: string | null;
      job_title: string | null;
      notes: string | null;
    }>(
      `SELECT c.* FROM contacts c JOIN address_books b ON b.id = c.address_book_id WHERE b.kind IN ('personal', 'shared') AND ($1::text IS NULL OR b.owner_id = $1) ORDER BY lower(c.name)`,
      [owner],
    );
    return {
      bytes: Buffer.from(
        rows
          .map((c) =>
            vcard({
              name: c.name,
              emails: c.emails,
              phones: c.phones,
              organization: c.organization,
              jobTitle: c.job_title,
              notes: c.notes,
            }),
          )
          .join(''),
      ),
      name: `export-contacts-${day}.vcf`,
      type: 'text/vcard',
    };
  }

  private async run(id: string, auth: string, row: ExportRow): Promise<void> {
    try {
      const file = await this.build(row.format, row.scope);
      const space = await this.drive.personalSpace(auth);
      const folder = await this.drive.ensureFolder(auth, space.id, 'Exports Mail');
      const up = await this.drive.upload(auth, folder.id, file.name, file.type, file.bytes);
      const expires = new Date(Date.now() + 7 * 86_400_000);
      await this.drive.externalLink(auth, up.id, expires.toISOString());
      await this.db.query(
        "UPDATE exports SET status = 'done', file_urn = $2, link_expires_at = $3 WHERE id = $1",
        [id, up.urn, expires],
      );
    } catch (err) {
      this.log.warn(`export ${id} failed: ${(err as Error).message}`);
      await this.db.query("UPDATE exports SET status = 'failed', error = $2 WHERE id = $1", [
        id,
        (err as Error).message.slice(0, 300),
      ]);
    }
  }
}
