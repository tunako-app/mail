import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventData, TunakoEvent } from '@tunako/contracts';
import { Db, Events, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Mailboxes } from './mailboxes.service';
import { Me } from './me.service';
import { idOfUrn, Urns } from './urns';

export const INBOUND_DURABLE = 'mail-inbound';

/** Hooks other parts of the app plug into, so this file knows the events and not every feature. */
export interface Followers {
  /** A person is known (their user id): make what they own (personal calendar, address book). */
  userKnown?(userId: string, name: string): Promise<void>;
  /** What People says about a person changed: the company directory follows. */
  personChanged?(employeeUrn: string): Promise<void>;
  /** The members of a team changed: lists and shared calendars follow. */
  teamChanged?(teamId: string): Promise<void>;
  /** A person left: their mailbox is redirected and archived later. */
  departed?(userId: string, d: EventData<'app.tunako.people.employee.left'>): Promise<void>;
  /** An event of another app that Mail follows (tasks, leave). */
  other?(event: TunakoEvent): Promise<void>;
}

/**
 * What the other apps tell Mail. A new employee gets a mailbox; ID's account binds it to the user; People's
 * teams keep the lists; a leave switches the out-of-office reply on; a task's due date lands in a calendar. Every
 * handler runs in the kit's inbox transaction, and is idempotent anyway: a redelivery changes nothing.
 */
@Injectable()
export class InboundConsumers implements OnModuleInit {
  private readonly log = new Logger('InboundConsumers');
  readonly followers: Followers[] = [];

  constructor(
    private readonly events: Events,
    private readonly outbox: Outbox,
    private readonly db: Db,
    private readonly boxes: Mailboxes,
    private readonly me: Me,
    private readonly urns: Urns,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.events.subscribe({
      durable: INBOUND_DURABLE,
      subjects: [
        'app.tunako.people.employee.joined',
        'app.tunako.people.employee.updated',
        'app.tunako.people.employee.left',
        'app.tunako.people.employee.team.changed',
        'app.tunako.people.team.created',
        'app.tunako.people.team.updated',
        'app.tunako.people.leave.approved',
        'app.tunako.people.leave.cancelled',
        'app.tunako.id.user.created',
        'app.tunako.id.user.disabled',
        'app.tunako.id.user.enabled',
        'app.tunako.tasks.task.created',
        'app.tunako.tasks.task.assigned',
        'app.tunako.tasks.task.due.changed',
        'app.tunako.tasks.task.updated',
        'app.tunako.tasks.task.completed',
        'app.tunako.tasks.task.deleted',
      ],
      handler: (e, tx) => this.handle(e, tx),
    });
  }

  async handle(event: TunakoEvent, tx: PoolClient): Promise<void> {
    const d = event.data as never;
    switch (event.type) {
      case 'app.tunako.people.employee.joined':
        return this.joined(d, (event as { tunakoactor?: string }).tunakoactor ?? 'system');
      case 'app.tunako.people.employee.updated':
        return this.updated(d);
      case 'app.tunako.people.employee.left':
        return this.left(d);
      case 'app.tunako.people.employee.team.changed':
        return this.teamChanged(d);
      case 'app.tunako.people.team.created':
      case 'app.tunako.people.team.updated':
        return this.team(d);
      case 'app.tunako.people.leave.approved': {
        const l = d as EventData<'app.tunako.people.leave.approved'>;
        if (l.userId) await this.me.leaveApproved(l.userId, l.startDate, l.endDate);
        break;
      }
      case 'app.tunako.people.leave.cancelled': {
        const l = d as EventData<'app.tunako.people.leave.cancelled'>;
        if (l.userId) await this.me.leaveCancelled(l.userId);
        break;
      }
      case 'app.tunako.id.user.created':
        return this.userCreated(d);
      case 'app.tunako.id.user.disabled':
      case 'app.tunako.id.user.enabled':
        return;
      default:
        break;
    }
    for (const f of this.followers) await f.other?.(event);
    void tx;
  }

  private teamIds(urns: string[] | undefined | null): string[] {
    return (urns ?? []).map(idOfUrn);
  }

  /** An arrival: the directory learns the person, and the mailbox is made (`prenom.nom@domain`). */
  private async joined(d: EventData<'app.tunako.people.employee.joined'>, actor: string): Promise<void> {
    const teams = this.teamIds(d.teamUrns?.length ? d.teamUrns : d.teamUrn ? [d.teamUrn] : []);
    await this.upsertPerson(
      d.employeeUrn,
      d.userId,
      d.name,
      d.email ?? null,
      d.jobTitle,
      teams,
      d.managerId ?? null,
    );
    if (d.type === 'guest') return;
    let failure: string | null = null;
    let mailboxUrn: string | null = null;
    try {
      const { row } = await this.boxes.providePersonal(
        { userId: d.userId, employeeUrn: d.employeeUrn, name: d.name, email: d.email },
        actor,
      );
      mailboxUrn = this.urns.mailbox(row.id);
    } catch (err) {
      failure = (err as Error).message;
      this.log.warn(`no mailbox for ${d.employeeUrn}: ${failure}`);
    }
    for (const f of this.followers) await f.personChanged?.(d.employeeUrn); // now with the address of the mailbox
    await this.db.tx((c) =>
      this.outbox.add(
        c,
        'app.tunako.mail.lifecycle.reported',
        d.employeeUrn,
        {
          employeeUrn: d.employeeUrn,
          phase: 'arrival',
          status: failure ? 'failed' : 'done',
          reason: failure,
          ...(mailboxUrn ? { urns: { mailbox: mailboxUrn } } : {}),
          refs: [],
        },
        actor,
      ),
    );
  }

