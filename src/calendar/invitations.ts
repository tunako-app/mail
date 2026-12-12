import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Directory } from '../directory.service';
import { Mailboxes } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import type { AttendeeRow, EventRow } from './calendar.service';
import { type IcsEvent, calendar as ics } from './ics';

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** The iCalendar of an event, as outside calendars read it (iMIP): the attendees keep their answers. */
export function icsOf(e: EventRow, atts: AttendeeRow[]): IcsEvent {
  const organizer = atts.find((a) => a.organizer);
  return {
    uid: e.uid,
    title: e.title,
    description: e.description,
    location: e.location,
    allDay: e.all_day,
    start: e.all_day ? (e.start_date as string) : (e.start_at as Date),
    end: e.all_day ? (e.end_date as string) : (e.end_at as Date),
    recurrence: e.recurrence,
    sequence: e.sequence,
    organizer: organizer ? { email: organizer.email, name: organizer.name } : null,
    attendees: atts.map((a) => ({
      email: a.email,
      name: a.name,
      response: a.response,
      optional: a.optional,
    })),
    cancelled: e.cancelled,
  };
}

/** Invitations, cancellations and answers, mailed from a person's own mailbox as that person. Not counted in the human pace. */
@Injectable()
export class Invitations {
  constructor(
    private readonly db: Db,
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly directory: Directory,
  ) {}

  private when(e: EventRow): string {
    if (e.all_day) return `${e.start_date}`;
    return `${(e.start_at as Date).toISOString().replace('T', ' ').slice(0, 16)} UTC${e.timezone ? ` (${esc(e.timezone)})` : ''}`;
  }

  async send(
    e: EventRow,
    atts: AttendeeRow[],
    to: AttendeeRow[],
    method: 'REQUEST' | 'CANCEL',
  ): Promise<void> {
    const box = e.organizer_id ? await this.boxes.byUser(e.organizer_id) : undefined;
    if (!box || to.length === 0) return;
    const head = method === 'CANCEL' ? 'Annulé' : e.sequence > 0 ? 'Mis à jour' : 'Invitation';
    const body = `<p><b>${esc(e.title)}</b></p><p>${this.when(e)}${e.location ? `<br>${esc(e.location)}` : ''}</p>${e.description ? `<p>${esc(e.description).replace(/\n/g, '<br>')}</p>` : ''}`;
    await this.store.send(box.stalwart_id, {
      from: { name: box.name, email: box.address },
      to: to.map((a) => ({ name: a.name, email: a.email })),
      cc: [],
      bcc: [],
      subject: `${head} : ${e.title}`,
      html: body,
      text: `${head} : ${e.title}\n${this.when(e)}${e.location ? `\n${e.location}` : ''}`,
      calendar: ics([icsOf(e, atts)], method),
    });
  }

  /** The answer of an invitee, mailed to the organizer as an iTIP reply. */
  async reply(e: EventRow, userId: string, response: string, comment?: string): Promise<void> {
    const me = await this.boxes.byUser(userId);
    const atts = (
      await this.db.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [e.id])
    ).rows;
    const organizer = atts.find((a) => a.organizer);
    if (!me || !organizer) return;
    const mine = atts.filter((a) => a.user_id === userId);
    const verb = { accepted: 'Accepté', declined: 'Refusé', tentative: 'Peut-être' }[response] ?? response;
    const name = await this.directory.name(userId);
    await this.store.send(me.stalwart_id, {
      from: { name: me.name, email: me.address },
      to: [{ name: organizer.name, email: organizer.email }],
      cc: [],
      bcc: [],
      subject: `${verb} : ${e.title}`,
      html: `<p>${esc(name)} : ${verb.toLowerCase()}.</p>${comment ? `<p>${esc(comment)}</p>` : ''}`,
      text: `${name} : ${verb.toLowerCase()}.${comment ? `\n${comment}` : ''}`,
      calendar: ics(
        [
          {
            ...icsOf(
              e,
              mine.map((a) => ({ ...a, response: response as AttendeeRow['response'] })),
            ),
            organizer: { email: organizer.email, name: organizer.name },
          },
        ],
        'REPLY',
      ),
    });
  }
}
