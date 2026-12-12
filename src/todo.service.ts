import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Mailboxes } from './mailboxes.service';
import { MailStore } from './messages/mail-store';
import { Urns } from './urns';

/** `GET /api/todo` for Home: the invitations that wait for an answer; the badge is those plus the unread inbox. */
@Injectable()
export class Todo {
  constructor(
    private readonly db: Db,
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly urns: Urns,
  ) {}

  async list(userId: string, limit: number) {
    const { rows } = await this.db.query<{
      id: string;
      title: string;
      start_at: Date | null;
      start_date: string | null;
    }>(
      `SELECT e.id, e.title, e.start_at, e.start_date FROM events e JOIN event_attendees a ON a.event_id = e.id
       WHERE a.user_id = $1 AND a.response = 'needs-action' AND NOT a.organizer AND NOT e.cancelled
         AND coalesce(e.end_at, e.end_date::timestamptz) > now() ORDER BY coalesce(e.start_at, e.start_date::timestamptz) LIMIT $2`,
      [userId, limit],
    );
    const box = await this.boxes.byUser(userId);
    const unread = box
      ? ((await this.store.folders(box.stalwart_id)).find((f) => f.role === 'inbox')?.unreadCount ?? 0)
      : 0;
    return {
      count: rows.length + unread,
      items: rows.map((r) => ({
        urn: this.urns.event(r.id),
        title: `Répondre à l'invitation : ${r.title}`,
        due: r.start_at ? r.start_at.toISOString() : r.start_date ? `${r.start_date}T00:00:00.000Z` : null,
        actions: [
          {
            id: 'accept',
            label: 'Accepter',
            method: 'POST' as const,
            path: `/api/events/${r.id}/rsvp`,
            body: { response: 'accepted' },
            style: 'primary' as const,
          },
          {
            id: 'decline',
            label: 'Refuser',
            method: 'POST' as const,
            path: `/api/events/${r.id}/rsvp`,
            body: { response: 'declined' },
            style: 'neutral' as const,
          },
        ],
      })),
    };
  }
}
