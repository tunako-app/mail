import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Db, Outbox, type Tuple } from '@tunako/nest';
import { Access } from '../access';
import { Directory } from '../directory.service';
import { Domains } from '../domains.service';
import { Mailboxes } from '../mailboxes.service';
import { Settings } from '../settings';
import { Stalwart } from '../stalwart/stalwart';
import { Urns } from '../urns';
import { addDays } from '../util';
import type { AttendeeRow, CalRow, EventRow } from './calendar.service';
import { type Recurrence, wallClock, zonedInstant } from './time';

/** One object of Stalwart's JMAP calendars, as far as Mail reads it (JSCalendar). */
export interface JsEvent {
  id: string;
  uid: string;
  title?: string;
  description?: string | null;
  start: string;
  duration?: string;
  timeZone?: string | null;
  showWithoutTime?: boolean;
  updated?: string;
  status?: string;
  calendarIds?: Record<string, boolean>;
  recurrenceRule?: {
    frequency: string;
    interval?: number;
    byDay?: Array<{ day: string }>;
    until?: string;
    count?: number;
  } | null;
  recurrenceRules?: Array<{
    frequency: string;
    interval?: number;
    byDay?: Array<{ day: string }>;
    until?: string;
    count?: number;
  }>;
  locations?: Record<string, { name?: string }>;
  participants?: Record<
    string,
    { name?: string; email?: string; roles?: Record<string, boolean>; participationStatus?: string }
  >;
  alerts?: Record<string, { trigger?: { offset?: string } }>;
}

const DURATION = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;
const pad = (n: number) => String(n).padStart(2, '0');
const localString = (day: string, minutes: number) =>
  `${day}T${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}:00`;

/** An ISO 8601 duration in seconds. */
export function durationSeconds(d: string): number {
  const m = DURATION.exec(d);
  if (!m) return 3600;
  return (
    Number(m[1] ?? 0) * 604800 +
    Number(m[2] ?? 0) * 86400 +
    Number(m[3] ?? 0) * 3600 +
    Number(m[4] ?? 0) * 60 +
    Number(m[5] ?? 0)
  );
}

/** The JSCalendar of an event row. `calendarId` is the id of the calendar in Stalwart. */
export function toJs(e: EventRow, atts: AttendeeRow[], calendarId: string): Record<string, unknown> {
  const tz = e.timezone ?? 'UTC';
  const js: Record<string, unknown> = {
    '@type': 'Event',
    uid: e.uid,
    title: e.title,
    description: e.description || null,
    calendarIds: { [calendarId]: true },
    status: e.cancelled ? 'cancelled' : 'confirmed',
    locations: e.location ? { l: { '@type': 'Location', name: e.location } } : null,
    alerts: e.reminders.length
      ? Object.fromEntries(
          e.reminders.map((m, i) => [
            `a${i}`,
            {
              '@type': 'Alert',
              trigger: { '@type': 'OffsetTrigger', offset: `-PT${m}M`, relativeTo: 'start' },
              action: 'display',
            },
          ]),
        )
      : null,
  };
  if (e.all_day) {
    const days = Math.round(
      (Date.parse(e.end_date as string) - Date.parse(e.start_date as string)) / 86_400_000,
    );
    Object.assign(js, {
      showWithoutTime: true,
      start: `${e.start_date}T00:00:00`,
      duration: `P${days}D`,
      timeZone: null,
    });
  } else {
    const w = wallClock(e.start_at as Date, tz);
    const minutes = Math.round(((e.end_at as Date).getTime() - (e.start_at as Date).getTime()) / 60_000);
    Object.assign(js, {
      showWithoutTime: false,
      start: localString(w.day, w.minutes),
      duration: `PT${minutes}M`,
      timeZone: tz,
    });
  }
  const r = e.recurrence;
  js.recurrenceRule = r
    ? {
        frequency: r.freq,
        interval: r.interval ?? 1,
        ...(r.byDay?.length ? { byDay: r.byDay.map((d) => ({ day: d.toLowerCase() })) } : {}),
        ...(r.count ? { count: r.count } : {}),
        ...(r.until
          ? (() => {
              const w = wallClock(new Date(r.until), tz);
              return { until: localString(w.day, w.minutes) };
            })()
          : {}),
      }
    : null;
  const organizer = atts.find((a) => a.organizer);
  js.participants =
    atts.length > 1 && organizer
      ? Object.fromEntries(
          atts.map((a, i) => [
            `p${i}`,
            {
              '@type': 'Participant',
              name: a.name ?? a.email,
              email: a.email,
              roles: a.organizer ? { owner: true, attendee: true } : { attendee: true },
              participationStatus: a.response,
              ...(a.organizer ? {} : { expectReply: true }),
              sendTo: { imip: `mailto:${a.email}` },
            },
          ]),
        )
      : null;
  js.replyTo = organizer && atts.length > 1 ? { imip: `mailto:${organizer.email}` } : null;
  return js;
}

