import { randomBytes, randomUUID } from 'node:crypto';
import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Db, Outbox, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Access } from '../access';
import { Availability } from '../calendar/availability';
import { CalSync } from '../calendar/cal-sync';
import { type AttendeeRow, Calendars, type EventRow } from '../calendar/calendar.service';
import { calendar as ics } from '../calendar/ics';
import { icsOf } from '../calendar/invitations';
import { validZone, wallClock, zonedInstant } from '../calendar/time';
import { Directory } from '../directory.service';
import { Mailboxes } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { Settings } from '../settings';
import { Urns } from '../urns';
import { addDays, bad, cursorOf, forbidden, isEmail, offsetOf } from '../util';

interface PageRow {
  id: string;
  host_id: string;
  name: string;
  slug: string;
  description: string | null;
  duration_minutes: number;
  buffer_minutes: number;
  max_per_day: number | null;
  min_notice_hours: number;
  cancel_until_hours: number;
  allow_client_changes: boolean;
  windows: Array<{ day: string; start: string; end: string }>;
  timezone: string;
  calendar_id: string | null;
  create_crm_contact: boolean;
  with_call: boolean;
  published: boolean;
}

interface BookingRow {
  id: string;
  page_id: string;
  event_id: string | null;
  start_at: Date;
  end_at: Date;
  guest_name: string;
  guest_email: string;
  note: string | null;
  status: 'booked' | 'cancelled' | 'moved';
  token: string;
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HM = /^\d{2}:\d{2}$/;
const minutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));
const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

/** A tiny rate limiter by address: the public calls have no sign-in, so this is what stops a script. */
export class RateLimit {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly perMinute: number,
    private readonly now: () => number = Date.now,
  ) {}

  hit(key: string): void {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - 60_000);
    if (recent.length >= this.perMinute)
      throw new HttpException({ statusCode: 429, error: 'too-many-requests' }, HttpStatus.TOO_MANY_REQUESTS, {
        cause: { retryAfter: 30 },
      });
    recent.push(t);
    this.hits.set(key, recent);
  }
}

/**
 * Booking pages (MAIL-034 to 036): a host's availability windows, minus anything in any of their calendars, offered
 * to a client with no account. A booking is an event in the host's calendar, a confirmation mail with three links,
 * and `app.tunako.mail.booking.created` for the CRM. The slot is held by a unique index: the second client gets 409.
 */
@Injectable()
export class Booking {
  private readonly log = new Logger('Booking');
  readonly limiter = new RateLimit(60);

