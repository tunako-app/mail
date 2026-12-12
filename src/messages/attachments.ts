import { Injectable, Logger } from '@nestjs/common';
import { Db, Fga } from '@tunako/nest';
import { Drive } from '../drive';
import type { MailboxRow } from '../mailboxes.service';
import { type JEmail, MailStore } from './mail-store';

export interface AttachmentRow {
  email_id: string;
  blob_id: string;
  name: string;
  size: string;
  mime: string;
  status: 'saving' | 'saved' | 'blocked' | 'failed';
  file_urn: string | null;
}

const safe = (s: string) => s.replace(/[\\/]+/g, '_').trim() || 'inconnu';

/**
 * What arrives as an attachment is kept in Drive, in `Mail / <sender>` under the person who opens it, and the
 * message keeps the link (T-056, C-073). Done when the message is first opened, with the reader's own token, and
 * by a sweep when a service token is configured. Until it is done the attachment shows `saving`; if Drive says
 * no it shows `failed` and the next opening tries again. A shared mailbox's folder is made readable by the
 * mailbox's viewers.
 */
@Injectable()
export class Attachments {
  private readonly log = new Logger('Attachments');
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly drive: Drive,
    private readonly store: MailStore,
    private readonly fga: Fga,
  ) {}

  async rows(mailboxId: string, emailIds: string[]): Promise<Map<string, AttachmentRow[]>> {
    if (emailIds.length === 0) return new Map();
    const { rows } = await this.db.query<AttachmentRow>(
      'SELECT email_id, blob_id, name, size, mime, status, file_urn FROM received_attachments WHERE mailbox_id = $1 AND email_id = ANY($2)',
      [mailboxId, emailIds],
    );
    const out = new Map<string, AttachmentRow[]>();
    for (const r of rows) out.set(r.email_id, [...(out.get(r.email_id) ?? []), r]);
    return out;
  }

  /** Notes the attachments of these emails and, with a token, saves the ones not saved yet. */
  async ensure(
    auth: string | null,
    box: MailboxRow,
    emails: JEmail[],
    ownAddresses: Set<string>,
  ): Promise<void> {
    for (const e of emails) {
      const incoming = (e.attachments ?? []).filter((a) => a.blobId);
      const from = e.from?.[0]?.email?.toLowerCase() ?? '';
      if (incoming.length === 0 || ownAddresses.has(from)) continue;
      for (const a of incoming)
        await this.db.query(
          `INSERT INTO received_attachments (mailbox_id, email_id, blob_id, name, size, mime, status) VALUES ($1, $2, $3, $4, $5, $6, 'saving')
           ON CONFLICT DO NOTHING`,
          [box.id, e.id, a.blobId, a.name ?? 'fichier', a.size, a.type],
        );
      if (!auth) continue;
      const key = `${box.id}:${e.id}`;
      if (!this.inflight.has(key)) {
        const job = this.save(auth, box, e.id, from).finally(() => this.inflight.delete(key));
        this.inflight.set(key, job);
      }
      await this.inflight.get(key);
    }
  }

  private async save(auth: string, box: MailboxRow, emailId: string, sender: string): Promise<void> {
    const { rows } = await this.db.query<AttachmentRow>(
      "SELECT email_id, blob_id, name, size, mime, status, file_urn FROM received_attachments WHERE mailbox_id = $1 AND email_id = $2 AND status IN ('saving', 'failed')",
      [box.id, emailId],
    );
    if (rows.length === 0) return;
    try {
      const space = await this.drive.personalSpace(auth);
      const mail = await this.drive.ensureFolder(auth, space.id, 'Mail');
      const folder = await this.drive.ensureFolder(auth, mail.id, safe(sender));
      if (box.kind === 'shared')
        await this.fga.write([
          { user: `mailbox:${box.id}#viewer`, relation: 'reader', object: `folder:${folder.id}` },
        ]);
      for (const r of rows) {
        try {
          const bytes = await this.store.blob(box.stalwart_id, r.blob_id, r.name);
          const file = await this.drive.upload(auth, folder.id, r.name, r.mime, bytes);
          await this.mark(box.id, emailId, r.blob_id, 'saved', file.urn);
        } catch (err) {
          this.log.warn(`attachment ${r.name} not saved: ${(err as Error).message}`);
          await this.mark(box.id, emailId, r.blob_id, 'failed', null);
        }
      }
    } catch (err) {
      this.log.warn(`Drive refused the folder for ${sender}: ${(err as Error).message}`);
      await this.db.query(
        "UPDATE received_attachments SET status = 'failed' WHERE mailbox_id = $1 AND email_id = $2 AND status = 'saving'",
        [box.id, emailId],
      );
    }
  }

  private mark(mailboxId: string, emailId: string, blobId: string, status: string, urn: string | null) {
    return this.db.query(
      'UPDATE received_attachments SET status = $4, file_urn = $5 WHERE mailbox_id = $1 AND email_id = $2 AND blob_id = $3',
      [mailboxId, emailId, blobId, status, urn],
    );
  }
}
