import { randomUUID } from 'node:crypto';
import { ConflictException, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { urnToUrl } from '@tunako/contracts';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Clock } from '../clock';
import { Drive, DriveError } from '../drive';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { toText } from '../messages/sanitize';
import { Settings } from '../settings';
import { idOfUrn } from '../urns';
import { bad, isEmail, missing } from '../util';

interface Addr {
  name?: string | null;
  address: string;
}

interface Payload {
  to: Addr[];
  cc?: Addr[];
  bcc?: Addr[];
  replyTo?: string;
  subject: string;
  html?: string;
  text?: string;
  links: Array<{ name: string; url: string }>;
  copies: Array<{ name: string; type: string; base64: string }>;
  source?: { app: string; urn: string };
}

interface Row {
  id: string;
  client_id: string;
  from_address: string;
  payload: Payload;
  status: 'queued' | 'sending' | 'sent' | 'failed';
  queued_at: Date;
  message_id: string | null;
  error: string | null;
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/**
 * The automatic mail of the other apps (MAIL-052): invoices, signature reminders, form confirmations. A service
 * account of ID with the `mail:sender` app role queues a message; the queue sends it at the human pace of the admin
 * settings and never refuses for speed. The files are shared when the message is queued (with the caller's token),
 * so the queue holds links and, for a copy, the bytes: it never holds a token.
 */
@Injectable()
export class Transactional {
  private draining = false;

