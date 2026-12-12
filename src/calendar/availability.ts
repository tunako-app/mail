import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Directory } from '../directory.service';
import { bad } from '../util';
import { CalSync } from './cal-sync';
import { Calendars, type EventRow } from './calendar.service';
import { wallClock, zonedInstant } from './time';

export const WORKING_HOURS = { start: '09:00', end: '18:00', timezone: 'Europe/Paris' };

interface Block {
  start: Date;
  end: Date;
  state: 'busy' | 'tentative' | 'away';
}

const HALF_HOUR = 30 * 60_000;

/**
 * When are these people busy, and where is everybody free (MAIL-025). A block says when, never why: no title, no place.
 * A person who is not a Tunako user is `unknown`, and the suggestions ignore them (and say so).
 */
@Injectable()
export class Availability {
  constructor(
    private readonly db: Db,
    private readonly directory: Directory,
    private readonly calendars: Calendars,
    private readonly sync: CalSync,
  ) {}

  private range(b: Record<string, any>): { from: Date; to: Date } {
    const from = new Date(b.from);
    const to = new Date(b.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from)
      bad('from and to must be date-times, to after from');
    if (to.getTime() - from.getTime() > 31 * 86_400_000) bad('a range of 31 days at most');
    return { from, to };
  }

  private async resolve(list: unknown) {
    const input = Array.isArray(list) ? (list as Array<Record<string, any>>) : [];
    if (input.length === 0 || input.length > 50) bad('1 to 50 attendees are expected');
    const known = await this.directory.userIdsByEmail(
      input.filter((a) => !a.userId && a.email).map((a) => a.email),
    );
    return input.map((a) => ({
      attendee: a,
      userId:
        (a.userId as string | undefined) ?? (a.email ? known.get(String(a.email).toLowerCase()) : undefined),
    }));
  }

  /** The blocks of a user from every calendar of theirs and every event they are invited to, recurrences expanded. */
  async busyBlocks(userId: string, from: Date, to: Date, exclude?: string): Promise<Block[]> {
    await this.sync.pullFor([userId]);
    const { rows } = await this.db.query<EventRow & { response: string | null }>(
      `SELECT e.*, (SELECT response FROM event_attendees a WHERE a.event_id = e.id AND a.user_id = $1) AS response
       FROM events e JOIN calendars c ON c.id = e.calendar_id
       WHERE NOT e.cancelled AND e.kind <> 'task-due' AND ($2::uuid IS NULL OR e.id <> $2)
         AND (c.owner_id = $1 OR EXISTS (SELECT 1 FROM event_attendees a WHERE a.event_id = e.id AND a.user_id = $1)
              OR (e.kind = 'absence' AND e.organizer_id = $1))`,
      [userId, exclude ?? null],
    );
    const out: Block[] = [];
    for (const e of rows) {
      if (e.response === 'declined') continue;
      for (const o of this.calendars.occurrences(e, from, to)) {
        const state = e.kind === 'absence' ? 'away' : e.response === 'tentative' ? 'tentative' : 'busy';
        const s = e.all_day ? new Date(`${o.start}T00:00:00Z`) : new Date(o.start);
        const en = e.all_day ? new Date(`${o.end}T00:00:00Z`) : new Date(o.end);
        out.push({ start: s, end: en, state });
      }
    }
    return out.sort((a, b) => a.start.getTime() - b.start.getTime());
  }

  async busy(b: Record<string, any>) {
    const { from, to } = this.range(b);
    const people = await this.resolve(b.attendees);
    return Promise.all(
      people.map(async ({ attendee, userId }) =>
        userId
          ? {
              attendee: { ...attendee, userId },
              status: 'known' as const,
              workingHours: WORKING_HOURS,
              blocks: (await this.busyBlocks(userId, from, to, b.excludeEventId))
                .filter((x) => x.start < to && x.end > from)
                .map((x) => ({ start: x.start.toISOString(), end: x.end.toISOString(), state: x.state })),
            }
          : { attendee, status: 'unknown' as const, blocks: [] },
      ),
    );
  }

  /** Up to `count` slots inside the working hours where every known person is free: earliest first, lunch avoided if possible. */
  async suggest(b: Record<string, any>) {
    const { from, to } = this.range(b);
    const duration = Number(b.durationMinutes);
    if (!Number.isInteger(duration) || duration < 5 || duration > 480)
      bad('durationMinutes must be between 5 and 480');
    const count = Math.min(20, Math.max(1, Number(b.count ?? 3) || 3));
    const people = await this.resolve(b.attendees);
    const known = people.filter((p) => p.userId);
    const blocks = await Promise.all(
      known.map((p) => this.busyBlocks(p.userId as string, from, to, b.excludeEventId)),
    );
    const tz = WORKING_HOURS.timezone;
    const [h0, m0] = WORKING_HOURS.start.split(':').map(Number);
    const [h1, m1] = WORKING_HOURS.end.split(':').map(Number);
    const lunch = [12 * 60, 14 * 60];
    const good: Array<{ start: Date; end: Date }> = [];
    const lunchy: Array<{ start: Date; end: Date }> = [];
    let day = wallClock(from, tz).day;
    for (
      let guard = 0;
      guard < 40;
      guard++, day = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)
    ) {
      const open = zonedInstant(day, h0 * 60 + m0, tz);
      const close = zonedInstant(day, h1 * 60 + m1, tz);
      if (open > to) break;
      const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      for (let s = open.getTime(); s + duration * 60_000 <= close.getTime(); s += HALF_HOUR) {
        const start = new Date(s);
        const end = new Date(s + duration * 60_000);
        if (start < from || end > to) continue;
        if (blocks.some((bs) => bs.some((x) => x.start < end && x.end > start))) continue;
        const w = wallClock(start, tz).minutes;
        const e = w + duration;
        (w < lunch[1] && e > lunch[0] ? lunchy : good).push({ start, end });
      }
    }
    const slots = [...good.slice(0, count), ...lunchy.slice(0, Math.max(0, count - good.length))];
    return {
      slots: slots
        .sort((x, y) => x.start.getTime() - y.start.getTime())
        .map((s) => ({
          start: s.start.toISOString(),
          end: s.end.toISOString(),
          everyoneFree: true,
          ...(lunchy.includes(s) ? { note: 'Pendant la pause de midi' } : {}),
        })),
      ignored: people.filter((p) => !p.userId).map((p) => p.attendee),
    };
  }
}