export interface Parsed {
  title: string;
  description: string | null;
  location: string | null;
  allDay: boolean;
  startAt: Date | null;
  endAt: Date | null;
  startDate: string | null;
  endDate: string | null;
  timezone: string | null;
  recurrence: Recurrence | null;
  reminders: number[];
  cancelled: boolean;
  participants: Array<{
    email: string;
    name: string | null;
    organizer: boolean;
    response: AttendeeRow['response'];
  }>;
}

/** What a JSCalendar event says, as Mail's fields (the other direction of {@link toJs}). */
export function fromJs(js: JsEvent): Parsed {
  const allDay = js.showWithoutTime === true;
  const tz = js.timeZone ?? (allDay ? null : 'UTC');
  const day = js.start.slice(0, 10);
  const minutes = Number(js.start.slice(11, 13) || 0) * 60 + Number(js.start.slice(14, 16) || 0);
  const seconds = durationSeconds(js.duration ?? 'PT0S');
  const startAt = allDay ? null : zonedInstant(day, minutes, tz as string);
  const r = js.recurrenceRule ?? js.recurrenceRules?.[0] ?? null;
  const freq =
    r && ['daily', 'weekly', 'monthly', 'yearly'].includes(r.frequency)
      ? (r.frequency as Recurrence['freq'])
      : null;
  const until =
    r?.until && !allDay
      ? zonedInstant(
          r.until.slice(0, 10),
          Number(r.until.slice(11, 13)) * 60 + Number(r.until.slice(14, 16)),
          tz as string,
        ).toISOString()
      : r?.until
        ? `${r.until.slice(0, 10)}T00:00:00.000Z`
        : null;
  return {
    title: js.title || '(sans titre)',
    description: js.description || null,
    location: Object.values(js.locations ?? {})[0]?.name ?? null,
    allDay,
    startAt,
    endAt: startAt ? new Date(startAt.getTime() + seconds * 1000) : null,
    startDate: allDay ? day : null,
    endDate: allDay ? addDays(day, Math.max(1, Math.round(seconds / 86400))) : null,
    timezone: allDay ? null : (js.timeZone ?? null),
    recurrence: freq
      ? {
          freq,
          interval: r?.interval ?? 1,
          ...(r?.byDay?.length
            ? { byDay: r.byDay.map((d) => d.day.toUpperCase().slice(0, 2)) as Recurrence['byDay'] }
            : {}),
          until,
          count: r?.count ?? null,
        }
      : null,
    reminders: Object.values(js.alerts ?? {})
      .map((a) => /^-PT(\d+)M$/.exec(a.trigger?.offset ?? '')?.[1])
      .filter((m): m is string => !!m)
      .map(Number),
    cancelled: js.status === 'cancelled',
    participants: Object.values(js.participants ?? {})
      .filter((p) => p.email)
      .map((p) => ({
        email: (p.email as string).toLowerCase(),
        name: p.name ?? null,
        organizer: p.roles?.owner === true,
        response: (['accepted', 'declined', 'tentative'].includes(p.participationStatus ?? '')
          ? p.participationStatus
          : 'needs-action') as AttendeeRow['response'],
      })),
  };
}

