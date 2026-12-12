import { Inject, Injectable } from '@nestjs/common';
import { parseUrn, urnToUrl } from '@tunako/contracts';
import {
  type AuthUser,
  type Card,
  type CardProvider,
  Db,
  Fga,
  ForbiddenRefError,
  MissingRefError,
  TUNAKO_CONFIG,
  type TunakoConfig,
} from '@tunako/nest';
import { looksLikeRef, unref } from './messages/ids';
import { MailStore } from './messages/mail-store';
import { Stalwart } from './stalwart/stalwart';

const UUID = /^[0-9a-f-]{36}$/;

/**
 * The cards of `mail:mailbox`, `mail:mailthread`, `mail:calendar`, `mail:event` and `mail:addressbook`. The kit
 * builds this class inside its own module, so it asks only for kit providers and makes its own door to the mail
 * server (which holds no state). OpenFGA answers first: a person who may not view an object gets a restricted card
 * and learns nothing, not even the subject of a thread.
 */
@Injectable()
export class MailCards implements CardProvider {
  private readonly store = new MailStore(new Stalwart());

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  private url = (urn: string) => urnToUrl(urn, this.cfg.appUrls.mail);

  async describe(urn: string, user: AuthUser): Promise<Card> {
    const p = parseUrn(urn);
    if (!p) throw new MissingRefError();
    if (!(await this.fga.check(`user:${user.id}`, 'viewer', `${p.type}:${p.id}`)))
      throw new ForbiddenRefError();
    switch (p.type) {
      case 'mailbox':
        return this.mailbox(urn, p.id);
      case 'mailthread':
        return this.thread(urn, p.id);
      case 'calendar':
        return this.calendar(urn, p.id);
      case 'event':
        return this.event(urn, p.id);
      case 'addressbook':
        return this.addressBook(urn, p.id);
      default:
        throw new MissingRefError();
    }
  }

  private async mailbox(urn: string, id: string): Promise<Card> {
    const { rows } = UUID.test(id)
      ? await this.db.query<{ name: string; address: string; kind: string }>(
          'SELECT name, address, kind FROM mailboxes WHERE id = $1',
          [id],
        )
      : { rows: [] };
    if (!rows[0]) throw new MissingRefError();
    return {
      urn,
      app: 'mail',
      type: 'mailbox',
      title: rows[0].name,
      subtitle: rows[0].address,
      state: rows[0].kind,
      url: this.url(urn),
    };
  }

  /** The subject and a short excerpt of the latest message: nothing more, and only to the viewers of the mailbox. */
  private async thread(urn: string, id: string): Promise<Card> {
    if (!looksLikeRef(id)) throw new MissingRefError();
    const { mailboxId, jmapId } = unref(id);
    const { rows } = UUID.test(mailboxId)
      ? await this.db.query<{ stalwart_id: string; address: string }>(
          'SELECT stalwart_id, address FROM mailboxes WHERE id = $1',
          [mailboxId],
        )
      : { rows: [] };
    if (!rows[0]) throw new MissingRefError();
    const emails = await this.store.thread(rows[0].stalwart_id, jmapId).catch(() => []);
    const last = emails[emails.length - 1];
    if (!last) throw new MissingRefError();
    return {
      urn,
      app: 'mail',
      type: 'mailthread',
      title: last.subject ?? '(sans objet)',
      subtitle: `${emails.length} message${emails.length > 1 ? 's' : ''}`,
      url: this.url(urn),
      preview: last.preview,
    };
  }

  private async calendar(urn: string, id: string): Promise<Card> {
    const { rows } = UUID.test(id)
      ? await this.db.query<{ name: string; kind: string }>(
          'SELECT name, kind FROM calendars WHERE id = $1',
          [id],
        )
      : { rows: [] };
    if (!rows[0]) throw new MissingRefError();
    return {
      urn,
      app: 'mail',
      type: 'calendar',
      title: rows[0].name,
      subtitle: rows[0].kind,
      url: this.url(urn),
    };
  }

  private async event(urn: string, id: string): Promise<Card> {
    const { rows } = UUID.test(id)
      ? await this.db.query<{
          title: string;
          start_at: Date | null;
          start_date: string | null;
          cancelled: boolean;
        }>('SELECT title, start_at, start_date, cancelled FROM events WHERE id = $1', [id])
      : { rows: [] };
    const e = rows[0];
    if (!e) throw new MissingRefError();
    const when = e.start_at ? e.start_at.toISOString() : e.start_date;
    return {
      urn,
      app: 'mail',
      type: 'event',
      title: e.title,
      subtitle: when ?? undefined,
      state: e.cancelled ? 'cancelled' : undefined,
      url: this.url(urn),
    };
  }

  private async addressBook(urn: string, id: string): Promise<Card> {
    const { rows } = UUID.test(id)
      ? await this.db.query<{ name: string; kind: string }>(
          'SELECT name, kind FROM address_books WHERE id = $1',
          [id],
        )
      : { rows: [] };
    if (!rows[0]) throw new MissingRefError();
    return {
      urn,
      app: 'mail',
      type: 'addressbook',
      title: rows[0].name,
      subtitle: rows[0].kind,
      url: this.url(urn),
    };
  }
}
