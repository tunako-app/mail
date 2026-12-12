import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { urnToUrl } from '@tunako/contracts';
import { Db, Fga, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Access } from '../access';
import { Directory } from '../directory.service';
import { Drive, DriveError } from '../drive';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { looksLikeRef, ref, unref } from '../messages/ids';
import { MailStore } from '../messages/mail-store';
import { cleanDraft, cleanHtml, toText } from '../messages/sanitize';
import { Settings } from '../settings';
import { idOfUrn } from '../urns';
import { bad, forbidden, isEmail, missing } from '../util';
import { Limits } from './limits';

interface Addr {
  name?: string | null;
  address: string;
  userId?: string | null;
}

interface DraftRow {
  id: string;
  author_id: string;
  identity_id: string;
  in_reply_to: string | null;
  to_addrs: Addr[];
  cc_addrs: Addr[];
  bcc_addrs: Addr[];
  subject: string;
  body_html: string;
  updated_at: Date;
}

interface AttRow {
  id: string;
  draft_id: string;
  file_urn: string;
  name: string;
  size: string;
  mode: 'link' | 'copy';
  auto_linked: boolean;
}

interface IdentityRow {
  id: string;
  mailbox_id: string;
  address: string;
  name: string;
  signature_html: string;
  jmap_id: string | null;
  is_primary: boolean;
}

export interface Shared {
  fileUrn: string;
  address: string;
  how: 'internal-right' | 'external-link' | 'copy' | 'none';
}
export interface ShareWarning {
  address: string;
  userId?: string | null;
  reason: 'no-access' | 'external-links-forbidden' | 'drive-error';
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
const fmtAddr = (a: Addr) => (a.name ? `${a.name} <${a.address}>` : a.address);

/** Drafts, their Drive attachments, and the sending of a draft (the limits first, the sharing, then the message). */
@Injectable()
export class Drafts {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly store: MailStore,
    private readonly boxes: Mailboxes,
    private readonly access: Access,
    private readonly directory: Directory,
    private readonly drive: Drive,
    private readonly settings: Settings,
    private readonly limits: Limits,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- identities ----

  /** The addresses a person can send from: their own box and aliases, and the shared boxes they may send as. */
  async identities(userId: string): Promise<Array<IdentityRow & { company: string }>> {
    const visible = (await this.boxes.visibleTo(userId)).map((b) => b.id);
    if (visible.length === 0) return [];
    const { rows } = await this.db.query<IdentityRow>(
      `SELECT i.* FROM identities i JOIN mailboxes m ON m.id = i.mailbox_id WHERE i.mailbox_id = ANY($1::uuid[])
       ORDER BY (m.user_id = $2) DESC NULLS LAST, i.is_primary DESC, i.address`,
      [visible, userId],
    );
    const company = (await this.settings.admin()).companySignatureHtml;
    return rows.map((r) => ({ ...r, company }));
  }

  async identityOf(userId: string, identityId?: string): Promise<IdentityRow> {
    const all = await this.identities(userId);
    const found = identityId ? all.find((i) => i.id === identityId) : all[0];
    if (!found) return forbidden('this address is not yours');
    return found;
  }

  // ---- drafts ----

  private async draftRow(userId: string, id: string): Promise<DraftRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<DraftRow>('SELECT * FROM drafts WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row || row.author_id !== userId) return forbidden();
    return row;
  }

  private async attachmentsOf(draftId: string): Promise<AttRow[]> {
    return (
      await this.db.query<AttRow>('SELECT * FROM draft_attachments WHERE draft_id = $1 ORDER BY name', [
        draftId,
      ])
    ).rows;
  }

  async view(row: DraftRow, shareWarnings: ShareWarning[] = []) {
    const atts = await this.attachmentsOf(row.id);
    return {
      id: row.id,
      identityId: row.identity_id,
      inReplyTo: row.in_reply_to,
      to: row.to_addrs,
      cc: row.cc_addrs,
      bcc: row.bcc_addrs,
      subject: row.subject,
      bodyHtml: row.body_html,
      attachments: atts.map((a) => ({
        id: a.id,
        fileUrn: a.file_urn,
        name: a.name,
        size: Number(a.size),
        mode: a.mode,
        ...(a.auto_linked ? { autoLinked: true } : {}),
        ...(shareWarnings.length ? { shareWarnings } : {}),
      })),
      updatedAt: row.updated_at.toISOString(),
    };
  }