const READ = { mayReadItems: true, mayReadFreeBusy: true };
const WRITE = { ...READ, mayWriteAll: true, mayWriteOwn: true, mayUpdatePrivate: true, mayRSVP: true };

/**
 * Where Mail keeps calendars and address books in Stalwart, and how they are shared. A person's own live in their
 * account (so their CalDAV and CardDAV client finds them); team, company, absence and shared ones live in one service
 * account and are shared, account by account, with whoever has a right (Stalwart shares between accounts).
 */
@Injectable()
export class StalwartHome {
  private service?: Promise<string>;

  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly boxes: Mailboxes,
    private readonly domains: Domains,
    private readonly settings: Settings,
  ) {}

  /** The account that holds the shared calendars and address books, made on first use. */
  serviceAccount(): Promise<string> {
    this.service ??= (async () => {
      const saved = await this.settings.raw<string | null>('shared-account', null);
      if (saved) return saved;
      const domain = await this.domains.primary();
      if (!domain) throw new Error('no mail domain yet');
      const id =
        (await this.sw.findAccount('tunako-shared', domain.stalwart_id as string)) ??
        (await this.sw.createAccount('tunako-shared', domain.stalwart_id as string, {
          description: 'Agendas et carnets partagés',
        }));
      await this.settings.save('shared-account', id);
      return id;
    })().catch((err) => {
      this.service = undefined;
      throw err;
    });
    return this.service;
  }

  /** The Stalwart account of a person's mailbox, or null before it exists. */
  async accountOf(userId: string): Promise<string | null> {
    return (await this.boxes.byUser(userId))?.stalwart_id ?? null;
  }

  /** `shareWith` of a calendar or address book: the Stalwart account of every user that has a right, and what it is. */
  async grants(
    shares: Array<{ subject_type: string; subject_id: string; role: string }>,
    ownerAccount: string,
    owner: string | null,
    readOnly: boolean,
    kind: 'calendar' | 'book',
  ) {
    const users = new Map<string, 'reader' | 'editor'>();
    const add = (u: string, role: 'reader' | 'editor') =>
      users.set(u, users.get(u) === 'editor' ? 'editor' : role);
    for (const s of shares) {
      const role = readOnly ? 'reader' : (s.role as 'reader' | 'editor');
      if (s.subject_type === 'user') add(s.subject_id, role);
      else if (s.subject_type === 'team')
        for (const r of (
          await this.db.query<{ user_id: string }>('SELECT user_id FROM team_members WHERE team_id = $1', [
            s.subject_id,
          ])
        ).rows)
          add(r.user_id, role);
      else
        for (const r of (
          await this.db.query<{ user_id: string }>('SELECT user_id FROM mailboxes WHERE user_id IS NOT NULL')
        ).rows)
          add(r.user_id, role);
    }
    if (owner && !readOnly) add(owner, 'editor');
    const out: Record<string, Record<string, boolean>> = {};
    for (const [user, role] of users) {
      const account = await this.accountOf(user);
      if (!account || account === ownerAccount) continue;
      const rights = role === 'editor' ? WRITE : READ;
      out[account] =
        kind === 'calendar'
          ? { ...rights }
          : { mayRead: true, ...(role === 'editor' ? { mayWrite: true } : {}) };
    }
    return out;
  }
}

/**
 * The bridge between Mail's calendars and Stalwart. Every change Mail makes is written to Stalwart's JMAP calendars
 * (and so served over CalDAV); before Mail reads, it takes in what changed in Stalwart (an event made or moved in a
 * phone's calendar). The tables of Mail are the index of that, and the home of what Stalwart cannot hold.
 */