  constructor(
    private readonly db: Db,
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly drive: Drive,
    private readonly settings: Settings,
    private readonly clock: Clock,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private async paceMs(): Promise<number> {
    const { sendLimits } = await this.settings.admin();
    return Math.max(sendLimits.minIntervalMs, Math.ceil(60_000 / sendLimits.perMinute));
  }

  private async status(row: Row) {
    const waiting = (
      await this.db.query<{ n: string }>(
        "SELECT count(*) n FROM transactional WHERE status = 'queued' AND queued_at <= $1",
        [row.queued_at],
      )
    ).rows[0].n;
    return {
      id: row.id,
      status: row.status,
      ...(row.status === 'queued'
        ? { queuedFor: Math.ceil((Number(waiting) * (await this.paceMs())) / 1000) }
        : {}),
      messageId: row.message_id,
      error: row.error,
    };
  }

  /** The mailbox that owns an address: its own, or one of its aliases (an identity). */
  private async senderBox(address: string): Promise<MailboxRow | undefined> {
    const { rows } = await this.db.query<{ mailbox_id: string }>(
      'SELECT mailbox_id FROM identities WHERE lower(address) = lower($1)',
      [address],
    );
    return rows[0] ? this.boxes.byId(rows[0].mailbox_id) : undefined;
  }

  /**
   * `canActAs`: the caller's token holds `drive:act-as`. The attachments are the sender's own files (Sign's signed
   * PDF in the sender's Drive): a service account sees nothing in a person's space, so they are read as the sender.
   */
  async enqueue(clientId: string, auth: string, body: Record<string, any>, canActAs = false) {
    const from = body.from;
    if (!isEmail(from)) bad('from must be an email address');
    if (!Array.isArray(body.to) || body.to.length === 0) bad('a message needs at least one recipient');
    if (body.to.length > 50) bad('50 recipients at most');
    for (const a of [...body.to, ...(body.cc ?? []), ...(body.bcc ?? [])])
      if (!isEmail(a?.address)) bad(`${a?.address} is not a valid address`);
    if (typeof body.subject !== 'string' || !body.idempotencyKey || String(body.idempotencyKey).length > 128)
      bad('subject and idempotencyKey are required');
    if (!body.html && !body.text) bad('a message needs a body');
    const box = await this.senderBox(from);
    if (!box) throw new ForbiddenException('from is not an address of this organization');

    const first = (
      await this.db.query<Row>('SELECT * FROM transactional WHERE client_id = $1 AND idempotency_key = $2', [
        clientId,
        body.idempotencyKey,
      ])
    ).rows[0];
    if (first) throw new ConflictException(await this.status(first));

    const actAs = canActAs ? (box.user_id ?? undefined) : undefined;
    const links: Payload['links'] = [];
    const copies: Payload['copies'] = [];
    const all = [...body.to, ...(body.cc ?? []), ...(body.bcc ?? [])] as Addr[];
    const external = await Promise.all(all.map((a) => this.boxes.byAddress(a.address)));
    for (const a of body.attachments ?? []) {
      const fileId = idOfUrn(String(a.fileUrn));
      let file: Awaited<ReturnType<Drive['file']>>;
      try {
        file = await this.drive.file(auth, fileId, actAs);
      } catch (err) {
        if (err instanceof DriveError && err.status === 404) return missing('unknown file');
        if (err instanceof DriveError && (err.status === 401 || err.status === 403))
          throw new ForbiddenException('the service account may not view this file');
        throw err;
      }
      if (a.mode === 'copy' && file.size <= (await this.settings.admin()).maxAttachmentBytes) {
        copies.push({
          name: file.name,
          type: file.mimeType,
          base64: (await this.drive.download(auth, fileId, actAs)).toString('base64'),
        });
        continue;
      }
      // A recipient outside the organization gets a Drive external link, one inside gets the right to read.
      let url = urnToUrl(a.fileUrn, this.cfg.appUrls.drive);
      if (external.some((b) => !b)) url = await this.drive.externalLink(auth, fileId).catch(() => url);
      links.push({ name: file.name, url });
    }
    const payload: Payload = {
      to: body.to,
      cc: body.cc,
      bcc: body.bcc,
      replyTo: body.replyTo,
      subject: body.subject,
      html: body.html,
      text: body.text,
      links,
      copies,
      source: body.source,
    };
    const id = randomUUID();
    const { rows } = await this.db.query<Row>(
      'INSERT INTO transactional (id, client_id, idempotency_key, from_address, payload) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [id, clientId, body.idempotencyKey, from.toLowerCase(), JSON.stringify(payload)],
    );
    return this.status(rows[0]);
  }

  async get(callerId: string, isAdmin: boolean, id: string) {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<Row>('SELECT * FROM transactional WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row) return missing();
    if (row.client_id !== callerId && !isAdmin) throw new ForbiddenException();
    return this.status(row);
  }

  /** Sends the oldest queued message, if the pace allows. Returns whether one went. */
  async drainOnce(): Promise<boolean> {
    if (this.draining) return false;
    this.draining = true;
    try {
      const pace = await this.paceMs();
      const last = (
        await this.db.query<{ at: Date | null }>(
          "SELECT max(sent_at) AS at FROM transactional WHERE status IN ('sent', 'failed')",
        )
      ).rows[0].at;
      if (last && this.clock.now().getTime() - last.getTime() < pace) return false;
      const row = await this.db.tx(async (c) => {
        const { rows } = await c.query<Row>(
          "SELECT * FROM transactional WHERE status = 'queued' ORDER BY queued_at LIMIT 1 FOR UPDATE SKIP LOCKED",
        );
        if (rows[0]) await c.query("UPDATE transactional SET status = 'sending' WHERE id = $1", [rows[0].id]);
        return rows[0];
      });
      if (!row) return false;
      try {
        const box = await this.senderBox(row.from_address);
        if (!box) throw new Error('the sending address no longer exists');
        const p = row.payload;
        const linksHtml = p.links.length
          ? `<hr><ul>${p.links.map((l) => `<li><a href="${esc(l.url)}">${esc(l.name)}</a></li>`).join('')}</ul>`
          : '';
        const html = `${p.html ?? esc(p.text ?? '').replace(/\n/g, '<br>')}${linksHtml}`;
        const text = `${p.text ?? toText(p.html ?? '')}${p.links.length ? `\n\n${p.links.map((l) => `${l.name} : ${l.url}`).join('\n')}` : ''}`;
        const attachments = [];
        for (const c of p.copies)
          attachments.push({
            blobId: await this.store.uploadBlob(box.stalwart_id, Buffer.from(c.base64, 'base64'), c.type),
            name: c.name,
            type: c.type,
          });
        const sent = await this.store.send(box.stalwart_id, {
          from: { name: box.name, email: row.from_address },
          to: p.to.map((a) => ({ name: a.name ?? null, email: a.address })),
          cc: (p.cc ?? []).map((a) => ({ name: a.name ?? null, email: a.address })),
          bcc: (p.bcc ?? []).map((a) => ({ name: a.name ?? null, email: a.address })),
          subject: p.subject,
          html,
          text,
          attachments,
          headers: p.source ? { 'X-Tunako-Source': p.source.urn } : {},
        });
        await this.db.query(
          "UPDATE transactional SET status = 'sent', sent_at = $2, message_id = $3 WHERE id = $1",
          [row.id, this.clock.now(), `${box.id}_${sent.emailId}`],
        );
      } catch (err) {
        await this.db.query(
          "UPDATE transactional SET status = 'failed', sent_at = $2, error = $3 WHERE id = $1",
          [row.id, this.clock.now(), (err as Error).message.slice(0, 300)],
        );
      }
      return true;
    } finally {
      this.draining = false;
    }
  }

  async queueState() {
    const { rows } = await this.db.query<{ waiting: string; oldest: Date | null; failed: string }>(
      `SELECT count(*) FILTER (WHERE status IN ('queued', 'sending')) AS waiting,
              min(queued_at) FILTER (WHERE status = 'queued') AS oldest,
              count(*) FILTER (WHERE status = 'failed' AND sent_at > now() - interval '1 day') AS failed
       FROM transactional`,
    );
    const waiting = Number(rows[0].waiting);
    return {
      waiting,
      oldestWaitingSeconds: rows[0].oldest
        ? Math.round((this.clock.now().getTime() - rows[0].oldest.getTime()) / 1000)
        : null,
      estimatedSeconds: Math.ceil((waiting * (await this.paceMs())) / 1000),
      failedLastDay: Number(rows[0].failed),
    };
  }
}