  private async upsertPerson(
    employeeUrn: string,
    userId: string | null,
    name: string,
    email: string | null,
    jobTitle: string,
    teams: string[],
    managerId: string | null,
  ): Promise<void> {
    await this.db.query(
      `INSERT INTO directory (employee_urn, user_id, name, email, job_title, team_ids, manager_id, employee_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (employee_urn) DO UPDATE SET user_id = coalesce($2, directory.user_id), name = $3, email = coalesce($4, directory.email),
         job_title = $5, team_ids = $6, manager_id = $7, active = true`,
      [employeeUrn, userId, name, email, jobTitle, teams, managerId, idOfUrn(employeeUrn)],
    );
    if (userId) await this.known(userId, name, teams);
    for (const f of this.followers) await f.personChanged?.(employeeUrn);
  }

  /** A person has a user id: their team memberships, and what they own, follow. */
  private async known(userId: string, name: string, teams: string[]): Promise<void> {
    const before = (
      await this.db.query<{ team_id: string }>('SELECT team_id FROM team_members WHERE user_id = $1', [
        userId,
      ])
    ).rows.map((r) => r.team_id);
    await this.db.query('DELETE FROM team_members WHERE user_id = $1 AND NOT (team_id = ANY($2))', [
      userId,
      teams,
    ]);
    for (const t of teams)
      await this.db.query(
        'INSERT INTO team_members (team_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [t, userId],
      );
    for (const f of this.followers) await f.userKnown?.(userId, name);
    for (const t of new Set([...before, ...teams])) await this.changed(t);
  }

  private async changed(teamId: string): Promise<void> {
    for (const f of this.followers) await f.teamChanged?.(teamId);
  }

  private async updated(d: EventData<'app.tunako.people.employee.updated'>): Promise<void> {
    const x = d as unknown as {
      employeeUrn: string;
      userId?: string | null;
      name?: string;
      jobTitle?: string;
      email?: string | null;
    };
    const { rows } = await this.db.query<{
      name: string;
      job_title: string;
      email: string | null;
      user_id: string | null;
    }>('SELECT name, job_title, email, user_id FROM directory WHERE employee_urn = $1', [x.employeeUrn]);
    if (!rows[0]) return;
    await this.db.query(
      'UPDATE directory SET name = $2, job_title = $3, email = coalesce($4, email), user_id = coalesce($5, user_id) WHERE employee_urn = $1',
      [
        x.employeeUrn,
        x.name ?? rows[0].name,
        x.jobTitle ?? rows[0].job_title,
        x.email ?? null,
        x.userId ?? null,
      ],
    );
    for (const f of this.followers) await f.personChanged?.(x.employeeUrn);
  }

  private async teamChanged(d: EventData<'app.tunako.people.employee.team.changed'>): Promise<void> {
    const after = this.teamIds(d.teamUrns);
    await this.db.query('UPDATE directory SET team_ids = $2, job_title = $3 WHERE employee_urn = $1', [
      d.employeeUrn,
      after,
      d.jobTitle,
    ]);
    const person = (
      await this.db.query<{ user_id: string | null; name: string }>(
        'SELECT user_id, name FROM directory WHERE employee_urn = $1',
        [d.employeeUrn],
      )
    ).rows[0];
    const userId = d.userId ?? person?.user_id;
    if (userId) await this.known(userId, person?.name ?? userId, after);
  }

  private async team(d: EventData<'app.tunako.people.team.created'>): Promise<void> {
    const id = idOfUrn(d.teamUrn);
    await this.db.query(
      'INSERT INTO teams (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = $2',
      [id, d.name],
    );
    await this.changed(id);
  }

  /** A departure: the person leaves the lists and teams; the redirect and the archive are the departure job's. */
  private async left(d: EventData<'app.tunako.people.employee.left'>): Promise<void> {
    await this.db.query('UPDATE directory SET active = false WHERE employee_urn = $1', [d.employeeUrn]);
    for (const f of this.followers) await f.personChanged?.(d.employeeUrn);
    if (!d.userId) return;
    const teams = (
      await this.db.query<{ team_id: string }>('SELECT team_id FROM team_members WHERE user_id = $1', [
        d.userId,
      ])
    ).rows.map((r) => r.team_id);
    await this.db.query('DELETE FROM team_members WHERE user_id = $1', [d.userId]);
    for (const t of teams) await this.changed(t);
    for (const f of this.followers) await f.departed?.(d.userId, d);
  }

  /** ID has made the account of an employee: their mailbox is theirs now. */
  private async userCreated(d: EventData<'app.tunako.id.user.created'>): Promise<void> {
    if (!d.employeeUrn) return;
    await this.db.query('UPDATE directory SET user_id = $2 WHERE employee_urn = $1 AND user_id IS NULL', [
      d.employeeUrn,
      d.userId,
    ]);
    const row = await this.boxes.bindUser(d.employeeUrn, d.userId);
    const person = (
      await this.db.query<{ name: string; team_ids: string[] }>(
        'SELECT name, team_ids FROM directory WHERE employee_urn = $1',
        [d.employeeUrn],
      )
    ).rows[0];
    await this.known(d.userId, person?.name ?? d.name, person?.team_ids ?? []);
    for (const f of this.followers) await f.personChanged?.(d.employeeUrn);
    if (!row) this.log.warn(`user ${d.userId} was created but ${d.employeeUrn} has no mailbox yet`);
  }
}