@Injectable()
export class CalSync {
  private readonly log = new Logger('CalSync');
  private readonly pulled = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly home: StalwartHome,
    private readonly directory: Directory,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
    private readonly access: Access,
  ) {}

  // ---- calendars ----

  /** The calendar in Stalwart that holds a Mail calendar, made when missing. */
  async ensureCalendar(
    c: CalRow & { jmap_account?: string | null; jmap_id?: string | null },
  ): Promise<{ account: string; id: string } | null> {
    if (c.jmap_account && c.jmap_id) return { account: c.jmap_account, id: c.jmap_id };
    const own = (c.kind === 'personal' || c.kind === 'tasks') && c.owner_id;
    const account = own ? await this.home.accountOf(c.owner_id as string) : await this.home.serviceAccount();
    if (!account) return null;
    let id: string;
    if (c.kind === 'personal' && c.system) {
      const list = await this.sw.one<{ list: Array<{ id: string; isDefault: boolean }> }>([
        'Calendar/get',
        { accountId: account, properties: ['isDefault'] },
      ]);
      id = (list.list.find((x) => x.isDefault) ?? list.list[0]).id;
      await this.sw.one(['Calendar/set', { accountId: account, update: { [id]: { name: c.name } } }]);
    } else {
      const r = await this.sw.one<{ created: { c: { id: string } } }>([
        'Calendar/set',
        { accountId: account, create: { c: { name: c.name, ...(c.color ? { color: c.color } : {}) } } },
      ]);
      id = r.created.c.id;
    }
    await this.db.query('UPDATE calendars SET jmap_account = $2, jmap_id = $3 WHERE id = $1', [
      c.id,
      account,
      id,
    ]);
    await this.syncShares(c.id);
    return { account, id };
  }

  async syncShares(calendarId: string): Promise<void> {
    const c = (
      await this.db.query<CalRow & { jmap_account: string | null; jmap_id: string | null }>(
        'SELECT * FROM calendars WHERE id = $1',
        [calendarId],
      )
    ).rows[0];
    if (!c?.jmap_id || !c.jmap_account) return;
    const shares = (
      await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
        'SELECT subject_type, subject_id, role FROM calendar_shares WHERE calendar_id = $1',
        [calendarId],
      )
    ).rows;
    const shareWith = await this.home.grants(shares, c.jmap_account, c.owner_id, c.read_only, 'calendar');
    await this.sw.one([
      'Calendar/set',
      {
        accountId: c.jmap_account,
        update: { [c.jmap_id]: { shareWith: Object.keys(shareWith).length ? shareWith : null } },
      },
    ]);
  }

  /** A team or the organization changed: the calendars shared with it follow. */
  async resyncShared(teamId?: string): Promise<void> {
    const { rows } = await this.db.query<{ calendar_id: string }>(
      "SELECT DISTINCT calendar_id FROM calendar_shares WHERE subject_type = 'organization' OR ($1::text IS NOT NULL AND subject_type = 'team' AND subject_id = $1)",
      [teamId ?? null],
    );
    for (const r of rows)
      await this.syncShares(r.calendar_id).catch((err) =>
        this.log.warn(`shares of ${r.calendar_id}: ${(err as Error).message}`),
      );
  }

  async renameCalendar(c: CalRow & { jmap_account?: string | null; jmap_id?: string | null }): Promise<void> {
    if (!c.jmap_id || !c.jmap_account) return;
    await this.sw.one([
      'Calendar/set',
      {
        accountId: c.jmap_account,
        update: { [c.jmap_id]: { name: c.name, ...(c.color ? { color: c.color } : {}) } },
      },
    ]);
  }

  async dropCalendar(c: { jmap_account: string | null; jmap_id: string | null }): Promise<void> {
    if (c.jmap_id && c.jmap_account)
      await this.sw
        .one([
          'Calendar/set',
          { accountId: c.jmap_account, destroy: [c.jmap_id], onDestroyRemoveEvents: true },
        ])
        .catch((err) => this.log.warn(`calendar not removed: ${(err as Error).message}`));
  }

  // ---- events: Mail to Stalwart ----

  /** Writes (or rewrites) an event in Stalwart. Never throws: a calendar server that is down must not lose the event. */
  async pushEvent(eventId: string): Promise<void> {
    try {
      const e = (
        await this.db.query<EventRow & { jmap_account: string | null; jmap_id: string | null }>(
          'SELECT * FROM events WHERE id = $1',
          [eventId],
        )
      ).rows[0];
      if (!e) return;
      const c = (
        await this.db.query<CalRow & { jmap_account: string | null; jmap_id: string | null }>(
          'SELECT * FROM calendars WHERE id = $1',
          [e.calendar_id],
        )
      ).rows[0];
      const target = await this.ensureCalendar(c);
      if (!target) return;
      const atts = (
        await this.db.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [eventId])
      ).rows;
      const js = toJs(e, atts, target.id);
      if (e.jmap_id && e.jmap_account === target.account) {
        await this.sw.one(['CalendarEvent/set', { accountId: target.account, update: { [e.jmap_id]: js } }]);
      } else {
        if (e.jmap_id && e.jmap_account)
          await this.sw
            .one(['CalendarEvent/set', { accountId: e.jmap_account, destroy: [e.jmap_id] }])
            .catch(() => undefined);
        const r = await this.sw.one<{ created: { e: { id: string } } }>([
          'CalendarEvent/set',
          { accountId: target.account, create: { e: js } },
        ]);
        await this.db.query('UPDATE events SET jmap_account = $2, jmap_id = $3 WHERE id = $1', [
          eventId,
          target.account,
          r.created.e.id,
        ]);
        e.jmap_id = r.created.e.id;
      }
      const back = await this.sw.one<{ list: Array<{ updated?: string }> }>([
        'CalendarEvent/get',
        { accountId: target.account, ids: [e.jmap_id as string], properties: ['updated'] },
      ]);
      await this.db.query('UPDATE events SET jmap_updated = $2 WHERE id = $1', [
        eventId,
        back.list[0]?.updated ?? new Date().toISOString(),
      ]);
    } catch (err) {
      this.log.warn(`event ${eventId} not written to the calendar server: ${(err as Error).message}`);
    }
  }

  async removeEvent(e: { jmap_account: string | null; jmap_id: string | null }): Promise<void> {
    if (!e.jmap_id || !e.jmap_account) return;
    await this.sw
      .one(['CalendarEvent/set', { accountId: e.jmap_account, destroy: [e.jmap_id] }])
      .catch((err) => this.log.warn(`event not removed: ${(err as Error).message}`));
  }

  // ---- events: Stalwart to Mail ----

  /** Takes in the changes made in Stalwart (a phone, Thunderbird) in the accounts of these users and in the shared one. */
  async pullFor(userIds: string[]): Promise<void> {
    const accounts = new Set<string>();
    for (const u of userIds) {
      const a = await this.home.accountOf(u);
      if (a) accounts.add(a);
    }
    accounts.add(await this.home.serviceAccount().catch(() => ''));
    for (const a of accounts)
      if (a) await this.pull(a).catch((err) => this.log.warn(`pull ${a}: ${(err as Error).message}`));
  }

  async pull(account: string): Promise<void> {
    if (Date.now() - (this.pulled.get(account) ?? 0) < 2000) return;
    this.pulled.set(account, Date.now());
    const cals = (
      await this.db.query<CalRow & { jmap_id: string }>(
        'SELECT * FROM calendars WHERE jmap_account = $1 AND jmap_id IS NOT NULL',
        [account],
      )
    ).rows;
    if (cals.length === 0) return;
    const byJmap = new Map(cals.map((c) => [c.jmap_id, c]));
    const q = await this.sw.call([
      ['CalendarEvent/query', { accountId: account }, 'q'],
      [
        'CalendarEvent/get',
        { accountId: account, '#ids': { resultOf: 'q', name: 'CalendarEvent/query', path: '/ids' } },
        'g',
      ],
    ]);
    const list = q[1][1].list as JsEvent[];
    const seen = new Set<string>();
    for (const js of list) {
      seen.add(js.id);
      const cal = Object.keys(js.calendarIds ?? {})
        .map((k) => byJmap.get(k))
        .find(Boolean);
      if (!cal) continue;
      await this.apply(account, cal, js).catch((err) =>
        this.log.warn(`event ${js.uid} not taken in: ${(err as Error).message}`),
      );
    }
    // What was in Stalwart and no longer is was deleted there (only the events people make: the others Mail rewrites).
    const gone = (
      await this.db.query<EventRow & { jmap_account: string | null; jmap_id: string | null }>(
        "SELECT e.* FROM events e WHERE e.jmap_account = $1 AND e.jmap_id IS NOT NULL AND e.kind IN ('event', 'booking')",
        [account],
      )
    ).rows.filter((e) => !seen.has(e.jmap_id as string));
    for (const e of gone) {
      const atts = (
        await this.db.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [e.id])
      ).rows;
      await this.db.tx(async (tx) => {
        await this.outbox.add(
          tx,
          'app.tunako.mail.event.cancelled',
          this.urns.event(e.id),
          this.eventData(e, atts),
          e.organizer_id ?? 'system',
        );
        await tx.query('DELETE FROM events WHERE id = $1', [e.id]);
        await this.outbox.addDeleted(tx, this.urns.event(e.id), e.organizer_id ?? 'system');
      });
    }
  }

  private eventData(e: EventRow, atts: AttendeeRow[], changed?: string[]) {
    return {
      eventUrn: this.urns.event(e.id),
      calendarUrn: this.urns.calendar(e.calendar_id),
      title: e.title,
      start: e.all_day ? (e.start_date as string) : (e.start_at as Date).toISOString(),
      end: e.all_day ? (e.end_date as string) : (e.end_at as Date).toISOString(),
      allDay: e.all_day,
      timezone: e.all_day ? null : (e.timezone ?? 'UTC'),
      organizerId: e.organizer_id ?? 'system',
      attendeeUserIds: atts.filter((a) => a.user_id && !a.organizer).map((a) => a.user_id as string),
      externalAttendees: atts.filter((a) => !a.user_id).length,
      callUrn: e.call_urn,
      kind: (e.kind === 'booking' ? 'booking' : 'event') as 'event' | 'booking',
      ...(changed ? { changed: changed as never } : {}),
      refs: [],
    };
  }

  /** One event of Stalwart into Mail's tables: made there, or changed there since Mail last wrote or read it. */
  private async apply(account: string, cal: CalRow, js: JsEvent): Promise<void> {
    const known = (
      await this.db.query<EventRow & { jmap_updated: Date | null }>('SELECT * FROM events WHERE uid = $1', [
        js.uid,
      ])
    ).rows[0];
    const updated = js.updated ? new Date(js.updated) : new Date();
    if (known?.jmap_updated && updated.getTime() <= known.jmap_updated.getTime()) return;
    const p = fromJs(js);
    const emails = p.participants.map((x) => x.email);
    const users = await this.directory.userIdsByEmail(emails);
    if (!known) {
      const id = randomUUID();
      const owner = cal.owner_id;
      const e = await this.db.tx(async (tx) => {
        const { rows } = await tx.query<EventRow>(
          `INSERT INTO events (id, calendar_id, uid, title, description, location, all_day, start_at, end_at, start_date, end_date, timezone, recurrence, kind, organizer_id, reminders, cancelled, jmap_account, jmap_id, jmap_updated)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'event', $14, $15, $16, $17, $18, $19) RETURNING *`,
          [
            id,
            cal.id,
            js.uid,
            p.title,
            p.description,
            p.location,
            p.allDay,
            p.startAt,
            p.endAt,
            p.startDate,
            p.endDate,
            p.timezone,
            p.recurrence ? JSON.stringify(p.recurrence) : null,
            owner,
            p.reminders,
            p.cancelled,
            account,
            js.id,
            updated,
          ],
        );
        await this.writeAttendees(tx, id, p.participants, users);
        const atts = (await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [id]))
          .rows;
        await this.outbox.add(
          tx,
          'app.tunako.mail.event.created',
          this.urns.event(id),
          this.eventData(rows[0], atts),
          owner ?? 'system',
        );
        return { row: rows[0], atts };
      });
      await this.access.write(this.tuples(e.row, e.atts));
      return;
    }
    const before = known;
    const changed: string[] = [];
    if (before.title !== p.title) changed.push('title');
    if ((before.location ?? null) !== p.location) changed.push('location');
    if ((before.description ?? null) !== p.description) changed.push('description');
    const sameTime =
      before.all_day === p.allDay &&
      before.start_at?.getTime() === p.startAt?.getTime() &&
      before.end_at?.getTime() === p.endAt?.getTime() &&
      before.start_date === p.startDate &&
      before.end_date === p.endDate;
    if (!sameTime) changed.push('time');
    if (JSON.stringify(before.recurrence ?? null) !== JSON.stringify(p.recurrence))
      changed.push('recurrence');
    const row = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<EventRow>(
        `UPDATE events SET title = $2, description = $3, location = $4, all_day = $5, start_at = $6, end_at = $7, start_date = $8, end_date = $9, timezone = $10,
           recurrence = $11, reminders = $12, cancelled = $13, jmap_account = $14, jmap_id = $15, jmap_updated = $16, updated_at = now() WHERE id = $1 RETURNING *`,
        [
          known.id,
          p.title,
          p.description,
          p.location,
          p.allDay,
          p.startAt,
          p.endAt,
          p.startDate,
          p.endDate,
          p.timezone,
          p.recurrence ? JSON.stringify(p.recurrence) : null,
          p.reminders,
          p.cancelled,
          account,
          js.id,
          updated,
        ],
      );
      if (p.participants.length) await this.writeAttendees(tx, known.id, p.participants, users);
      if (changed.length && (known.kind === 'event' || known.kind === 'booking')) {
        const atts = (
          await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [known.id])
        ).rows;
        await this.outbox.add(
          tx,
          'app.tunako.mail.event.updated',
          this.urns.event(known.id),
          this.eventData(rows[0], atts, changed),
          known.organizer_id ?? 'system',
        );
      }
      return rows[0];
    });
    void row;
  }

  private async writeAttendees(
    tx: { query: Db['query'] },
    eventId: string,
    parts: Parsed['participants'],
    users: Map<string, string>,
  ) {
    await tx.query('DELETE FROM event_attendees WHERE event_id = $1', [eventId]);
    for (const a of parts)
      await tx.query(
        'INSERT INTO event_attendees (event_id, email, user_id, name, response, organizer) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING',
        [
          eventId,
          a.email,
          users.get(a.email) ?? null,
          a.name,
          a.organizer ? 'accepted' : a.response,
          a.organizer,
        ],
      );
  }

  private tuples(e: EventRow, atts: AttendeeRow[]): Tuple[] {
    const object = `event:${e.id}`;
    const out: Tuple[] = [{ user: `calendar:${e.calendar_id}`, relation: 'calendar', object }];
    if (e.organizer_id) out.push({ user: `user:${e.organizer_id}`, relation: 'organizer', object });
    for (const a of atts)
      if (a.user_id && !a.organizer) out.push({ user: `user:${a.user_id}`, relation: 'attendee', object });
    return out;
  }
}
