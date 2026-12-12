import { Injectable } from '@nestjs/common';
import { Db, Fga } from '@tunako/nest';
import { Directory } from '../directory.service';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { Urns } from '../urns';
import { bad, conflict, cursorOf, forbidden, offsetOf } from '../util';
import { Attachments } from './attachments';
import { looksLikeRef, ref, unref } from './ids';
import { type JAddress, type JEmail, type JFolder, MailStore } from './mail-store';
import { cleanHtml } from './sanitize';

export interface ThreadQuery {
  folderId?: string;
  q?: string;
  from?: string;
  participant?: string;
  since?: string;
  until?: string;
  hasAttachment?: string;
  unread?: string;
  view?: string;
  limit?: string;
  cursor?: string;
}

export const ACTIONS = [
  'archive',
  'trash',
  'delete',
  'move',
  'read',
  'unread',
  'flag',
  'unflag',
  'spam',
  'notSpam',
] as const;

/** Folders, conversations and messages of a mailbox, in the shapes of the contract. */
@Injectable()
export class Messages {
  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly store: MailStore,
    private readonly boxes: Mailboxes,
    private readonly directory: Directory,
    private readonly attachments: Attachments,
    private readonly urns: Urns,
  ) {}

  // ---- folders ----

  private mapFolder(box: MailboxRow, f: JFolder) {
    return { ...f, id: ref(box.id, f.id), parentId: f.parentId ? ref(box.id, f.parentId) : null };
  }

  async folders(userId: string, mailboxId: string) {
    const box = await this.boxes.viewable(userId, mailboxId);
    return (await this.store.folders(box.stalwart_id)).map((f) => this.mapFolder(box, f));
  }

  /** The mailbox and the folder a folder id points to, once the caller may use the mailbox. */
  private async folderOf(userId: string, folderRef: string) {
    if (!looksLikeRef(folderRef)) return forbidden();
    const { mailboxId, jmapId } = unref(folderRef);
    const box = await this.boxes.viewable(userId, mailboxId);
    const folder = (await this.store.folders(box.stalwart_id)).find((f) => f.id === jmapId);
    if (!folder) return forbidden();
    return { box, folder };
  }

  async createFolder(userId: string, mailboxId: string, name: string, parentId?: string | null) {
    const box = await this.boxes.viewable(userId, mailboxId);
    const parent = parentId ? (await this.folderOf(userId, parentId)).folder.id : null;
    const siblings = await this.store.folders(box.stalwart_id);
    if (siblings.some((f) => f.parentId === parent && f.name.toLowerCase() === name.toLowerCase()))
      conflict('a folder of this name exists here');
    const id = await this.store.createFolder(box.stalwart_id, name, parent);
    const made = (await this.store.folders(box.stalwart_id)).find((f) => f.id === id) as JFolder;
    return this.mapFolder(box, made);
  }

  async updateFolder(userId: string, folderRef: string, patch: { name?: string; parentId?: string | null }) {
    const { box, folder } = await this.folderOf(userId, folderRef);
    if (folder.role) bad('a system folder cannot be changed');
    const parent =
      patch.parentId === undefined
        ? undefined
        : patch.parentId === null
          ? null
          : (await this.folderOf(userId, patch.parentId)).folder.id;
    if (parent === folder.id) bad('a folder cannot go into itself');
    const all = await this.store.folders(box.stalwart_id);
    let cursor = parent ?? null;
    while (cursor) {
      if (cursor === folder.id) bad('a folder cannot go into its own descendant');
      cursor = all.find((f) => f.id === cursor)?.parentId ?? null;
    }
    const newName = patch.name ?? folder.name;
    const newParent = parent === undefined ? folder.parentId : parent;
    if (
      all.some(
        (f) =>
          f.id !== folder.id && f.parentId === newParent && f.name.toLowerCase() === newName.toLowerCase(),
      )
    )
      conflict('a folder of this name exists here');
    await this.store.updateFolder(box.stalwart_id, folder.id, {
      ...(patch.name ? { name: patch.name } : {}),
      ...(parent !== undefined ? { parentId: parent } : {}),
    });
    const made = (await this.store.folders(box.stalwart_id)).find((f) => f.id === folder.id) as JFolder;
    return this.mapFolder(box, made);
  }

  async deleteFolder(userId: string, folderRef: string): Promise<void> {
    const { box, folder } = await this.folderOf(userId, folderRef);
    if (folder.role) bad('a system folder cannot be deleted');
    await this.store.deleteFolder(box.stalwart_id, folder.id);
  }

  // ---- conversations ----

  private async ownAddresses(box: MailboxRow): Promise<Set<string>> {
    const { rows } = await this.db.query<{ address: string }>(
      'SELECT address FROM identities WHERE mailbox_id = $1',
      [box.id],
    );
    return new Set([box.address.toLowerCase(), ...rows.map((r) => r.address.toLowerCase())]);
  }

  private async addresses(list: JAddress[] | null | undefined, users: Map<string, string>) {
    return (list ?? []).map((a) => ({
      name: a.name ?? null,
      address: a.email,
      userId: users.get(a.email.toLowerCase()) ?? null,
    }));
  }

  private async userMap(emails: Array<JEmail>): Promise<Map<string, string>> {
    const all = emails.flatMap((e) =>
      [...(e.from ?? []), ...(e.to ?? []), ...(e.cc ?? []), ...(e.replyTo ?? [])].map((a) => a.email),
    );
    return this.directory.userIdsByEmail(all);
  }

  async threads(userId: string, mailboxId: string, q: ThreadQuery) {
    const box = await this.boxes.viewable(userId, mailboxId);
    const limit = Math.min(100, Math.max(1, Number(q.limit ?? 50) || 50));
    const folders = await this.store.folders(box.stalwart_id);
    const search = {
      folderId: q.folderId ? (await this.folderOf(userId, q.folderId)).folder.id : undefined,
      q: q.q || undefined,
      from: q.from || undefined,
      participant: q.participant || undefined,
      since: q.since,
      until: q.until,
      hasAttachment: q.hasAttachment === 'true' ? true : undefined,
      unread: q.unread === 'true' ? true : undefined,
      everywhere: false,
    };
    const filtering = Boolean(
      search.q || search.from || search.participant || search.since || search.until || search.hasAttachment,
    );
    if (!search.folderId) {
      if (filtering) search.everywhere = true;
      else search.folderId = folders.find((f) => f.role === 'inbox')?.id;
    }
    const collapse = q.view !== 'list';
    const { head, byThread, more } = await this.store.threadPage(
      box.stalwart_id,
      search,
      offsetOf(q.cursor),
      limit,
      collapse,
    );
    const own = await this.ownAddresses(box);
    const cited = await this.citedThreads(
      box.id,
      head.map((e) => e.threadId),
    );
    const items = head.map((e) => {
      const members = collapse ? (byThread[e.threadId] ?? [e]) : [e];
      const latest = [...members].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
      const people = new Map<string, JAddress>();
      for (const m of latest)
        for (const a of [...(m.from ?? []), ...(m.to ?? [])])
          if (!own.has(a.email.toLowerCase()) && !people.has(a.email.toLowerCase()))
            people.set(a.email.toLowerCase(), a);
      const first = latest[0];
      return {
        id: ref(box.id, collapse ? e.threadId : e.id),
        mailboxId: box.id,
        urn: cited.has(e.threadId) ? this.urns.thread(ref(box.id, e.threadId)) : null,
        subject: first.subject ?? '',
        from: [...people.values()].map((a) => ({
          name: a.name ?? null,
          address: a.email,
          userId: null as string | null,
        })),
        snippet: (first.preview ?? '').slice(0, 200),
        lastMessageAt: first.receivedAt,
        messageCount: members.length,
        unread: members.some((m) => !m.keywords?.$seen),
        flagged: members.some((m) => m.keywords?.$flagged),
        hasAttachment: members.some((m) => m.hasAttachment),
        folderIds: [...new Set(members.flatMap((m) => Object.keys(m.mailboxIds)))].map((id) =>
          ref(box.id, id),
        ),
      };
    });
    const users = await this.directory.userIdsByEmail(items.flatMap((i) => i.from.map((a) => a.address)));
    for (const i of items) for (const a of i.from) a.userId = users.get(a.address.toLowerCase()) ?? null;
    return { items, nextCursor: more ? cursorOf(offsetOf(q.cursor) + limit) : null };
  }

  private async citedThreads(mailboxId: string, threadIds: string[]): Promise<Set<string>> {
    if (threadIds.length === 0) return new Set();
    const { rows } = await this.db.query<{ thread_id: string }>(
      'SELECT thread_id FROM citable_threads WHERE mailbox_id = $1 AND thread_id = ANY($2)',
      [mailboxId, threadIds],
    );
    return new Set(rows.map((r) => r.thread_id));
  }

  // ---- one thread, one message ----

  private async toMessage(
    box: MailboxRow,
    e: JEmail,
    users: Map<string, string>,
    atts: Map<string, Array<{ blob_id: string; status: string; file_urn: string | null }>>,
    showImages: boolean,
    own: Set<string>,
  ) {
    const html = e.htmlBody?.length ? (e.bodyValues?.[e.htmlBody[0].partId]?.value ?? null) : null;
    const text = e.textBody?.length ? (e.bodyValues?.[e.textBody[0].partId]?.value ?? null) : null;
    const cleaned = html !== null ? cleanHtml(html, showImages) : null;
    const saved = new Map((atts.get(e.id) ?? []).map((a) => [a.blob_id, a]));
    const outgoing = own.has((e.from?.[0]?.email ?? '').toLowerCase());
    const from = (await this.addresses(e.from, users))[0] ?? { name: null, address: '', userId: null };
    return {
      id: ref(box.id, e.id),
      threadId: ref(box.id, e.threadId),
      mailboxId: box.id,
      messageIdHeader: e.messageId?.[0],
      subject: e.subject ?? '',
      from,
      to: await this.addresses(e.to, users),
      cc: await this.addresses(e.cc, users),
      ...(outgoing ? { bcc: await this.addresses(e.bcc, users) } : {}),
      replyTo: await this.addresses(e.replyTo, users),
      date: e.sentAt ?? e.receivedAt,
      unread: !e.keywords?.$seen,
      flagged: Boolean(e.keywords?.$flagged),
      bodyHtml: cleaned?.html ?? null,
      bodyText: text,
      externalImagesBlocked: cleaned?.blocked ?? false,
      attachments: (e.attachments ?? []).map((a) => {
        const s = saved.get(a.blobId);
        return {
          id: a.blobId,
          name: a.name ?? 'fichier',
          size: a.size,
          mimeType: a.type,
          // Our own sent copies are not saved again: they came from Drive or from the sender's disk.
          status: outgoing ? 'saved' : ((s?.status as 'saving' | 'saved' | 'blocked' | 'failed') ?? 'saving'),
          fileUrn: s?.file_urn ?? null,
        };
      }),
      spam: { verdict: e.keywords?.$junk ? 'spam' : 'ham' },
      sentBy: e['header:X-Tunako-Sent-By:asText']?.trim() || null,
    };
  }

  async thread(userId: string, threadRef: string, auth: string | null) {
    if (!looksLikeRef(threadRef)) return forbidden();
    const { mailboxId, jmapId } = unref(threadRef);
    const box = await this.boxes.viewable(userId, mailboxId);
    const emails = await this.store.thread(box.stalwart_id, jmapId);
    if (emails.length === 0) return forbidden();
    const own = await this.ownAddresses(box);
    await this.attachments.ensure(auth, box, emails, own);
    const users = await this.userMap(emails);
    const atts = await this.attachments.rows(
      box.id,
      emails.map((e) => e.id),
    );
    const messages = await Promise.all(emails.map((e) => this.toMessage(box, e, users, atts, false, own)));
    const cited = await this.citedThreads(box.id, [jmapId]);
    return {
      id: threadRef,
      mailboxId: box.id,
      urn: cited.has(jmapId) ? this.urns.thread(threadRef) : null,
      subject: emails[emails.length - 1].subject ?? '',
      messages,
    };
  }

  async message(userId: string, messageRef: string, showImages: boolean, auth: string | null) {
    if (!looksLikeRef(messageRef)) return forbidden();
    const { mailboxId, jmapId } = unref(messageRef);
    const box = await this.boxes.viewable(userId, mailboxId);
    const e = await this.store.email(box.stalwart_id, jmapId);
    if (!e) return forbidden();
    const own = await this.ownAddresses(box);
    await this.attachments.ensure(auth, box, [e], own);
    return this.toMessage(
      box,
      e,
      await this.userMap([e]),
      await this.attachments.rows(box.id, [e.id]),
      showImages,
      own,
    );
  }

  // ---- actions ----

  /** Move, archive, trash, mark or delete, in bulk. Everything must be in a mailbox the caller may use, or nothing is done. */
  async act(
    userId: string,
    body: { threadIds?: string[]; messageIds?: string[]; action: string; folderId?: string },
  ): Promise<{ changed: number }> {
    if (!ACTIONS.includes(body.action as (typeof ACTIONS)[number])) bad('unknown action');
    if (!body.threadIds?.length && !body.messageIds?.length) bad('threadIds or messageIds is required');
    if (body.action === 'move' && !body.folderId) bad('move needs folderId');
    const refs = [
      ...(body.threadIds ?? []).map((r) => ({ r, thread: true })),
      ...(body.messageIds ?? []).map((r) => ({ r, thread: false })),
    ];
    const byBox = new Map<string, { threads: string[]; emails: string[] }>();
    for (const { r, thread } of refs) {
      if (!looksLikeRef(r)) return forbidden();
      const { mailboxId, jmapId } = unref(r);
      const slot = byBox.get(mailboxId) ?? { threads: [], emails: [] };
      (thread ? slot.threads : slot.emails).push(jmapId);
      byBox.set(mailboxId, slot);
    }
    const boxes = new Map<string, MailboxRow>();
    for (const id of byBox.keys()) boxes.set(id, await this.boxes.viewable(userId, id)); // 403 for all before anything changes
    const target = body.folderId ? await this.folderOf(userId, body.folderId) : null;
    let changed = 0;
    for (const [id, slot] of byBox) {
      const box = boxes.get(id) as MailboxRow;
      const threads = await this.store.threadEmailIds(box.stalwart_id, slot.threads);
      const ids = [...new Set([...slot.emails, ...Object.values(threads).flat()])];
      if (ids.length === 0) continue;
      if (target && target.box.id !== box.id) bad('the folder is in another mailbox');
      await this.apply(box, ids, body.action, target?.folder.id);
      changed += ids.length;
    }
    return { changed };
  }

  private async apply(box: MailboxRow, ids: string[], action: string, folderId?: string): Promise<void> {
    const acc = box.stalwart_id;
    switch (action) {
      case 'archive':
        return this.store.moveEmails(acc, ids, await this.store.folderByRole(acc, 'archive'));
      case 'trash':
        return this.store.moveEmails(acc, ids, await this.store.folderByRole(acc, 'trash'));
      case 'move': {
        // Moving out of the junk folder tells the filter it was not spam.
        const junk = await this.store.folderByRole(acc, 'junk');
        const inJunk = (await this.store.emails(acc, ids)).some((e) => e.mailboxIds[junk]);
        return this.store.moveEmails(
          acc,
          ids,
          folderId as string,
          inJunk ? { $junk: null, $notjunk: true } : {},
        );
      }
      case 'spam':
        return this.store.moveEmails(acc, ids, await this.store.folderByRole(acc, 'junk'), {
          $junk: true,
          $notjunk: null,
        });
      case 'notSpam':
        return this.store.moveEmails(acc, ids, await this.store.folderByRole(acc, 'inbox'), {
          $junk: null,
          $notjunk: true,
        });
      case 'read':
        return this.store.setKeyword(acc, ids, '$seen', true);
      case 'unread':
        return this.store.setKeyword(acc, ids, '$seen', false);
      case 'flag':
        return this.store.setKeyword(acc, ids, '$flagged', true);
      case 'unflag':
        return this.store.setKeyword(acc, ids, '$flagged', false);
      case 'delete': {
        // Final, and only from the trash.
        const trash = await this.store.folderByRole(acc, 'trash');
        const mails = await this.store.emails(acc, ids);
        if (mails.some((e) => !e.mailboxIds[trash])) bad('only the trash can be emptied');
        return this.store.destroyEmails(acc, ids);
      }
    }
  }

  /** The trash keeps a message 30 days (MAIL-006). Returns how many were deleted. */
  async purgeTrash(now: Date): Promise<number> {
    const { rows } = await this.db.query<MailboxRow>('SELECT * FROM mailboxes');
    const before = new Date(now.getTime() - 30 * 86_400_000);
    let n = 0;
    for (const box of rows) {
      const ids = await this.store.oldTrash(box.stalwart_id, before);
      if (ids.length) await this.store.destroyEmails(box.stalwart_id, ids);
      n += ids.length;
    }
    return n;
  }

  // ---- citing a thread in another app ----

  async makeCitable(userId: string, threadRef: string): Promise<{ urn: string }> {
    if (!looksLikeRef(threadRef)) return forbidden();
    const { mailboxId, jmapId } = unref(threadRef);
    const box = await this.boxes.viewable(userId, mailboxId);
    if ((await this.store.threadEmailIds(box.stalwart_id, [jmapId]))[jmapId]?.length === undefined)
      return forbidden();
    await this.db.query(
      'INSERT INTO citable_threads (mailbox_id, thread_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [box.id, jmapId],
    );
    await this.fga.write([
      { user: `mailbox:${box.id}`, relation: 'mailbox', object: `mailthread:${threadRef}` },
    ]);
    return { urn: this.urns.thread(threadRef) };
  }
}