  /** The signature of the identity, then the company's, which is imposed and cannot be removed (MAIL-005). */
  private signature(identity: IdentityRow, company: string): string {
    const personal = identity.signature_html ? `<div class="signature">${identity.signature_html}</div>` : '';
    const imposed = company ? `<div class="company-signature">${company}</div>` : '';
    return personal || imposed ? `<br>${personal}${imposed}` : '';
  }

  async create(
    userId: string,
    body: {
      identityId?: string;
      inReplyTo?: string;
      mode?: string;
      to?: Addr[];
      subject?: string;
      bodyHtml?: string;
    },
  ) {
    const identity = await this.identityOf(userId, body.identityId);
    const company = (await this.settings.admin()).companySignatureHtml;
    let to: Addr[] = body.to ?? [];
    let cc: Addr[] = [];
    let subject = body.subject ?? '';
    let quoted = '';
    let reply: string | null = null;
    if (body.inReplyTo) {
      if (!looksLikeRef(body.inReplyTo)) return forbidden();
      const { mailboxId, jmapId } = unref(body.inReplyTo);
      const box = await this.boxes.viewable(userId, mailboxId);
      const e = await this.store.email(box.stalwart_id, jmapId);
      if (!e) return forbidden();
      reply = body.inReplyTo;
      const mode = body.mode ?? 'reply';
      if (!['reply', 'replyAll', 'forward'].includes(mode)) bad('mode must be reply, replyAll or forward');
      const own = new Set((await this.identities(userId)).map((i) => i.address.toLowerCase()));
      const addr = (a: { name?: string | null; email: string }): Addr => ({
        name: a.name ?? null,
        address: a.email,
      });
      const notMe = (a: Addr) => !own.has(a.address.toLowerCase());
      const bodyHtml = e.htmlBody?.length
        ? (e.bodyValues?.[e.htmlBody[0].partId]?.value ?? '')
        : esc(e.textBody?.length ? (e.bodyValues?.[e.textBody[0].partId]?.value ?? '') : '').replace(
            /\n/g,
            '<br>',
          );
      const when = new Date(e.sentAt ?? e.receivedAt).toLocaleString('fr-FR');
      const who = e.from?.[0] ? fmtAddr(addr(e.from[0])) : '';
      quoted = `<br><blockquote data-quote="1"><p>Le ${esc(when)}, ${esc(who)} a écrit :</p>${cleanHtml(bodyHtml, false).html}</blockquote>`;
      const base = (e.subject ?? '').replace(/^((re|fwd?|tr)\s*:\s*)+/i, '');
      if (mode === 'forward') subject = `Fwd: ${base}`;
      else {
        subject = `Re: ${base}`;
        const sender = (e.replyTo?.length ? e.replyTo : (e.from ?? [])).map(addr);
        to = (
          body.to?.length ? body.to : sender.filter(notMe).length ? sender.filter(notMe) : sender
        ) as Addr[];
        if (mode === 'replyAll') {
          const rest = [...(e.to ?? []), ...(e.cc ?? [])].map(addr).filter(notMe);
          cc = rest.filter((a) => !to.some((t) => t.address.toLowerCase() === a.address.toLowerCase()));
        }
      }
    }
    const html = `${body.bodyHtml ? cleanDraft(body.bodyHtml) : ''}${this.signature(identity, company)}${quoted}`;
    const id = randomUUID();
    const { rows } = await this.db.query<DraftRow>(
      `INSERT INTO drafts (id, author_id, identity_id, in_reply_to, to_addrs, cc_addrs, subject, body_html)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, userId, identity.id, reply, JSON.stringify(to), JSON.stringify(cc), subject, html],
    );
    return this.view(rows[0]);
  }

  async get(userId: string, id: string) {
    return this.view(await this.draftRow(userId, id));
  }

  async save(userId: string, id: string, body: Record<string, unknown>) {
    const row = await this.draftRow(userId, id);
    const addrs = (key: string, old: Addr[]): Addr[] => {
      const v = body[key];
      if (v === undefined) return old;
      if (!Array.isArray(v)) return bad(`${key} must be a list`);
      return v.map((a: Addr) => {
        if (!a || !isEmail(a.address)) bad(`${a?.address ?? 'an address'} is not a valid address`);
        return { name: a.name ?? null, address: a.address };
      });
    };
    const identity =
      typeof body.identityId === 'string'
        ? (await this.identityOf(userId, body.identityId)).id
        : row.identity_id;
    const { rows } = await this.db.query<DraftRow>(
      `UPDATE drafts SET identity_id = $2, to_addrs = $3, cc_addrs = $4, bcc_addrs = $5, subject = $6, body_html = $7, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [
        id,
        identity,
        JSON.stringify(addrs('to', row.to_addrs)),
        JSON.stringify(addrs('cc', row.cc_addrs)),
        JSON.stringify(addrs('bcc', row.bcc_addrs)),
        typeof body.subject === 'string' ? body.subject : row.subject,
        typeof body.bodyHtml === 'string' ? cleanDraft(body.bodyHtml) : row.body_html,
      ],
    );
    return this.view(rows[0]);
  }

