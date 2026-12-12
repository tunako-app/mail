import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { looksLikeRef, ref, unref } from '../messages/ids';
import { MailStore } from '../messages/mail-store';
import { type SenderRules, Settings } from '../settings';
import { Stalwart } from '../stalwart/stalwart';
import { bad, conflict, cursorOf, forbidden, offsetOf } from '../util';

/**
 * Spam, phishing and virus filtering is Stalwart's. What Mail adds is the admin's view: what the filter held back (the
 * junk folders of every mailbox, 30 days, subject and sender only) and the lists of senders always allowed or blocked.
 */
@Injectable()
export class Protection {
  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly boxes: Mailboxes,
    private readonly settings: Settings,
  ) {}

  // ---- what the filter held back ----

  async quarantine(admin: string, q: { limit?: string; cursor?: string }) {
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const { rows } = await this.db.query<MailboxRow>('SELECT * FROM mailboxes ORDER BY address');
    const items: Array<{
      id: string;
      sender: string;
      recipient: string;
      subject: string;
      reason: 'phishing' | 'virus' | 'spam';
      receivedAt: string;
    }> = [];
    for (const box of rows) {
      const junk = await this.store.folderByRole(box.stalwart_id, 'junk');
      const ids = await this.store.queryIds(box.stalwart_id, { folderId: junk }, 0, 500);
      for (const e of await this.store.emails(box.stalwart_id, ids))
        items.push({
          id: ref(box.id, e.id),
          sender: e.from?.[0]?.email ?? '',
          recipient: box.address,
          subject: e.subject ?? '',
          reason: e.keywords?.$phishing ? 'phishing' : e.keywords?.$virus ? 'virus' : 'spam',
          receivedAt: e.receivedAt,
        });
    }
    items.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const start = offsetOf(q.cursor);
    if (items.length > 0)
      await this.boxes.journal(this.db, 'quarantine.listed', admin, null, { count: items.length });
    return {
      items: items.slice(start, start + limit),
      nextCursor: start + limit < items.length ? cursorOf(start + limit) : null,
    };
  }

  private async held(id: string): Promise<{ box: MailboxRow; emailId: string; virus: boolean }> {
    if (!looksLikeRef(id)) return forbidden();
    const { mailboxId, jmapId } = unref(id);
    const box = await this.boxes.byId(mailboxId);
    const e = box ? await this.store.email(box.stalwart_id, jmapId) : null;
    if (!box || !e) return forbidden();
    return { box, emailId: jmapId, virus: Boolean(e.keywords?.$virus) };
  }

  async release(admin: string, id: string): Promise<void> {
    const { box, emailId, virus } = await this.held(id);
    if (virus) conflict('a message held for a virus cannot be released');
    const inbox = await this.store.folderByRole(box.stalwart_id, 'inbox');
    await this.store.moveEmails(box.stalwart_id, [emailId], inbox, {
      $junk: null,
      $phishing: null,
      $notjunk: true,
    });
    await this.boxes.journal(this.db, 'quarantine.released', admin, null, { mailbox: box.address });
  }

  async discard(admin: string, id: string): Promise<void> {
    const { box, emailId } = await this.held(id);
    await this.store.destroyEmails(box.stalwart_id, [emailId]);
    await this.boxes.journal(this.db, 'quarantine.deleted', admin, null, { mailbox: box.address });
  }

  /** What was held more than 30 days ago is deleted. */
  async purge(now: Date): Promise<number> {
    const before = new Date(now.getTime() - 30 * 86_400_000).toISOString();
    let n = 0;
    for (const box of (await this.db.query<MailboxRow>('SELECT * FROM mailboxes')).rows) {
      const junk = await this.store.folderByRole(box.stalwart_id, 'junk');
      const r = await this.sw.one<{ ids: string[] }>([
        'Email/query',
        { accountId: box.stalwart_id, filter: { inMailbox: junk, before }, limit: 500 },
      ]);
      if (r.ids.length) await this.store.destroyEmails(box.stalwart_id, r.ids);
      n += r.ids.length;
    }
    return n;
  }

  // ---- allowed and blocked senders ----

  async rules(): Promise<SenderRules> {
    return this.settings.senderRules();
  }

  /** Replaces the two lists in Stalwart's own (`BlockedSender`: goes to Junk, `SafeSender`: never goes there). */
  async setRules(admin: string, b: { allow?: unknown; block?: unknown }): Promise<SenderRules> {
    const clean = (v: unknown, name: string): string[] => {
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim() || /\s/.test(x)))
        bad(`${name} must be a list of addresses or domains`);
      return [...new Set((v as string[]).map((x) => x.trim().toLowerCase()))];
    };
    const next = { allow: clean(b.allow, 'allow'), block: clean(b.block, 'block') };
    await this.settings.save('sender-rules', next);
    for (const { stalwart_id } of (
      await this.db.query<{ stalwart_id: string }>('SELECT stalwart_id FROM mailboxes')
    ).rows)
      await this.sw.setSenderLists(stalwart_id, next);
    await this.boxes.journal(this.db, 'sender-rules.changed', admin, null, {
      allow: next.allow.length,
      block: next.block.length,
    });
    return next;
  }
}
