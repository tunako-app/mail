import { randomUUID } from 'node:crypto';
import {
  BadGatewayException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  type OnModuleInit,
} from '@nestjs/common';
import type { TunakoEvent } from '@tunako/contracts';
import { Apps, Db, Fga, Outbox, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import { Access } from '../access';
import { InboundConsumers } from '../consumers';
import { Directory } from '../directory.service';
import { Urns } from '../urns';
import { addDays, bad, forbidden, isEmail, missing } from '../util';
import { CalSync } from './cal-sync';
import { Invitations } from './invitations';
import { expandAllDay, expandTimed, type Recurrence, validZone } from './time';

export interface CalRow {
  id: string;
  name: string;
  kind: 'personal' | 'team' | 'company' | 'tasks' | 'absences';
  color: string | null;
  owner_id: string | null;
  team_id: string | null;
  read_only: boolean;
  system: boolean;
}

export interface EventRow {
  id: string;
  calendar_id: string;
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  all_day: boolean;
  start_at: Date | null;
  end_at: Date | null;
  start_date: string | null;
  end_date: string | null;
  timezone: string | null;
  recurrence: Recurrence | null;
  kind: 'event' | 'booking' | 'task-due' | 'absence';
  organizer_id: string | null;
  reminders: number[];
  call_urn: string | null;
  call_url: string | null;
  source_urn: string | null;
  cancelled: boolean;
  done: boolean;
  sequence: number;
}

export interface AttendeeRow {
  event_id: string;
  email: string;
  user_id: string | null;
  name: string | null;
  response: 'needs-action' | 'accepted' | 'declined' | 'tentative';
  organizer: boolean;
  optional: boolean;
}

type Role = 'owner' | 'editor' | 'reader';

/** The share rows that give `$1` (a user) a right: the user, one of their teams, or the whole organization. */
const MATCH = `(s.subject_type = 'user' AND s.subject_id = $1)
  OR (s.subject_type = 'team' AND s.subject_id IN (SELECT team_id FROM team_members WHERE user_id = $1))
  OR s.subject_type = 'organization'`;
const ROLE_SQL = `CASE WHEN c.owner_id = $1 THEN 'owner'
  WHEN EXISTS (SELECT 1 FROM calendar_shares s WHERE s.calendar_id = c.id AND s.role = 'editor' AND (${MATCH})) THEN 'editor'
  WHEN EXISTS (SELECT 1 FROM calendar_shares s WHERE s.calendar_id = c.id AND s.role = 'reader' AND (${MATCH})) THEN 'reader' END`;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * Calendars and events. Mail keeps them itself: the people-made ones, "Mes tâches" and the teams' "Absences" that it
 * writes from other apps' events. Who may do what is answered from the rows (and written to OpenFGA for the cards of
 * the other apps). Invitations are iMIP mail through the organizer's own mailbox.
 */
@Injectable()
export class Calendars implements OnModuleInit {
  private readonly log = new Logger('Calendars');

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly access: Access,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
    private readonly directory: Directory,
    private readonly invitations: Invitations,
    private readonly sync: CalSync,
    private readonly apps: Apps,
    private readonly consumers: InboundConsumers,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  onModuleInit(): void {
    this.consumers.followers.push({
      userKnown: (userId, name) => this.ensureUserCalendars(userId, name),
      teamChanged: async (teamId) => {
        await this.ensureAbsences(teamId);
        await this.sync.resyncShared(teamId);
      },
      other: (e) => this.follow(e),
    });
  }

  // ---- calendars ----

  async roleOf(userId: string, calendarId: string): Promise<Role | null> {
    const { rows } = await this.db.query<{ role: Role | null }>(
      `SELECT ${ROLE_SQL} AS role FROM calendars c WHERE c.id = $2`,
      [userId, calendarId],
    );
    return rows[0]?.role ?? null;
  }