  constructor(
    private readonly db: Db,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
    private readonly access: Access,
    private readonly calendars: Calendars,
    private readonly availability: Availability,
    private readonly sync: CalSync,
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly directory: Directory,
    private readonly settings: Settings,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  // ---- the host's pages ----

  private publicUrl = (slug: string) => `${this.cfg.appUrls.mail.replace(/\/$/, '')}/rdv/${slug}`;

  private async view(p: PageRow) {
    const month = new Date();
    const { rows } = await this.db.query<{ n: string }>(
      "SELECT count(*) n FROM bookings WHERE page_id = $1 AND status <> 'cancelled' AND start_at >= date_trunc('month', now()) AND start_at < date_trunc('month', now()) + interval '1 month'",
      [p.id],
    );
    void month;
    return {
      id: p.id,
      hostId: p.host_id,
      name: p.name,
      slug: p.slug,
      description: p.description ?? undefined,
      durationMinutes: p.duration_minutes,
      bufferMinutes: p.buffer_minutes,
      maxPerDay: p.max_per_day,
      minNoticeHours: p.min_notice_hours,
      cancelUntilHours: p.cancel_until_hours,
      allowClientChanges: p.allow_client_changes,
      windows: p.windows,
      timezone: p.timezone,
      calendarId: p.calendar_id ?? undefined,
      createCrmContact: p.create_crm_contact,
      withCall: p.with_call,
      published: p.published,
      publicUrl: this.publicUrl(p.slug),
      bookingsThisMonth: Number(rows[0].n),
    };
  }

  private async mine(userId: string, id: string): Promise<PageRow> {
    const p = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<PageRow>('SELECT * FROM booking_pages WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!p || p.host_id !== userId) return forbidden();
    return p;
  }

  async list(userId: string) {
    return Promise.all(
      (
        await this.db.query<PageRow>('SELECT * FROM booking_pages WHERE host_id = $1 ORDER BY name', [userId])
      ).rows.map((p) => this.view(p)),
    );
  }

  private async fields(userId: string, b: Record<string, any>, old?: PageRow) {
    const pick = <T>(key: string, fallback: T): T => (b[key] !== undefined ? (b[key] as T) : fallback);
    const duration = pick('durationMinutes', old?.duration_minutes ?? 30);
    if (![15, 30, 45, 60, 90].includes(duration)) bad('durationMinutes must be 15, 30, 45, 60 or 90');
    const buffer = pick('bufferMinutes', old?.buffer_minutes ?? 0);
    if (![0, 10, 15, 30].includes(buffer)) bad('bufferMinutes must be 0, 10, 15 or 30');
    const windows = pick('windows', old?.windows ?? []);
    if (!Array.isArray(windows)) bad('windows must be a list');
    for (const w of windows) {
      if (!DAYS.includes(w?.day) || !HM.test(w?.start ?? '') || !HM.test(w?.end ?? ''))
        bad('a window is not valid');
      if (minutes(w.end) <= minutes(w.start)) bad('a window ends before it starts');
    }
    const tz = pick('timezone', old?.timezone ?? 'Europe/Paris');
    if (!validZone(tz)) bad('unknown time zone');
    const maxPerDay = pick('maxPerDay', old?.max_per_day ?? null);
    if (maxPerDay !== null && (!Number.isInteger(maxPerDay) || maxPerDay < 1))
      bad('maxPerDay must be 1 or more');
    for (const k of ['minNoticeHours', 'cancelUntilHours'])
      if (b[k] !== undefined && (!Number.isInteger(b[k]) || b[k] < 0)) bad(`${k} must be 0 or more`);
    let calendarId = pick<string | null>('calendarId', old?.calendar_id ?? null);
    if (!calendarId) calendarId = (await this.calendars.personalCalendarOf(userId))?.id ?? null;
    else {
      const role = await this.calendars.roleOf(userId, calendarId);
      if (role !== 'owner' && role !== 'editor') return forbidden('you cannot write in this calendar');
    }
    return {
      duration,
      buffer,
      windows,
      tz,
      maxPerDay,
      calendarId,
      minNotice: pick('minNoticeHours', old?.min_notice_hours ?? 24),
      cancelUntil: pick('cancelUntilHours', old?.cancel_until_hours ?? 24),
      allowChanges: pick('allowClientChanges', old?.allow_client_changes ?? true),
      crm: pick('createCrmContact', old?.create_crm_contact ?? false),
      call: pick('withCall', old?.with_call ?? false),
      published: pick('published', old?.published ?? false),
    };
  }

  private slugOf(name: string): string {
    const base = name
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50);
    return `${base || 'rdv'}-${randomBytes(2).toString('hex')}`;
  }

  async create(userId: string, b: Record<string, any>) {
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    const slug = b.slug ?? this.slugOf(b.name);
    if (!/^[a-z0-9-]{3,60}$/.test(slug)) bad('slug must be 3 to 60 characters: a-z, 0-9 and -');
    const f = await this.fields(userId, b);
    try {
      const { rows } = await this.db.query<PageRow>(
        `INSERT INTO booking_pages (id, host_id, name, slug, description, duration_minutes, buffer_minutes, max_per_day, min_notice_hours, cancel_until_hours,
           allow_client_changes, windows, timezone, calendar_id, create_crm_contact, with_call, published)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *`,
        [
          randomUUID(),
          userId,
          b.name.trim(),
          slug,
          b.description ?? null,
          f.duration,
          f.buffer,
          f.maxPerDay,
          f.minNotice,
          f.cancelUntil,
          f.allowChanges,
          JSON.stringify(f.windows),
          f.tz,
          f.calendarId,
          f.crm,
          f.call,
          f.published,
        ],
      );
      return this.view(rows[0]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ConflictException('the slug is used');
      throw err;
    }
  }

  async get(userId: string, id: string) {
    return this.view(await this.mine(userId, id));
  }

  async patch(userId: string, id: string, b: Record<string, any>) {
    const old = await this.mine(userId, id);
    if (b.slug !== undefined && !/^[a-z0-9-]{3,60}$/.test(b.slug))
      bad('slug must be 3 to 60 characters: a-z, 0-9 and -');
    if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim())) bad('name must not be empty');
    const f = await this.fields(userId, b, old);
    try {
      const { rows } = await this.db.query<PageRow>(
        `UPDATE booking_pages SET name = $2, slug = $3, description = $4, duration_minutes = $5, buffer_minutes = $6, max_per_day = $7, min_notice_hours = $8,
           cancel_until_hours = $9, allow_client_changes = $10, windows = $11, timezone = $12, calendar_id = $13, create_crm_contact = $14, with_call = $15, published = $16
         WHERE id = $1 RETURNING *`,
        [
          id,
          b.name?.trim() ?? old.name,
          b.slug ?? old.slug,
          'description' in b ? b.description : old.description,
          f.duration,
          f.buffer,
          f.maxPerDay,
          f.minNotice,
          f.cancelUntil,
          f.allowChanges,
          JSON.stringify(f.windows),
          f.tz,
          f.calendarId,
          f.crm,
          f.call,
          f.published,
        ],
      );
      return this.view(rows[0]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new ConflictException('the slug is used');
      throw err;
    }
  }

  /** Future bookings are cancelled and each client mailed; the events leave the host's calendar. */
  async remove(userId: string, id: string): Promise<void> {
    const p = await this.mine(userId, id);
    const { rows } = await this.db.query<BookingRow>(
      "SELECT * FROM bookings WHERE page_id = $1 AND status <> 'cancelled' AND start_at > now()",
      [id],
    );
    for (const r of rows)
      await this.cancelRow(p, r, 'host').catch((err) =>
        this.log.warn(`cancel on delete: ${(err as Error).message}`),
      );
    await this.db.query('DELETE FROM booking_pages WHERE id = $1', [id]);
  }

  async bookings(
    userId: string,
    id: string,
    q: { from?: string; status?: string; limit?: string; cursor?: string },
  ) {
    await this.mine(userId, id);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const offset = offsetOf(q.cursor);
    const { rows } = await this.db.query<BookingRow>(
      `SELECT * FROM bookings WHERE page_id = $1 AND ($2::timestamptz IS NULL OR start_at >= $2) AND ($3::text IS NULL OR status = $3) ORDER BY start_at LIMIT $4 OFFSET $5`,
      [id, q.from ?? null, q.status ?? null, limit + 1, offset],
    );
    return {
      items: rows.slice(0, limit).map((b) => ({
        id: b.id,
        bookingPageId: id,
        eventUrn: b.event_id ? this.urns.event(b.event_id) : null,
        start: b.start_at.toISOString(),
        end: b.end_at.toISOString(),
        guestName: b.guest_name,
        guestEmail: b.guest_email,
        note: b.note,
        status: b.status,
      })),
      nextCursor: rows.length > limit ? cursorOf(offset + limit) : null,
    };
  }

  // ---- what a client sees ----

  private async openPage(slug: string): Promise<PageRow> {
    const p = (await this.db.query<PageRow>('SELECT * FROM booking_pages WHERE slug = $1', [slug])).rows[0];
    if (!p?.published) throw new NotFoundException();
    return p;
  }

  async publicPage(ip: string, slug: string) {
    this.limiter.hit(ip);
    const p = await this.openPage(slug);
    const s = await this.settings.admin();
    return {
      name: p.name,
      description: p.description,
      durationMinutes: p.duration_minutes,
      hostName: await this.directory.name(p.host_id),
      companyName: s.branding.companyName ?? this.cfg.org,
      location: null,
      timezone: p.timezone,
      ...(s.branding.accentColor ? { accentColor: s.branding.accentColor } : {}),
      logoUrl: null,
    };
  }

  /** The slots a page offers between two days: its windows, spaced by duration + buffer, minus the host's busy time. */
  private async slotsOf(
    p: PageRow,
    fromDay: string,
    toDay: string,
    ignore?: string,
  ): Promise<Array<{ start: Date; end: Date }>> {
    const dur = p.duration_minutes * 60_000;
    const step = (p.duration_minutes + p.buffer_minutes) * 60_000;
    const from = zonedInstant(fromDay, 0, p.timezone);
    const to = zonedInstant(addDays(toDay, 1), 0, p.timezone);
    const busy = (
      await this.availability.busyBlocks(
        p.host_id,
        new Date(from.getTime() - 86_400_000),
        new Date(to.getTime() + 86_400_000),
      )
    ).filter((b) => b.state !== 'tentative');
    const booked = (
      await this.db.query<{ start_at: Date; end_at: Date }>(
        "SELECT start_at, end_at FROM bookings WHERE page_id = $1 AND status IN ('booked', 'moved') AND start_at < $3 AND end_at > $2 AND ($4::uuid IS NULL OR id <> $4)",
        [p.id, from, to, ignore ?? null],
      )
    ).rows;
    const earliest = Date.now() + p.min_notice_hours * 3_600_000;
    const perDay = new Map<string, number>();
    for (const b of booked) {
      const d = wallClock(b.start_at, p.timezone).day;
      perDay.set(d, (perDay.get(d) ?? 0) + 1);
    }
    const out: Array<{ start: Date; end: Date }> = [];
    for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
      if (p.max_per_day !== null && (perDay.get(day) ?? 0) >= p.max_per_day) continue;
      const dow = DAYS[new Date(`${day}T12:00:00Z`).getUTCDay()];
      for (const w of p.windows.filter((x) => x.day === dow)) {
        const open = zonedInstant(day, minutes(w.start), p.timezone).getTime();
        const close = zonedInstant(day, minutes(w.end), p.timezone).getTime();
        for (let s = open; s + dur <= close; s += step) {
          const start = new Date(s);
          const end = new Date(s + dur);
          const pad = p.buffer_minutes * 60_000;
          if (s < earliest) continue;
          if (busy.some((x) => x.start.getTime() < end.getTime() + pad && x.end.getTime() > s - pad))
            continue;
          if (booked.some((x) => x.start_at < new Date(end.getTime() + pad) && x.end_at > new Date(s - pad)))
            continue;
          out.push({ start, end });
        }
      }
    }
    return out;
  }

