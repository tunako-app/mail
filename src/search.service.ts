import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Calendars } from './calendar/calendar.service';
import { Contacts } from './contacts/contacts.service';
import { Mailboxes } from './mailboxes.service';
import { ref } from './messages/ids';
import { MailStore } from './messages/mail-store';
import { Urns } from './urns';

export interface Hit {
  id: string;
  urn: string | null;
  type: 'mail' | 'event' | 'contact';
  title: string;
  excerpt?: string;
  date?: string | null;
}

/** What Home's search asks (with the user's token): the mail, the events and the contacts the caller may see. */
@Injectable()
export class Search {
  constructor(
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly db: Db,
    private readonly urns: Urns,
    private readonly calendars: Calendars,
    private readonly contacts: Contacts,
  ) {}

  async mail(userId: string, q: string, limit: number): Promise<Hit[]> {
    const hits: Hit[] = [];
    for (const box of await this.boxes.visibleTo(userId)) {
      const ids = await this.store.queryIds(box.stalwart_id, { q, everywhere: true }, 0, limit, true);
      const emails = await this.store.emails(box.stalwart_id, ids);
      const cited = new Set(
        (
          await this.db.query<{ thread_id: string }>(
            'SELECT thread_id FROM citable_threads WHERE mailbox_id = $1',
            [box.id],
          )
        ).rows.map((r) => r.thread_id),
      );
      for (const e of emails)
        hits.push({
          id: ref(box.id, e.threadId),
          urn: cited.has(e.threadId) ? this.urns.thread(ref(box.id, e.threadId)) : null,
          type: 'mail',
          title: e.subject ?? '',
          excerpt: (e.preview ?? '').slice(0, 280),
          date: e.receivedAt,
        });
    }
    return hits;
  }

  async run(userId: string, q: string, types: string[] | undefined, limit: number): Promise<Hit[]> {
    const want = (t: string) => !types?.length || types.includes(t);
    const lists = await Promise.all([
      want('mail') ? this.mail(userId, q, limit) : [],
      want('event') ? this.calendars.search(userId, q, limit) : [],
      want('contact') ? this.contacts.search(userId, q, limit) : [],
    ]);
    const all = lists.flat().filter((h) => want(h.type));
    return all.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '')).slice(0, limit);
  }
}