  private async cal(id: string): Promise<CalRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<CalRow>('SELECT * FROM calendars WHERE id = $1', [id])).rows[0]
      : undefined;
    return row ?? forbidden();
  }

  private calView(c: CalRow, role: Role) {
    return {
      id: c.id,
      urn: this.urns.calendar(c.id),
      name: c.name,
      kind: c.kind,
      ...(c.color ? { color: c.color } : {}),
      role: c.read_only && role !== 'owner' ? 'reader' : role,
      readOnly: c.read_only,
      ownerId: c.owner_id,
    };
  }

  async list(userId: string) {
    const { rows } = await this.db.query<CalRow & { role: Role | null }>(
      `SELECT c.*, ${ROLE_SQL} AS role FROM calendars c ORDER BY CASE c.kind WHEN 'personal' THEN 0 WHEN 'tasks' THEN 1 WHEN 'team' THEN 2 WHEN 'absences' THEN 3 ELSE 4 END, c.name`,
      [userId],
    );
    return rows.filter((r) => r.role).map((r) => this.calView(r, r.role as Role));
  }

  private tuples(
    c: CalRow,
    shares: Array<{ subject_type: string; subject_id: string; role: string }>,
  ): Tuple[] {
    const object = `calendar:${c.id}`;
    const out: Tuple[] = c.owner_id ? [{ user: `user:${c.owner_id}`, relation: 'owner', object }] : [];
    for (const s of shares) {
      const user =
        s.subject_type === 'team'
          ? `team:${s.subject_id}#member`
          : s.subject_type === 'organization'
            ? `organization:${this.cfg.org}#member`
            : `user:${s.subject_id}`;
      out.push({ user, relation: s.role, object });
    }
    return out;
  }

  private async syncTuples(c: CalRow, before: Tuple[] = []): Promise<void> {
    const shares = (
      await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
        'SELECT * FROM calendar_shares WHERE calendar_id = $1',
        [c.id],
      )
    ).rows;
    const now = this.tuples(c, shares);
    const key = (t: Tuple) => `${t.user}|${t.relation}|${t.object}`;
    const keep = new Set(now.map(key));
    await this.access.remove(before.filter((t) => !keep.has(key(t))));
    await this.access.write(now);
  }

  private async currentTuples(c: CalRow): Promise<Tuple[]> {
    const shares = (
      await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
        'SELECT * FROM calendar_shares WHERE calendar_id = $1',
        [c.id],
      )
    ).rows;
    return this.tuples(c, shares);
  }

  async create(userId: string, b: Record<string, any>) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 120)
      bad('name is required (120 characters at most)');
    if (!['personal', 'team', 'company'].includes(b.kind)) bad('kind must be personal, team or company');
    if (b.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(b.color)) bad('color must look like #1a2b3c');
    if (
      b.kind !== 'personal' &&
      !(await this.access.isAdmin(userId)) &&
      !(b.kind === 'team' && (await this.isLead(userId)))
    )
      forbidden('only an admin or a team lead makes a shared calendar');
    const id = randomUUID();
    const owner = userId;
    const { rows } = await this.db.query<CalRow>(
      'INSERT INTO calendars (id, name, kind, color, owner_id, team_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
      [id, b.name.trim(), b.kind, b.color ?? null, owner, b.kind === 'team' ? (b.teamId ?? null) : null],
    );
    if (b.kind === 'team' && b.teamId)
      await this.db.query("INSERT INTO calendar_shares VALUES ($1, 'team', $2, 'editor')", [id, b.teamId]);
    if (b.kind === 'company')
      await this.db.query("INSERT INTO calendar_shares VALUES ($1, 'organization', $2, 'reader')", [
        id,
        this.cfg.org,
      ]);
    await this.syncTuples(rows[0]);
    await this.sync
      .ensureCalendar(rows[0])
      .catch((err) => this.log.warn(`calendar not made in the server: ${(err as Error).message}`));
    return this.calView(rows[0], 'owner');
  }

  private async isLead(_userId: string): Promise<boolean> {
    return false; // People's team lead is not told to Mail yet: until then only an admin makes a shared calendar.
  }

  async patch(userId: string, id: string, b: Record<string, any>) {
    const c = await this.cal(id);
    const role = await this.roleOf(userId, id);
    if (role !== 'owner') return forbidden();
    if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 120))
      bad('name must be 1 to 120 characters');
    if (b.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(b.color)) bad('color must look like #1a2b3c');
    const { rows } = await this.db.query<CalRow>(
      'UPDATE calendars SET name = coalesce($2, name), color = coalesce($3, color) WHERE id = $1 RETURNING *',
      [c.id, b.name?.trim() ?? null, b.color ?? null],
    );
    await this.sync.renameCalendar(rows[0] as never).catch(() => undefined);
    return this.calView(rows[0], 'owner');
  }

  async remove(userId: string, id: string): Promise<void> {
    const c = await this.cal(id);
    if ((await this.roleOf(userId, id)) !== 'owner') return forbidden();
    if (['tasks', 'absences'].includes(c.kind) || c.system) bad('a system calendar cannot be deleted');
    const tuples = await this.currentTuples(c);
    const events = (await this.db.query<{ id: string }>('SELECT id FROM events WHERE calendar_id = $1', [id]))
      .rows;
    await this.db.tx(async (tx) => {
      for (const e of events) await this.outbox.addDeleted(tx, this.urns.event(e.id), userId);
      await tx.query('DELETE FROM calendars WHERE id = $1', [id]);
      await this.outbox.addDeleted(tx, this.urns.calendar(id), userId);
    });
    await this.access.remove(tuples);
    await this.sync.dropCalendar(c as never);
  }

  async shares(userId: string, id: string) {
    await this.cal(id);
    if (!(await this.roleOf(userId, id))) return forbidden();
    const { rows } = await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
      'SELECT * FROM calendar_shares WHERE calendar_id = $1 ORDER BY subject_type, subject_id',
      [id],
    );
    return rows.map((r) => ({ subjectType: r.subject_type, subjectId: r.subject_id, role: r.role }));
  }

  async setShares(userId: string, id: string, list: unknown) {
    const c = await this.cal(id);
    if ((await this.roleOf(userId, id)) !== 'owner') return forbidden();
    if (!Array.isArray(list)) bad('a list of shares is expected');
    for (const s of list as Array<Record<string, string>>)
      if (
        !['user', 'team', 'organization'].includes(s?.subjectType) ||
        !s.subjectId ||
        !['reader', 'editor'].includes(s.role)
      )
        bad('a share is not valid');
    const before = await this.currentTuples(c);
    await this.db.tx(async (tx) => {
      await tx.query('DELETE FROM calendar_shares WHERE calendar_id = $1', [id]);
      for (const s of list as Array<Record<string, string>>)
        await tx.query('INSERT INTO calendar_shares VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
          id,
          s.subjectType,
          s.subjectId,
          s.role,
        ]);
    });
    await this.syncTuples(c, before);
    await this.sync
      .syncShares(id)
      .catch((err) => this.log.warn(`shares not written to the server: ${(err as Error).message}`));
    return this.shares(userId, id);
  }

  /** Makes what a person owns when they are first known: their calendar and "Mes tâches". */
  async ensureUserCalendars(userId: string, name: string): Promise<void> {
    for (const [kind, label, readOnly] of [
      ['personal', `Agenda de ${name}`, false],
      ['tasks', 'Mes tâches', true],
    ] as const) {
      const { rows } = await this.db.query<CalRow>(
        `INSERT INTO calendars (id, name, kind, owner_id, read_only, system) VALUES ($1, $2, $3, $4, $5, true) ON CONFLICT DO NOTHING RETURNING *`,
        [randomUUID(), label, kind, userId, readOnly],
      );
      if (rows[0]) await this.syncTuples(rows[0]);
    }
    // Also for an older row: the mailbox may have come after it, and the calendar in the server with it.
    for (const c of (
      await this.db.query<CalRow>(
        'SELECT * FROM calendars WHERE owner_id = $1 AND system AND jmap_id IS NULL',
        [userId],
      )
    ).rows)
      await this.sync
        .ensureCalendar(c as never)
        .catch((err) => this.log.warn(`calendar not made in the server: ${(err as Error).message}`));
  }

  async ensureAbsences(teamId: string): Promise<void> {
    const team = (await this.db.query<{ name: string }>('SELECT name FROM teams WHERE id = $1', [teamId]))
      .rows[0];
    const label = `Absences · ${team?.name ?? teamId}`;
    const { rows } = await this.db.query<CalRow>(
      `INSERT INTO calendars (id, name, kind, team_id, read_only, system) VALUES ($1, $2, 'absences', $3, true, true) ON CONFLICT (team_id) WHERE kind = 'absences' DO UPDATE SET name = $2 RETURNING *`,
      [randomUUID(), label, teamId],
    );
    await this.db.query(
      "INSERT INTO calendar_shares VALUES ($1, 'team', $2, 'reader') ON CONFLICT DO NOTHING",
      [rows[0].id, teamId],
    );
    await this.syncTuples(rows[0]);
    await this.sync
      .ensureCalendar(rows[0] as never)
      .catch((err) => this.log.warn(`absences not made in the server: ${(err as Error).message}`));
    await this.sync.syncShares(rows[0].id).catch(() => undefined);
  }

  async personalCalendarOf(userId: string): Promise<CalRow | undefined> {
    return (
      await this.db.query<CalRow>("SELECT * FROM calendars WHERE kind = 'personal' AND owner_id = $1", [
        userId,
      ])
    ).rows[0];
  }

  // ---- events: reading ----

  private async eventRow(id: string): Promise<EventRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<EventRow>('SELECT * FROM events WHERE id = $1', [id])).rows[0]
      : undefined;
    return row ?? forbidden();
  }

  private async attendees(eventId: string): Promise<AttendeeRow[]> {
    return (
      await this.db.query<AttendeeRow>(
        'SELECT * FROM event_attendees WHERE event_id = $1 ORDER BY organizer DESC, email',
        [eventId],
      )
    ).rows;
  }

  /** May this user see this event: they may view its calendar, or they are invited. */
  private async mayView(userId: string, e: EventRow): Promise<boolean> {
    if (await this.roleOf(userId, e.calendar_id)) return true;
    return (
      (
        await this.db.query('SELECT 1 FROM event_attendees WHERE event_id = $1 AND user_id = $2', [
          e.id,
          userId,
        ])
      ).rows.length > 0
    );
  }

  private async mayEdit(userId: string, e: EventRow): Promise<boolean> {
    if (e.kind === 'task-due' || e.kind === 'absence') return false;
    if (e.organizer_id === userId) return true;
    const role = await this.roleOf(userId, e.calendar_id);
    return role === 'owner' || role === 'editor';
  }

  async view(e: EventRow, userId: string, occurrence?: { start: string; end: string }) {
    const atts = await this.attendees(e.id);
    const links = (
      await this.db.query<{ id: string; urn: string; rel: string; title: string | null }>(
        'SELECT * FROM event_links WHERE event_id = $1 ORDER BY urn',
        [e.id],
      )
    ).rows;
    const role = await this.roleOf(userId, e.calendar_id);
    const mine = atts.find((a) => a.user_id === userId);
    return {
      id: e.id,
      urn: this.urns.event(e.id),
      calendarId: e.calendar_id,
      title: e.title,
      description: e.description,
      location: e.location,
      start: occurrence?.start ?? (e.all_day ? (e.start_date as string) : (iso(e.start_at) as string)),
      end: occurrence?.end ?? (e.all_day ? (e.end_date as string) : (iso(e.end_at) as string)),
      allDay: e.all_day,
      timezone: e.timezone,
      ...(occurrence ? { occurrenceStart: occurrence.start } : {}),
      recurrence: e.recurrence,
      kind: e.kind,
      organizerId: e.organizer_id,
      attendees: atts.map((a) => ({
        userId: a.user_id ?? undefined,
        email: a.email,
        name: a.name ?? undefined,
        response: a.response,
        organizer: a.organizer,
        optional: a.optional,
      })),
      reminders: e.reminders,
      call: e.call_urn && e.call_url ? { callUrn: e.call_urn, url: e.call_url } : null,
      links: await Promise.all(
        links.map(async (l) => ({
          id: l.id,
          urn: l.urn,
          rel: l.rel,
          ...(l.title ? { title: l.title } : {}),
          missingAccessUserIds: (
            await Promise.all(
              atts
                .filter((a) => a.user_id)
                .map(async (a) => ((await this.fga.canView(a.user_id as string, l.urn)) ? null : a.user_id)),
            )
          ).filter((x): x is string => !!x),
        })),
      ),
      sourceUrn: e.source_urn,
      myResponse: mine?.response ?? null,
      readOnly:
        e.kind === 'task-due' ||
        e.kind === 'absence' ||
        (!mine?.organizer && role !== 'owner' && role !== 'editor' && e.organizer_id !== userId),
    };
  }

  async getEvent(userId: string, id: string) {
    const e = await this.eventRow(id);
    if (!(await this.mayView(userId, e))) return forbidden();
    return this.view(e, userId);
  }

  /** Events in a range, recurrences expanded. Somebody else's calendar the caller has no right on shows busy blocks only. */
  async between(
    userId: string,
    q: {
      from?: string;
      to?: string;
      calendarIds?: string;
      userId?: string;
      attendee?: string;
      limit?: string;
    },
  ) {
    const from = new Date(q.from ?? '');
    const to = new Date(q.to ?? '');
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from)
      bad('from and to must be date-times, to after from');
    // A calendar view is one screen (400 days at most); the CRM timeline of a contact asks for the years around today
    // with `attendee` (the contract says "combine with a wide from and to"), still bounded: 5 years.
    const maxDays = q.attendee === undefined ? 400 : 1830;
    if (to.getTime() - from.getTime() > maxDays * 86_400_000) bad(`a range of ${maxDays} days at most`);
    const limit = Math.min(1000, Math.max(1, Number(q.limit ?? 500) || 500));
    await this.sync.pullFor(q.userId ? [userId, q.userId] : [userId]);
    const wanted = q.calendarIds ? q.calendarIds.split(',').filter(Boolean) : null;
    const attendee = q.attendee?.trim().toLowerCase();
    if (q.attendee !== undefined && (!attendee || !isEmail(attendee)))
      bad('attendee must be an email address');
    let rows =
      q.userId && q.userId !== userId
        ? await this.othersEvents(userId, q.userId, from, to)
        : await this.mineEvents(userId, wanted, from, to);
    if (attendee) {
      // A busy block hides what the event is: telling who is invited to it would give that away, so it never matches.
      const { rows: hits } = await this.db.query<{ event_id: string }>(
        'SELECT DISTINCT event_id FROM event_attendees WHERE lower(email) = $1 AND event_id = ANY($2)',
        [attendee, rows.map((r) => r.e.id)],
      );
      const invited = new Set(hits.map((h) => h.event_id));
      rows = rows.filter((r) => !r.busy && invited.has(r.e.id));
    }
    const out: Array<{ at: string; item: unknown }> = [];
    for (const { e, busy } of rows) {
      for (const occ of this.occurrences(e, from, to)) {
        const v = await this.view(e, userId, e.recurrence ? occ : undefined);
        out.push({
          at: occ.start,
          item: busy
            ? {
                id: e.id,
                urn: this.urns.event(e.id),
                calendarId: e.calendar_id,
                title: 'Occupé',
                start: occ.start,
                end: occ.end,
                allDay: e.all_day,
                kind: e.kind,
                attendees: [],
                busy: true,
                readOnly: true,
              }
            : v,
        });
      }
    }
    return out
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(0, limit)
      .map((x) => x.item);
  }

  private async mineEvents(userId: string, wanted: string[] | null, from: Date, to: Date) {
    const fromDay = from.toISOString().slice(0, 10);
    const toDay = addDays(to.toISOString().slice(0, 10), 1);
    const { rows } = await this.db.query<EventRow & { role: Role | null; invited: boolean }>(
      `SELECT e.*, ${ROLE_SQL} AS role,
         EXISTS (SELECT 1 FROM event_attendees a WHERE a.event_id = e.id AND a.user_id = $1 AND a.response <> 'declined') AS invited
       FROM events e JOIN calendars c ON c.id = e.calendar_id
       WHERE NOT e.cancelled AND (e.recurrence IS NOT NULL OR (CASE WHEN e.all_day THEN e.start_date < $3 AND e.end_date > $2 ELSE e.start_at < $5 AND e.end_at > $4 END))`,
      [userId, fromDay, toDay, from, to],
    );
    return rows
      .filter(
        (r) =>
          (r.invited || (r.role && (!wanted || wanted.includes(r.calendar_id)))) && (r.invited || r.role),
      )
      .map((e) => ({ e, busy: false }));
  }

  private async othersEvents(userId: string, otherId: string, from: Date, to: Date) {
    const { rows } = await this.db.query<EventRow & { role: Role | null }>(
      `SELECT e.*, ${ROLE_SQL} AS role FROM events e JOIN calendars c ON c.id = e.calendar_id
       WHERE NOT e.cancelled AND e.kind <> 'task-due'
         AND (c.owner_id = $2 OR EXISTS (SELECT 1 FROM event_attendees a WHERE a.event_id = e.id AND a.user_id = $2 AND a.response <> 'declined'))`,
      [userId, otherId],
    );
    void from;
    void to;
    return rows.map((e) => ({ e, busy: !e.role }));
  }

  /** The occurrences of an event inside [from, to): one for a single event, as many as the series has for a repeating one. */
  occurrences(e: EventRow, from: Date, to: Date): Array<{ start: string; end: string }> {
    if (e.all_day)
      return expandAllDay(
        e.start_date as string,
        e.end_date as string,
        e.recurrence,
        from.toISOString().slice(0, 10),
        addDays(to.toISOString().slice(0, 10), 1),
      );
    return expandTimed(e.start_at as Date, e.end_at as Date, e.timezone ?? 'UTC', e.recurrence, from, to).map(
      (o) => ({ start: o.start.toISOString(), end: o.end.toISOString() }),
    );
  }

  // ---- events: writing ----

  private parseWhen(b: Record<string, any>, old?: EventRow) {
    const allDay = b.allDay ?? old?.all_day ?? false;
    const start = b.start ?? (old ? (old.all_day ? old.start_date : iso(old.start_at)) : undefined);
    const end = b.end ?? (old ? (old.all_day ? old.end_date : iso(old.end_at)) : undefined);
    if (typeof start !== 'string' || typeof end !== 'string') bad('start and end are required');
    if (allDay) {
      if (!DAY.test(start) || !DAY.test(end)) bad('an all-day event needs dates (YYYY-MM-DD)');
      if (end <= start) bad('the end must be after the start');
      return { allDay, startDate: start, endDate: end, startAt: null, endAt: null };
    }
    const s = new Date(start);
    const e = new Date(end);
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) bad('start and end must be date-times');
    if (e <= s) bad('the end must be after the start');
    return { allDay, startDate: null, endDate: null, startAt: s, endAt: e };
  }

  private parseRecurrence(r: unknown): Recurrence | null {
    if (r === undefined || r === null) return null;
    const x = r as Record<string, any>;
    if (!['daily', 'weekly', 'monthly', 'yearly'].includes(x.freq)) bad('a bad recurrence: freq');
    if (x.interval !== undefined && (!Number.isInteger(x.interval) || x.interval < 1))
      bad('a bad recurrence: interval');
    if (
      x.byDay !== undefined &&
      (!Array.isArray(x.byDay) ||
        x.byDay.some((d: string) => !['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'].includes(d)))
    )
      bad('a bad recurrence: byDay');
    if (x.count != null && (!Number.isInteger(x.count) || x.count < 1)) bad('a bad recurrence: count');
    if (x.until != null && Number.isNaN(Date.parse(x.until))) bad('a bad recurrence: until');
    return {
      freq: x.freq,
      interval: x.interval ?? 1,
      byDay: x.byDay,
      until: x.until ?? null,
      count: x.count ?? null,
    };
  }

  /** The invitees of the body: Tunako users by id, or any address. The organizer is always one, and answered yes. */
  private async resolveAttendees(list: unknown, organizerId: string | null) {
    const input = Array.isArray(list) ? (list as Array<Record<string, any>>) : [];
    const out = new Map<
      string,
      {
        email: string;
        userId: string | null;
        name: string | null;
        organizer: boolean;
        optional: boolean;
        response: string;
      }
    >();
    const emails = input.filter((a) => !a.userId && a.email).map((a) => a.email as string);
    const known = await this.directory.userIdsByEmail(emails);
    for (const a of input) {
      let userId: string | null = a.userId ?? null;
      let email: string | null = a.email ?? null;
      if (userId && !email) email = await this.directory.addressOf(userId);
      if (!userId && email) userId = known.get(email.toLowerCase()) ?? null;
      if (!email || !isEmail(email)) bad(`an attendee has no valid address (${a.userId ?? a.email ?? '?'})`);
      const name = userId ? await this.directory.name(userId) : (a.name ?? null);
      out.set((email as string).toLowerCase(), {
        email: (email as string).toLowerCase(),
        userId,
        name,
        organizer: false,
        optional: a.optional === true,
        response: 'needs-action',
      });
    }
    if (organizerId) {
      const email = ((await this.directory.addressOf(organizerId)) ?? `${organizerId}@invalid`).toLowerCase();
      out.set(email, {
        email,
        userId: organizerId,
        name: await this.directory.name(organizerId),
        organizer: true,
        optional: false,
        response: 'accepted',
      });
    }
    return [...out.values()];
  }

  private async writeAttendees(
    tx: { query: Db['query'] },
    eventId: string,
    list: Awaited<ReturnType<Calendars['resolveAttendees']>>,
  ) {
    const old = new Map(
      (await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [eventId])).rows.map(
        (r) => [r.email, r],
      ),
    );
    await tx.query('DELETE FROM event_attendees WHERE event_id = $1', [eventId]);
    for (const a of list)
      await tx.query(
        'INSERT INTO event_attendees (event_id, email, user_id, name, response, organizer, optional) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [
          eventId,
          a.email,
          a.userId,
          a.name,
          a.organizer ? 'accepted' : (old.get(a.email)?.response ?? 'needs-action'),
          a.organizer,
          a.optional,
        ],
      );
  }

  private eventData(e: EventRow, atts: AttendeeRow[], changed?: string[]) {
    return {
      eventUrn: this.urns.event(e.id),
      calendarUrn: this.urns.calendar(e.calendar_id),
      title: e.title,
      start: e.all_day ? (e.start_date as string) : (iso(e.start_at) as string),
      end: e.all_day ? (e.end_date as string) : (iso(e.end_at) as string),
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

  private eventTuples(e: EventRow, atts: AttendeeRow[]): Tuple[] {
    const object = `event:${e.id}`;
    const out: Tuple[] = [{ user: `calendar:${e.calendar_id}`, relation: 'calendar', object }];
    if (e.organizer_id) out.push({ user: `user:${e.organizer_id}`, relation: 'organizer', object });
    for (const a of atts)
      if (a.user_id && !a.organizer) out.push({ user: `user:${a.user_id}`, relation: 'attendee', object });
    return out;
  }

  async createEvent(userId: string, auth: string, b: Record<string, any>) {
    if (typeof b.title !== 'string' || !b.title.trim()) bad('title is required');
    if (typeof b.calendarId !== 'string') bad('calendarId is required');
    const c = await this.cal(b.calendarId);
    const role = await this.roleOf(userId, c.id);
    if (role !== 'owner' && role !== 'editor') return forbidden('you cannot write in this calendar');
    if (c.read_only) return forbidden('this calendar is written by Mail from other apps');
    const when = this.parseWhen(b);
    const recurrence = this.parseRecurrence(b.recurrence);
    if (b.timezone !== undefined && !validZone(b.timezone)) bad('unknown time zone');
    const attendees = await this.resolveAttendees(b.attendees, userId);
    const id = randomUUID();
    const e = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<EventRow>(
        `INSERT INTO events (id, calendar_id, uid, title, description, location, all_day, start_at, end_at, start_date, end_date, timezone, recurrence, kind, organizer_id, reminders)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'event', $14, $15) RETURNING *`,
        [
          id,
          c.id,
          `${id}@tunako`,
          b.title.trim(),
          b.description ?? null,
          b.location ?? null,
          when.allDay,
          when.startAt,
          when.endAt,
          when.startDate,
          when.endDate,
          b.timezone ?? null,
          recurrence ? JSON.stringify(recurrence) : null,
          userId,
          b.reminders ?? [],
        ],
      );
      await this.writeAttendees(tx, id, attendees);
      const atts = (await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [id]))
        .rows;
      await this.outbox.add(
        tx,
        'app.tunako.mail.event.created',
        this.urns.event(id),
        this.eventData(rows[0], atts),
        userId,
      );
      return rows[0];
    });
    await this.access.write(this.eventTuples(e, await this.attendees(id)));
    await this.sync.pushEvent(id);
    if (b.withCall)
      await this.addCall(userId, auth, id).catch((err) =>
        this.log.warn(`no call room: ${(err as Error).message}`),
      );
    if (b.sendInvites !== false) await this.invite(await this.eventRow(id), 'REQUEST');
    return this.getEvent(userId, id);
  }

  /** Mails an iMIP message from the organizer to the invitees, as the organizer. Failures are logged, never raised. */
  private async invite(e: EventRow, method: 'REQUEST' | 'CANCEL', only?: string[]): Promise<void> {
    if (!e.organizer_id) return;
    const atts = await this.attendees(e.id);
    const to = atts.filter((a) => !a.organizer && (!only || only.includes(a.email)));
    if (to.length === 0) return;
    await this.invitations
      .send(e, atts, to, method)
      .catch((err) => this.log.warn(`invitation not sent: ${(err as Error).message}`));
  }

  async updateEvent(
    userId: string,
    auth: string,
    id: string,
    b: Record<string, any>,
    scope = 'all',
    sendUpdates = true,
  ) {
    const e = await this.eventRow(id);
    if (e.kind === 'task-due' || e.kind === 'absence')
      return forbidden('this event is written by Mail from another app');
    if (!(await this.mayEdit(userId, e))) return forbidden();
    if (scope !== 'all')
      bad('changing one occurrence or the following ones is not supported yet: use scope=all');
    const changed: string[] = [];
    const patch = { ...b };
    const when =
      patch.start !== undefined || patch.end !== undefined || patch.allDay !== undefined
        ? this.parseWhen(patch, e)
        : null;
    if (when) changed.push('time');
    if (patch.timezone !== undefined && !validZone(patch.timezone)) bad('unknown time zone');
    const recurrence = 'recurrence' in patch ? this.parseRecurrence(patch.recurrence) : e.recurrence;
    if ('recurrence' in patch) changed.push('recurrence');
    if (patch.title !== undefined) {
      if (typeof patch.title !== 'string' || !patch.title.trim()) bad('title must not be empty');
      changed.push('title');
    }
    if ('location' in patch) changed.push('location');
    if ('description' in patch) changed.push('description');
    let calendarId = e.calendar_id;
    if (patch.calendarId && patch.calendarId !== e.calendar_id) {
      const target = await this.cal(patch.calendarId);
      const r = await this.roleOf(userId, target.id);
      if ((r !== 'owner' && r !== 'editor') || target.read_only) return forbidden();
      calendarId = target.id;
    }
    const before = await this.attendees(id);
    const newAtts =
      patch.attendees !== undefined ? await this.resolveAttendees(patch.attendees, e.organizer_id) : null;
    if (newAtts) changed.push('attendees');
    const next = await this.db.tx(async (tx) => {
      const { rows } = await tx.query<EventRow>(
        `UPDATE events SET calendar_id = $2, title = coalesce($3, title), description = CASE WHEN $4 THEN $5 ELSE description END, location = CASE WHEN $6 THEN $7 ELSE location END,
           all_day = coalesce($8, all_day), start_at = CASE WHEN $9 THEN $10 ELSE start_at END, end_at = CASE WHEN $9 THEN $11 ELSE end_at END,
           start_date = CASE WHEN $9 THEN $12 ELSE start_date END, end_date = CASE WHEN $9 THEN $13 ELSE end_date END,
           timezone = coalesce($14, timezone), recurrence = $15, reminders = coalesce($16, reminders), sequence = sequence + 1, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          calendarId,
          patch.title?.trim() ?? null,
          'description' in patch,
          patch.description ?? null,
          'location' in patch,
          patch.location ?? null,
          when?.allDay ?? null,
          Boolean(when),
          when?.startAt ?? null,
          when?.endAt ?? null,
          when?.startDate ?? null,
          when?.endDate ?? null,
          patch.timezone ?? null,
          recurrence ? JSON.stringify(recurrence) : null,
          patch.reminders ?? null,
        ],
      );
      if (newAtts) await this.writeAttendees(tx, id, newAtts);
      const atts = (await tx.query<AttendeeRow>('SELECT * FROM event_attendees WHERE event_id = $1', [id]))
        .rows;
      await this.outbox.add(
        tx,
        'app.tunako.mail.event.updated',
        this.urns.event(id),
        this.eventData(rows[0], atts, changed),
        userId,
      );
      return rows[0];
    });
    const after = await this.attendees(id);
    await this.access.remove(
      this.eventTuples(e, before).filter(
        (t) => !this.eventTuples(next, after).some((n) => n.user === t.user && n.relation === t.relation),
      ),
    );
    await this.access.write(this.eventTuples(next, after));
    await this.sync.pushEvent(id);
    if (sendUpdates) {
      const gone = before
        .filter((a) => !a.organizer && !after.some((n) => n.email === a.email))
        .map((a) => a.email);
      if (gone.length)
        await this.invitations
          .send(
            next,
            before,
            before.filter((a) => gone.includes(a.email)),
            'CANCEL',
          )
          .catch((err) => this.log.warn(`cancellation not sent: ${(err as Error).message}`));
      if (
        changed.some((c) =>
          ['time', 'attendees', 'title', 'location', 'recurrence', 'description'].includes(c),
        )
      )
        await this.invite(next, 'REQUEST');
    }
    void auth;
    return this.getEvent(userId, id);
  }

  async cancelEvent(userId: string, id: string, scope = 'all', sendUpdates = true): Promise<void> {
    const e = await this.eventRow(id);
    if (!(await this.mayView(userId, e))) return forbidden();
    if (e.kind === 'task-due' || e.kind === 'absence')
      return forbidden('this event is written by Mail from another app');
    if (scope !== 'all')
      bad('cancelling one occurrence or the following ones is not supported yet: use scope=all');
    if (!(await this.mayEdit(userId, e))) {
      // An invitee's delete: it leaves their calendar and says no.
      await this.db.query(
        "UPDATE event_attendees SET response = 'declined' WHERE event_id = $1 AND user_id = $2",
        [id, userId],
      );
      await this.sync.pushEvent(id);
      await this.invitations
        .reply(e, userId, 'declined')
        .catch((err) => this.log.warn(`answer not sent: ${(err as Error).message}`));
      return;
    }
    const atts = await this.attendees(id);
    await this.db.tx(async (tx) => {
      await this.outbox.add(
        tx,
        'app.tunako.mail.event.cancelled',
        this.urns.event(id),
        this.eventData(e, atts),
        userId,
      );
      await tx.query('DELETE FROM events WHERE id = $1', [id]);
      await this.outbox.addDeleted(tx, this.urns.event(id), userId);
    });
    await this.access.remove(this.eventTuples(e, atts));
    await this.sync.removeEvent(e as never);
    if (sendUpdates)
      await this.invitations
        .send(
          { ...e, cancelled: true },
          atts,
          atts.filter((a) => !a.organizer),
          'CANCEL',
        )
        .catch((err) => this.log.warn(`cancellation not sent: ${(err as Error).message}`));
  }

  async rsvp(userId: string, id: string, b: Record<string, any>) {
    const e = await this.eventRow(id);
    if (!['accepted', 'declined', 'tentative'].includes(b.response))
      bad('response must be accepted, declined or tentative');
    if (typeof b.comment === 'string' && b.comment.length > 500) bad('comment is 500 characters at most');
    const { rowCount } = await this.db.query(
      'UPDATE event_attendees SET response = $3 WHERE event_id = $1 AND user_id = $2 AND NOT organizer',
      [id, userId, b.response],
    );
    if (!rowCount) return forbidden('you are not invited');
    await this.sync.pushEvent(id);
    await this.invitations
      .reply(e, userId, b.response, b.comment)
      .catch((err) => this.log.warn(`answer not sent: ${(err as Error).message}`));
    return this.getEvent(userId, id);
  }

  // ---- the Chat call room ----

  async addCall(userId: string, auth: string, id: string) {
    const e = await this.eventRow(id);
    if (!(await this.mayEdit(userId, e))) return forbidden();
    if (!this.apps.isEnabled('chat')) throw new ConflictException('Chat is not enabled');
    if (e.call_urn) return this.getEvent(userId, id);
    await this.access.write(this.eventTuples(e, await this.attendees(id))); // Chat asks OpenFGA whether the caller sees the event
    const chat = this.cfg.appUrls.chat.replace(/\/$/, '');
    const headers = { Authorization: auth, 'Content-Type': 'application/json' };
    const call = await fetch(`${chat}/api/calls`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ eventUrn: this.urns.event(id) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!call.ok) throw new BadGatewayException('Chat refused to make the room');
    const room = (await call.json()) as { id: string; urn: string };
    const link = await fetch(`${chat}/api/calls/${room.id}/guest-link`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    const url = link.ok ? ((await link.json()) as { url: string }).url : `${chat}/r/${room.urn}`;
    const description = `${e.description ? `${e.description}\n\n` : ''}Rejoindre l'appel : ${url}`;
    const { rows } = await this.db.query<EventRow>(
      'UPDATE events SET call_urn = $2, call_url = $3, description = $4, sequence = sequence + 1 WHERE id = $1 RETURNING *',
      [id, room.urn, url, description],
    );
    const atts = await this.attendees(id);
    await this.db.tx((tx) =>
      this.outbox.add(
        tx,
        'app.tunako.mail.event.updated',
        this.urns.event(id),
        this.eventData(rows[0], atts, ['call']),
        userId,
      ),
    );
    await this.sync.pushEvent(id);
    await this.invite(rows[0], 'REQUEST');
    return this.getEvent(userId, id);
  }

  async removeCall(userId: string, id: string) {
    const e = await this.eventRow(id);
    if (!(await this.mayEdit(userId, e))) return forbidden();
    const description = e.description?.replace(/\n*Rejoindre l'appel : \S+/, '') || null;
    const { rows } = await this.db.query<EventRow>(
      'UPDATE events SET call_urn = NULL, call_url = NULL, description = $2, sequence = sequence + 1 WHERE id = $1 RETURNING *',
      [id, description],
    );
    const atts = await this.attendees(id);
    await this.db.tx((tx) =>
      this.outbox.add(
        tx,
        'app.tunako.mail.event.updated',
        this.urns.event(id),
        this.eventData(rows[0], atts, ['call']),
        userId,
      ),
    );
    await this.sync.pushEvent(id);
    return this.getEvent(userId, id);
  }

  // ---- linked documents ----

  async addLink(userId: string, id: string, b: Record<string, any>) {
    const e = await this.eventRow(id);
    if (!(await this.mayView(userId, e))) return forbidden();
    const rel = b.rel ?? 'attachment';
    if (!['attachment', 'notes', 'other'].includes(rel)) bad('rel must be attachment, notes or other');
    if (typeof b.urn !== 'string') bad('urn is required');
    const invitee =
      (
        await this.db.query('SELECT 1 FROM event_attendees WHERE event_id = $1 AND user_id = $2', [
          id,
          userId,
        ])
      ).rows.length > 0;
    if (!(await this.mayEdit(userId, e)) && !(rel === 'notes' && invitee)) return forbidden();
    if (!(await this.fga.canView(userId, b.urn))) return forbidden('you cannot view this object');
    const linkId = randomUUID();
    const r = await this.db.query(
      'INSERT INTO event_links (id, event_id, urn, rel) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
      [linkId, id, b.urn, rel],
    );
    if (!r.rowCount) throw new ConflictException('already linked');
    const view = (await this.view(e, userId)).links.find((l) => l.id === linkId);
    return view;
  }

  async removeLink(userId: string, id: string, linkId: string): Promise<void> {
    const e = await this.eventRow(id);
    const link = (
      await this.db.query<{ rel: string }>('SELECT rel FROM event_links WHERE id = $1 AND event_id = $2', [
        /^[0-9a-f-]{36}$/.test(linkId) ? linkId : randomUUID(),
        id,
      ])
    ).rows[0];
    if (!link) return missing();
    const invitee =
      (
        await this.db.query('SELECT 1 FROM event_attendees WHERE event_id = $1 AND user_id = $2', [
          id,
          userId,
        ])
      ).rows.length > 0;
    if (!(await this.mayEdit(userId, e)) && !(link.rel === 'notes' && invitee)) return forbidden();
    await this.db.query('DELETE FROM event_links WHERE id = $1', [linkId]);
  }

  // ---- what the other apps tell the calendar ----

  async follow(event: TunakoEvent): Promise<void> {
    const d = event.data as Record<string, any>;
    switch (event.type) {
      case 'app.tunako.tasks.task.created':
        if (d.assigneeId && d.dueOn) await this.taskDue(d.taskUrn, d.assigneeId, d.title, d.dueOn);
        return;
      case 'app.tunako.tasks.task.assigned':
        if (d.previousAssigneeId) await this.dropTask(d.taskUrn, d.previousAssigneeId);
        if (d.assigneeId && d.dueOn) await this.taskDue(d.taskUrn, d.assigneeId, d.title, d.dueOn);
        return;
      case 'app.tunako.tasks.task.due.changed':
        if (!d.assigneeId) return;
        if (d.dueOn) await this.taskDue(d.taskUrn, d.assigneeId, d.title, d.dueOn);
        else await this.dropTask(d.taskUrn, d.assigneeId);
        return;
      case 'app.tunako.tasks.task.updated':
        for (const r of (
          await this.db.query<{ id: string }>(
            "UPDATE events SET title = $2, done = $3, updated_at = now() WHERE source_urn = $1 AND kind = 'task-due' RETURNING id",
            [d.taskUrn, d.title, d.status === 'done'],
          )
        ).rows)
          await this.sync.pushEvent(r.id);
        return;
      case 'app.tunako.tasks.task.completed':
        await this.db.query(
          "UPDATE events SET done = true, updated_at = now() WHERE source_urn = $1 AND kind = 'task-due'",
          [d.taskUrn],
        );
        return;
      case 'app.tunako.tasks.task.deleted':
        await this.deleteEvents("source_urn = $1 AND kind = 'task-due'", [event.subject]);
        return;
      case 'app.tunako.people.leave.approved':
        if (d.userId) await this.absence(d.leaveUrn, d.userId, d.startDate, d.endDate);
        return;
      case 'app.tunako.people.leave.cancelled':
        await this.deleteEvents("source_urn = $1 AND kind = 'absence'", [d.leaveUrn]);
        return;
      default:
    }
  }

  /** The due date of a task as an all-day event in the assignee's "Mes tâches", moved when the date changes (O-011). */
  private async taskDue(taskUrn: string, userId: string, title: string, dueOn: string): Promise<void> {
    await this.dropTask(taskUrn, userId);
    const cal = (
      await this.db.query<CalRow>("SELECT * FROM calendars WHERE kind = 'tasks' AND owner_id = $1", [userId])
    ).rows[0];
    if (!cal) {
      this.log.warn(
        `no "Mes tâches" for ${userId} yet: the due date of ${taskUrn} will come with the next change`,
      );
      return;
    }
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO events (id, calendar_id, uid, title, all_day, start_date, end_date, kind, source_urn, organizer_id)
       VALUES ($1, $2, $3, $4, true, $5, $6, 'task-due', $7, $8)`,
      [id, cal.id, `${id}@tunako`, title, dueOn, addDays(dueOn, 1), taskUrn, userId],
    );
    await this.sync.pushEvent(id);
  }

  /** Deletes events here and in the calendar server. */
  private async deleteEvents(where: string, params: unknown[]): Promise<void> {
    const { rows } = await this.db.query<{ jmap_account: string | null; jmap_id: string | null }>(
      `DELETE FROM events WHERE ${where} RETURNING jmap_account, jmap_id`,
      params,
    );
    for (const r of rows) await this.sync.removeEvent(r);
  }

  private async dropTask(taskUrn: string, userId: string): Promise<void> {
    await this.deleteEvents(
      "calendar_id IN (SELECT id FROM calendars WHERE owner_id = $2) AND source_urn = $1 AND kind = 'task-due'",
      [taskUrn, userId],
    );
  }

  /** An approved leave is an all-day "absent" in the Absences calendar of each team of the person. */
  private async absence(leaveUrn: string, userId: string, startDate: string, endDate: string): Promise<void> {
    await this.deleteEvents("source_urn = $1 AND kind = 'absence'", [leaveUrn]);
    const name = await this.directory.name(userId);
    const { rows: teams } = await this.db.query<{ team_id: string }>(
      'SELECT team_id FROM team_members WHERE user_id = $1',
      [userId],
    );
    for (const t of teams) {
      await this.ensureAbsences(t.team_id);
      const cal = (
        await this.db.query<CalRow>("SELECT * FROM calendars WHERE kind = 'absences' AND team_id = $1", [
          t.team_id,
        ])
      ).rows[0];
      const id = randomUUID();
      await this.db.query(
        `INSERT INTO events (id, calendar_id, uid, title, all_day, start_date, end_date, kind, source_urn, organizer_id)
         VALUES ($1, $2, $3, $4, true, $5, $6, 'absence', $7, $8)`,
        [id, cal.id, `${id}@tunako`, `${name} · absent(e)`, startDate, addDays(endDate, 1), leaveUrn, userId],
      );
      await this.sync.pushEvent(id);
    }
    // Absences count as busy in the planner, whatever the teams: a person with no team still shows away.
    if (teams.length === 0) this.log.debug(`${userId} has no team: the absence is in no team calendar`);
  }

  // ---- the search of events ----

  async search(userId: string, q: string, limit: number) {
    const { rows } = await this.db.query<EventRow & { role: Role | null }>(
      `SELECT e.*, ${ROLE_SQL} AS role FROM events e JOIN calendars c ON c.id = e.calendar_id
       WHERE NOT e.cancelled AND (e.title ILIKE $2 OR e.description ILIKE $2 OR e.location ILIKE $2)
       ORDER BY coalesce(e.start_at, e.start_date::timestamptz) DESC LIMIT 200`,
      [userId, `%${q.replace(/[%_]/g, '\\$&')}%`],
    );
    const out = [];
    for (const e of rows) {
      if (!e.role && !(await this.mayView(userId, e))) continue;
      out.push({
        id: e.id,
        urn: this.urns.event(e.id),
        type: 'event' as const,
        title: e.title,
        excerpt: [e.location, e.description].filter(Boolean).join(' · ').slice(0, 280),
        date: e.all_day ? `${e.start_date}T00:00:00.000Z` : iso(e.start_at),
      });
      if (out.length >= limit) break;
    }
    return out;
  }
}