  async publicSlots(ip: string, slug: string, from?: string, to?: string) {
    this.limiter.hit(ip);
    const p = await this.openPage(slug);
    const today = wallClock(new Date(), p.timezone).day;
    const fromDay = from ?? today;
    const toDay = to ?? addDays(fromDay, 14);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDay) || !/^\d{4}-\d{2}-\d{2}$/.test(toDay) || toDay < fromDay)
      bad('from and to must be dates, to not before from');
    if ((Date.parse(toDay) - Date.parse(fromDay)) / 86_400_000 > 31) bad('a range of 31 days at most');
    return (await this.slotsOf(p, fromDay, toDay)).map((s) => ({
      start: s.start.toISOString(),
      end: s.end.toISOString(),
    }));
  }

  // ---- booking, cancelling, moving ----

  private tokenView(b: BookingRow, p: PageRow, host: string) {
    return {
      token: b.token,
      status: b.status,
      start: b.start_at.toISOString(),
      end: b.end_at.toISOString(),
      pageName: p.name,
      hostName: host,
      canChange:
        p.allow_client_changes &&
        b.status !== 'cancelled' &&
        b.start_at.getTime() - Date.now() >= p.cancel_until_hours * 3_600_000,
      slug: p.slug,
    };
  }

  private base = () => this.cfg.appUrls.mail.replace(/\/$/, '');

  async book(ip: string, slug: string, b: Record<string, any>) {
    this.limiter.hit(ip);
    const p = await this.openPage(slug);
    if (b.website) return {}; // a hidden field only a bot fills: a silent success
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 120)
      bad('name is required (120 characters at most)');
    if (!isEmail(b.email)) bad('email must be an address');
    if (typeof b.note === 'string' && b.note.length > 1000) bad('note is 1000 characters at most');
    const start = new Date(b.start);
    if (Number.isNaN(start.getTime())) bad('start must be a date-time');
    const day = wallClock(start, p.timezone).day;
    const slot = (await this.slotsOf(p, day, day)).find((s) => s.start.getTime() === start.getTime());
    if (!slot) bad('this slot is not one the page offers, or it starts before the minimum notice');
    const email = (b.email as string).toLowerCase();
    const upcoming = await this.db.query(
      "SELECT 1 FROM bookings WHERE page_id = $1 AND lower(guest_email) = $2 AND status IN ('booked', 'moved') AND start_at > now()",
      [p.id, email],
    );
    if ((upcoming.rowCount ?? 0) >= 3)
      throw new ConflictException({
        statusCode: 409,
        error: 'too-many',
        message: 'three upcoming bookings on this page at most',
      });

    const host = await this.directory.name(p.host_id);
    const eventId = randomUUID();
    const token = randomBytes(24).toString('base64url');
    const calendarId = p.calendar_id ?? (await this.calendars.personalCalendarOf(p.host_id))?.id;
    if (!calendarId) throw new NotFoundException();
    let row: BookingRow;
    try {
      row = await this.db.tx(async (tx) => {
        const { rows } = await tx.query<BookingRow>(
          'INSERT INTO bookings (id, page_id, event_id, start_at, end_at, guest_name, guest_email, note, token) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *',
          [randomUUID(), p.id, null, slot.start, slot.end, b.name.trim(), email, b.note ?? null, token],
        );
        const hostEmail = (
          (await this.directory.addressOf(p.host_id)) ?? `${p.host_id}@invalid`
        ).toLowerCase();
        await tx.query(
          `INSERT INTO events (id, calendar_id, uid, title, description, all_day, start_at, end_at, timezone, kind, organizer_id)
           VALUES ($1, $2, $3, $4, $5, false, $6, $7, $8, 'booking', $9)`,
          [
            eventId,
            calendarId,
            `${eventId}@tunako`,
            `${p.name} · ${b.name.trim()}`,
            b.note ?? null,
            slot.start,
            slot.end,
            p.timezone,
            p.host_id,
          ],
        );
        await tx.query(
          "INSERT INTO event_attendees (event_id, email, user_id, name, response, organizer) VALUES ($1, $2, $3, $4, 'accepted', true)",
          [eventId, hostEmail, p.host_id, host],
        );
        await tx.query(
          "INSERT INTO event_attendees (event_id, email, name, response) VALUES ($1, $2, $3, 'accepted')",
          [eventId, email, b.name.trim()],
        );
        await tx.query('UPDATE bookings SET event_id = $2 WHERE id = $1', [row0(rows), eventId]);
        const ev = (await tx.query<EventRow>('SELECT * FROM events WHERE id = $1', [eventId])).rows[0];
        const atts = (
          await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [eventId])
        ).rows;
        await this.outbox.add(
          tx,
          'app.tunako.mail.booking.created',
          this.urns.event(eventId),
          {
            eventUrn: this.urns.event(eventId),
            bookingPageId: p.id,
            bookingPageName: p.name,
            hostId: p.host_id,
            start: slot.start.toISOString(),
            end: slot.end.toISOString(),
            timezone: p.timezone,
            guestName: b.name.trim(),
            guestEmail: email,
            createCrmContact: p.create_crm_contact,
            refs: [],
          },
          p.host_id,
        );
        await this.outbox.add(
          tx,
          'app.tunako.mail.event.created',
          this.urns.event(eventId),
          {
            eventUrn: this.urns.event(eventId),
            calendarUrn: this.urns.calendar(calendarId),
            title: ev.title,
            start: slot.start.toISOString(),
            end: slot.end.toISOString(),
            allDay: false,
            timezone: p.timezone,
            organizerId: p.host_id,
            attendeeUserIds: [],
            externalAttendees: atts.filter((a) => !a.user_id).length,
            callUrn: null,
            kind: 'booking',
            refs: [],
          },
          p.host_id,
        );
        return { ...rows[0], event_id: eventId };
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new ConflictException({ statusCode: 409, error: 'slot-taken', message: 'somebody was faster' });
      throw err;
    }
    await this.access.write([
      { user: `calendar:${calendarId}`, relation: 'calendar', object: `event:${eventId}` },
      { user: `user:${p.host_id}`, relation: 'organizer', object: `event:${eventId}` },
    ]);
    await this.sync.pushEvent(eventId);
    await this.mailConfirmation(p, row, host, 'Confirmation').catch((err) =>
      this.log.warn(`confirmation not sent: ${(err as Error).message}`),
    );
    return this.tokenView(row, p, host);
  }

  private async mailConfirmation(
    p: PageRow,
    b: BookingRow,
    host: string,
    head: 'Confirmation' | 'Annulation' | 'Rendez-vous déplacé',
  ) {
    const box = await this.boxes.byUser(p.host_id);
    if (!box) return;
    const when = `${b.start_at.toISOString().replace('T', ' ').slice(0, 16)} UTC (${p.timezone})`;
    const links = `${this.base()}/rdv/b/${b.token}`;
    const body =
      head === 'Annulation'
        ? `<p>Votre rendez-vous « ${esc(p.name)} » avec ${esc(host)} prévu ${when} est annulé.</p>`
        : `<p>Votre rendez-vous « ${esc(p.name)} » avec ${esc(host)} : <b>${when}</b>.</p><ul><li><a href="${links}">Voir le rendez-vous</a></li><li><a href="${links}/cancel">Annuler</a></li><li><a href="${links}/reschedule">Déplacer</a></li></ul>`;
    const ev = b.event_id
      ? (await this.db.query<EventRow>('SELECT * FROM events WHERE id = $1', [b.event_id])).rows[0]
      : undefined;
    const atts = b.event_id
      ? (await this.db.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [b.event_id]))
          .rows
      : [];
    await this.store.send(box.stalwart_id, {
      from: { name: box.name, email: box.address },
      to: [{ name: b.guest_name, email: b.guest_email }],
      cc: [],
      bcc: [],
      subject: `${head} : ${p.name}`,
      html: body,
      text:
        head === 'Annulation'
          ? `Votre rendez-vous ${p.name} est annulé.`
          : `Rendez-vous ${p.name} : ${when}\nVoir : ${links}\nAnnuler : ${links}/cancel\nDéplacer : ${links}/reschedule`,
      ...(ev
        ? {
            calendar: ics(
              [icsOf({ ...ev, cancelled: head === 'Annulation' }, atts)],
              head === 'Annulation' ? 'CANCEL' : 'REQUEST',
            ),
          }
        : {}),
    });
  }

  private async byToken(token: string): Promise<{ b: BookingRow; p: PageRow }> {
    const b = (await this.db.query<BookingRow>('SELECT * FROM bookings WHERE token = $1', [token])).rows[0];
    if (!b) throw new NotFoundException();
    return {
      b,
      p: (await this.db.query<PageRow>('SELECT * FROM booking_pages WHERE id = $1', [b.page_id])).rows[0],
    };
  }

  async publicBooking(ip: string, token: string) {
    this.limiter.hit(ip);
    const { b, p } = await this.byToken(token);
    return this.tokenView(b, p, await this.directory.name(p.host_id));
  }

  private tooLate(p: PageRow, b: BookingRow): boolean {
    return !p.allow_client_changes || b.start_at.getTime() - Date.now() < p.cancel_until_hours * 3_600_000;
  }

  async cancel(ip: string, token: string) {
    this.limiter.hit(ip);
    const { b, p } = await this.byToken(token);
    if (b.status === 'cancelled') return this.tokenView(b, p, await this.directory.name(p.host_id));
    if (this.tooLate(p, b))
      throw new ConflictException({
        statusCode: 409,
        error: 'too-late',
        message: 'the cancellation delay is over',
      });
    return this.cancelRow(p, b, 'client');
  }

  private async cancelRow(p: PageRow, b: BookingRow, by: 'client' | 'host') {
    const host = await this.directory.name(p.host_id);
    let gone: { jmap_account: string | null; jmap_id: string | null } | null = null;
    await this.db.tx(async (tx) => {
      await tx.query("UPDATE bookings SET status = 'cancelled' WHERE id = $1", [b.id]);
      if (b.event_id) {
        const ev = (await tx.query<EventRow>('SELECT * FROM events WHERE id = $1', [b.event_id])).rows[0];
        if (ev) {
          const atts = (
            await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [b.event_id])
          ).rows;
          await this.outbox.add(
            tx,
            'app.tunako.mail.event.cancelled',
            this.urns.event(ev.id),
            {
              eventUrn: this.urns.event(ev.id),
              calendarUrn: this.urns.calendar(ev.calendar_id),
              title: ev.title,
              start: (ev.start_at as Date).toISOString(),
              end: (ev.end_at as Date).toISOString(),
              allDay: false,
              timezone: ev.timezone,
              organizerId: p.host_id,
              attendeeUserIds: [],
              externalAttendees: atts.filter((a) => !a.user_id).length,
              callUrn: null,
              kind: 'booking',
              refs: [],
            },
            by === 'host' ? p.host_id : 'system',
          );
          const removed = await tx.query<{ jmap_account: string | null; jmap_id: string | null }>(
            'DELETE FROM events WHERE id = $1 RETURNING jmap_account, jmap_id',
            [b.event_id],
          );
          gone = removed.rows[0] ?? null;
          await this.outbox.addDeleted(tx, this.urns.event(ev.id), by === 'host' ? p.host_id : 'system');
        }
      }
    });
    if (gone) await this.sync.removeEvent(gone);
    const done = { ...b, status: 'cancelled' as const };
    await this.mailConfirmation(p, { ...done, event_id: null }, host, 'Annulation').catch((err) =>
      this.log.warn(`cancellation not sent: ${(err as Error).message}`),
    );
    if (by === 'client')
      await this.mailHost(p, b, 'Rendez-vous annulé par le client').catch((err) =>
        this.log.warn(`host not told: ${(err as Error).message}`),
      );
    return this.tokenView(done, p, host);
  }

  private async mailHost(p: PageRow, b: BookingRow, subject: string) {
    const box = await this.boxes.byUser(p.host_id);
    if (!box) return;
    await this.store.send(box.stalwart_id, {
      from: { name: 'Tunako Mail', email: box.address },
      to: [{ name: box.name, email: box.address }],
      cc: [],
      bcc: [],
      subject: `${subject} : ${p.name}`,
      html: `<p>${esc(b.guest_name)} (${esc(b.guest_email)}) : ${b.start_at.toISOString()}.</p>`,
      text: `${b.guest_name} (${b.guest_email}) : ${b.start_at.toISOString()}.`,
    });
  }

  async reschedule(ip: string, token: string, body: Record<string, any>) {
    this.limiter.hit(ip);
    const { b, p } = await this.byToken(token);
    if (b.status === 'cancelled') throw new NotFoundException();
    if (this.tooLate(p, b))
      throw new ConflictException({ statusCode: 409, error: 'too-late', message: 'the delay is over' });
    const start = new Date(body.start);
    if (Number.isNaN(start.getTime())) bad('start must be a date-time');
    const day = wallClock(start, p.timezone).day;
    const slot = (await this.slotsOf(p, day, day, b.id)).find((s) => s.start.getTime() === start.getTime());
    if (!slot) bad('this slot is not one the page offers');
    let next: BookingRow;
    try {
      next = await this.db.tx(async (tx) => {
        const { rows } = await tx.query<BookingRow>(
          "UPDATE bookings SET start_at = $2, end_at = $3, status = 'moved' WHERE id = $1 RETURNING *",
          [b.id, slot.start, slot.end],
        );
        if (b.event_id)
          await tx.query(
            'UPDATE events SET start_at = $2, end_at = $3, sequence = sequence + 1, updated_at = now() WHERE id = $1',
            [b.event_id, slot.start, slot.end],
          );
        return rows[0];
      });
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new ConflictException({ statusCode: 409, error: 'slot-taken', message: 'somebody was faster' });
      throw err;
    }
    if (next.event_id) await this.sync.pushEvent(next.event_id);
    const host = await this.directory.name(p.host_id);
    await this.mailConfirmation(p, next, host, 'Rendez-vous déplacé').catch((err) =>
      this.log.warn(`confirmation not sent: ${(err as Error).message}`),
    );
    await this.mailHost(p, next, 'Rendez-vous déplacé').catch(() => undefined);
    return this.tokenView(next, p, host);
  }
}

const row0 = (rows: BookingRow[]) => rows[0].id;