  async remove(userId: string, id: string): Promise<void> {
    await this.draftRow(userId, id);
    await this.db.query('DELETE FROM drafts WHERE id = $1', [id]);
  }

  // ---- attachments ----

  /** The recipients who are Tunako users and cannot open the file yet: they get the right when the mail is sent. */
  private async pending(row: DraftRow, fileId: string): Promise<ShareWarning[]> {
    const all = [...row.to_addrs, ...row.cc_addrs, ...row.bcc_addrs];
    const users = await this.directory.userIdsByEmail(all.map((a) => a.address));
    const out: ShareWarning[] = [];
    for (const a of all) {
      const uid = users.get(a.address.toLowerCase());
      if (uid && !(await this.fga.check(`user:${uid}`, 'viewer', `file:${fileId}`)))
        out.push({ address: a.address, userId: uid, reason: 'no-access' });
    }
    return out;
  }

  async attach(userId: string, auth: string, id: string, body: { fileUrn?: string; mode?: string }) {
    const row = await this.draftRow(userId, id);
    if (!body.fileUrn || !/^urn:tunako:[a-z0-9-]+:drive:file:[A-Za-z0-9_-]+$/.test(body.fileUrn))
      bad('fileUrn must be the URN of a Drive file');
    const mode = body.mode ?? 'link';
    if (mode !== 'link' && mode !== 'copy') bad('mode must be link or copy');
    const fileUrn = body.fileUrn;
    const fileId = idOfUrn(fileUrn);
    let file: Awaited<ReturnType<Drive['file']>>;
    try {
      file = await this.drive.file(auth, fileId);
    } catch (err) {
      if (err instanceof DriveError && err.status === 404) return missing('unknown file');
      if (err instanceof DriveError && (err.status === 403 || err.status === 401))
        return forbidden('you cannot view this file');
      throw err;
    }
    const { maxAttachmentBytes } = await this.settings.admin();
    const autoLinked = mode === 'copy' && file.size > maxAttachmentBytes;
    const effective = autoLinked ? 'link' : mode;
    const { rows } = await this.db.query<AttRow>(
      `INSERT INTO draft_attachments (id, draft_id, file_urn, name, size, mode, auto_linked) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [randomUUID(), id, fileUrn, file.name, file.size, effective, autoLinked],
    );
    const warnings = await this.pending(row, fileId);
    const a = rows[0];
    return {
      id: a.id,
      fileUrn: a.file_urn,
      name: a.name,
      size: Number(a.size),
      mode: a.mode,
      ...(autoLinked ? { autoLinked: true } : {}),
      ...(warnings.length ? { shareWarnings: warnings } : {}),
    };
  }

  async detach(userId: string, id: string, attachmentId: string): Promise<void> {
    await this.draftRow(userId, id);
    await this.db.query('DELETE FROM draft_attachments WHERE id = $1 AND draft_id = $2', [attachmentId, id]);
  }

  // ---- sending ----

  /** Shares each linked file with the recipients as Drive allows, and builds the links the message carries. */
  private async share(auth: string, row: DraftRow, atts: AttRow[]) {
    const shared: Shared[] = [];
    const warnings: ShareWarning[] = [];
    const links: Array<{ name: string; url: string }> = [];
    const copies: AttRow[] = [];
    const all = [...row.to_addrs, ...row.cc_addrs, ...row.bcc_addrs];
    const users = await this.directory.userIdsByEmail(all.map((a) => a.address));
    const external = all.filter((a) => !users.has(a.address.toLowerCase()));
    for (const a of atts) {
      const fileId = idOfUrn(a.file_urn);
      if (a.mode === 'copy') {
        copies.push(a);
        for (const r of all) shared.push({ fileUrn: a.file_urn, address: r.address, how: 'copy' });
        continue;
      }
      let url = urnToUrl(a.file_urn, this.cfg.appUrls.drive);
      for (const r of all) {
        const uid = users.get(r.address.toLowerCase());
        if (!uid) continue;
        try {
          if (!(await this.fga.check(`user:${uid}`, 'viewer', `file:${fileId}`)))
            await this.drive.shareWithUser(auth, fileId, uid);
          shared.push({ fileUrn: a.file_urn, address: r.address, how: 'internal-right' });
        } catch (err) {
          warnings.push({
            address: r.address,
            userId: uid,
            reason: err instanceof DriveError && err.status === 403 ? 'no-access' : 'drive-error',
          });
          shared.push({ fileUrn: a.file_urn, address: r.address, how: 'none' });
        }
      }
      if (external.length > 0) {
        try {
          url = await this.drive.externalLink(auth, fileId);
          for (const r of external)
            shared.push({ fileUrn: a.file_urn, address: r.address, how: 'external-link' });
        } catch (err) {
          const forbiddenLink = err instanceof DriveError && (err.status === 403 || err.status === 409);
          for (const r of external) {
            warnings.push({
              address: r.address,
              reason: forbiddenLink ? 'external-links-forbidden' : 'drive-error',
            });
            shared.push({ fileUrn: a.file_urn, address: r.address, how: 'none' });
          }
        }
      }
      links.push({ name: a.name, url });
    }
    return { shared, warnings, links, copies };
  }

  async send(userId: string, auth: string, id: string) {
    const row = await this.draftRow(userId, id);
    const identity = await this.identityOf(userId, row.identity_id);
    const recipients = [...row.to_addrs, ...row.cc_addrs, ...row.bcc_addrs];
    if (recipients.length === 0) bad('a message needs at least one recipient');
    const wrong = recipients.find((a) => !isEmail(a.address));
    if (wrong) bad(`${wrong.address} is not a valid address`);
    await this.limits.admit(userId);

    const box = (await this.boxes.byId(identity.mailbox_id)) as MailboxRow;
    const atts = await this.attachmentsOf(id);
    const { shared, warnings, links, copies } = await this.share(auth, row, atts);
    const attachments = await this.fetchCopies(auth, box, copies);
    const html =
      row.body_html +
      (links.length
        ? `<hr><p>Pièces jointes :</p><ul>${links.map((l) => `<li><a href="${esc(l.url)}">${esc(l.name)}</a></li>`).join('')}</ul>`
        : '');
    const text = `${toText(row.body_html)}${links.length ? `\n\nPièces jointes :\n${links.map((l) => `${l.name} : ${l.url}`).join('\n')}` : ''}`;
    const threading = await this.threading(userId, row.in_reply_to);
    const sent = await this.store.send(box.stalwart_id, {
      from: { name: identity.name || box.name, email: identity.address },
      to: row.to_addrs.map((a) => ({ name: a.name ?? null, email: a.address })),
      cc: row.cc_addrs.map((a) => ({ name: a.name ?? null, email: a.address })),
      bcc: row.bcc_addrs.map((a) => ({ name: a.name ?? null, email: a.address })),
      subject: row.subject,
      html,
      text,
      ...threading,
      attachments,
      headers: box.kind === 'shared' ? { 'X-Tunako-Sent-By': userId } : {},
    });
    await this.db.query('DELETE FROM drafts WHERE id = $1', [id]);
    return {
      messageId: ref(box.id, sent.emailId),
      threadId: ref(box.id, sent.threadId),
      sentAt: new Date().toISOString(),
      shared,
      ...(warnings.length ? { shareWarnings: warnings } : {}),
    };
  }

  /** The bytes of the attachments a person asked to send as copies (MAIL-020), read from Drive with their token. */
  private async fetchCopies(auth: string, box: MailboxRow, copies: AttRow[]) {
    const out = [];
    for (const c of copies) {
      const bytes = await this.drive.download(auth, idOfUrn(c.file_urn));
      out.push({
        blobId: await this.store.uploadBlob(box.stalwart_id, bytes, 'application/octet-stream'),
        name: c.name,
        type: 'application/octet-stream',
      });
    }
    return out;
  }

  private async threading(userId: string, inReplyTo: string | null) {
    if (!inReplyTo || !looksLikeRef(inReplyTo)) return {};
    const { mailboxId, jmapId } = unref(inReplyTo);
    const box = await this.boxes.byId(mailboxId);
    if (!box || !(await this.access.mayView(userId, mailboxId))) return {};
    const e = await this.store.email(box.stalwart_id, jmapId);
    const mid = e?.messageId?.[0];
    return mid ? { inReplyTo: [mid], references: [mid] } : {};
  }
}
