import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { InboundConsumers } from '../consumers';
import { Domains } from '../domains.service';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { Stalwart } from '../stalwart/stalwart';
import { Urns } from '../urns';
import { bad, conflict, isEmail, missing } from '../util';

interface AliasRow {
  id: string;
  address: string;
  kind: 'alias' | 'list';
  target_mailbox_ids: string[];
  member_user_ids: string[];
  team_id: string | null;
  accept_external: boolean;
  stalwart_id: string | null;
  stalwart_kind: 'account' | 'list';
}

/**
 * Addresses that are not a mailbox. An alias delivers to one mailbox (an alias of its account in the mail server, and
 * an address the person can send from) or to several (a list). A list has members, users or a team that it follows:
 * an arrival or a departure in the team changes its recipients (T-075, MAIL-014).
 */
@Injectable()
export class Aliases implements OnModuleInit {
  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly domains: Domains,
    private readonly boxes: Mailboxes,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
    private readonly consumers: InboundConsumers,
  ) {}

  onModuleInit(): void {
    this.consumers.followers.push({ teamChanged: (teamId) => this.followTeam(teamId) });
  }

  private view(r: AliasRow) {
    return {
      id: r.id,
      address: r.address,
      kind: r.kind,
      targetMailboxIds: r.target_mailbox_ids,
      memberUserIds: r.member_user_ids,
      teamId: r.team_id,
      acceptExternal: r.accept_external,
      memberCount: r.kind === 'list' ? r.member_user_ids.length : r.target_mailbox_ids.length,
    };
  }

  async list() {
    return (await this.db.query<AliasRow>('SELECT * FROM aliases ORDER BY address')).rows.map((r) =>
      this.view(r),
    );
  }

  private async row(id: string): Promise<AliasRow> {
    const r = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<AliasRow>('SELECT * FROM aliases WHERE id = $1', [id])).rows[0]
      : undefined;
    return r ?? missing('unknown alias');
  }

  private async parse(b: Record<string, any>, ownId?: string) {
    if (!isEmail(b.address)) bad('address must be an email address');
    if (!['alias', 'list'].includes(b.kind)) bad('kind must be alias or list');
    const address = (b.address as string).toLowerCase();
    const domain = await this.domains.enabled(address.split('@')[1]);
    const taken = await this.db.query(
      'SELECT 1 FROM mailboxes WHERE address = $1 UNION ALL SELECT 1 FROM aliases WHERE address = $1 AND ($2::uuid IS NULL OR id <> $2)',
      [address, ownId ?? null],
    );
    if (taken.rowCount) conflict('the address is taken');
    return { address, domain, kind: b.kind as 'alias' | 'list' };
  }

  /** The addresses a list delivers to: its members and, when it follows a team, the team's people with a mailbox. */
  private async recipients(userIds: string[]): Promise<string[]> {
    if (userIds.length === 0) return [];
    const { rows } = await this.db.query<{ address: string }>(
      'SELECT address FROM mailboxes WHERE user_id = ANY($1) ORDER BY address',
      [userIds],
    );
    return rows.map((r) => r.address);
  }

  private async teamUsers(teamId: string): Promise<string[]> {
    return (
      await this.db.query<{ user_id: string }>('SELECT user_id FROM team_members WHERE team_id = $1', [
        teamId,
      ])
    ).rows.map((r) => r.user_id);
  }

  async create(actor: string, b: Record<string, any>) {
    const { address, domain, kind } = await this.parse(b);
    const [local] = address.split('@');
    const id = randomUUID();
    if (kind === 'alias') {
      const targets: string[] = Array.isArray(b.targetMailboxIds) ? b.targetMailboxIds : [];
      if (targets.length === 0) bad('an alias needs at least one target mailbox');
      const boxes: MailboxRow[] = [];
      for (const t of targets) boxes.push((await this.boxes.byId(t)) ?? bad('unknown target mailbox'));
      let stalwartId: string | null = null;
      let stalwartKind: 'account' | 'list' = 'account';
      if (boxes.length > 1) {
        stalwartKind = 'list';
        stalwartId = await this.sw.createList(
          local,
          domain.stalwart_id as string,
          boxes.map((x) => x.address),
        );
      }
      await this.db.query(
        `INSERT INTO aliases (id, address, kind, target_mailbox_ids, accept_external, stalwart_id, stalwart_kind) VALUES ($1, $2, 'alias', $3, $4, $5, $6)`,
        [id, address, targets, b.acceptExternal === true, stalwartId, stalwartKind],
      );
      if (stalwartKind === 'account') await this.syncAccountAliases(boxes[0], actor);
    } else {
      const teamId: string | null = b.teamId ?? null;
      const users: string[] = [
        ...new Set<string>([
          ...(Array.isArray(b.memberUserIds) ? b.memberUserIds : []),
          ...(teamId ? await this.teamUsers(teamId) : []),
        ]),
      ];
      const stalwartId = await this.sw.createList(
        local,
        domain.stalwart_id as string,
        await this.recipients(users),
      );
      await this.db.query(
        `INSERT INTO aliases (id, address, kind, member_user_ids, team_id, accept_external, stalwart_id, stalwart_kind) VALUES ($1, $2, 'list', $3, $4, $5, $6, 'list')`,
        [id, address, users, teamId, b.acceptExternal === true, stalwartId],
      );
    }
    await this.boxes.journal(this.db, 'alias.created', actor, null, { address, kind });
    return this.view(await this.row(id));
  }

  async update(actor: string, id: string, b: Record<string, any>) {
    const old = await this.row(id);
    const { address, kind } = await this.parse({ ...b, kind: old.kind }, id);
    if (address !== old.address) bad('the address of an alias cannot change: make a new one');
    if (kind === 'list') {
      const teamId: string | null = b.teamId ?? null;
      const users: string[] = [
        ...new Set<string>([
          ...(Array.isArray(b.memberUserIds) ? b.memberUserIds : []),
          ...(teamId ? await this.teamUsers(teamId) : []),
        ]),
      ];
      await this.db.query(
        'UPDATE aliases SET member_user_ids = $2, team_id = $3, accept_external = $4 WHERE id = $1',
        [id, users, teamId, b.acceptExternal === true],
      );
      if (old.stalwart_id) await this.sw.setListRecipients(old.stalwart_id, await this.recipients(users));
    } else {
      const targets: string[] = Array.isArray(b.targetMailboxIds) ? b.targetMailboxIds : [];
      if (targets.length === 0) bad('an alias needs at least one target mailbox');
      const oldTargets = old.target_mailbox_ids;
      if (targets.length > 1 || old.stalwart_kind === 'list')
        bad('change the number of targets by deleting the alias and making a new one');
      await this.db.query('UPDATE aliases SET target_mailbox_ids = $2, accept_external = $3 WHERE id = $1', [
        id,
        targets,
        b.acceptExternal === true,
      ]);
      for (const t of new Set([...oldTargets, ...targets])) {
        const box = await this.boxes.byId(t);
        if (box) await this.syncAccountAliases(box, actor);
      }
    }
    await this.boxes.journal(this.db, 'alias.updated', actor, null, { address });
    return this.view(await this.row(id));
  }

  async remove(actor: string, id: string): Promise<void> {
    const r = await this.row(id);
    await this.db.query('DELETE FROM aliases WHERE id = $1', [id]);
    if (r.stalwart_id) await this.sw.deleteList(r.stalwart_id).catch(() => undefined);
    for (const t of r.stalwart_kind === 'account' ? r.target_mailbox_ids : []) {
      const box = await this.boxes.byId(t);
      if (box) await this.syncAccountAliases(box, actor);
    }
    await this.boxes.journal(this.db, 'alias.deleted', actor, null, { address: r.address });
  }

  /** The aliases of a mailbox, in the mail server and as addresses the person can send from, then announced to ID. */
  private async syncAccountAliases(box: MailboxRow, actor: string): Promise<void> {
    const { rows } = await this.db.query<{ address: string }>(
      "SELECT address FROM aliases WHERE kind = 'alias' AND stalwart_kind = 'account' AND $1 = ANY(target_mailbox_ids) ORDER BY address",
      [box.id],
    );
    const entries = [];
    for (const r of rows) {
      const [name, domain] = r.address.split('@');
      entries.push({ name, domainId: (await this.domains.enabled(domain)).stalwart_id as string });
    }
    await this.sw.setAliases(box.stalwart_id, entries);
    const keep = new Set(rows.map((r) => r.address));
    for (const address of keep) {
      const jmap = await this.store.identityId(box.stalwart_id, address);
      await this.db.query(
        'INSERT INTO identities (id, mailbox_id, address, name, jmap_id) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (address) DO NOTHING',
        [randomUUID(), box.id, address, box.name, jmap],
      );
    }
    await this.db.query(
      'DELETE FROM identities WHERE mailbox_id = $1 AND NOT is_primary AND NOT (address = ANY($2))',
      [box.id, [...keep]],
    );
    const urn = this.urns.mailbox(box.id);
    await this.db.tx((c) =>
      this.outbox.add(
        c,
        'app.tunako.mail.mailbox.provisioned',
        urn,
        {
          mailboxUrn: urn,
          kind: box.kind,
          userId: box.user_id,
          employeeUrn: box.employee_urn,
          address: box.address,
          aliases: [...keep],
          refs: [],
        },
        actor,
      ),
    );
  }

  /** A team changed: every list that follows it gets the team's people with a mailbox. */
  async followTeam(teamId: string): Promise<void> {
    const { rows } = await this.db.query<AliasRow>(
      "SELECT * FROM aliases WHERE kind = 'list' AND team_id = $1",
      [teamId],
    );
    if (rows.length === 0) return;
    const users = await this.teamUsers(teamId);
    for (const r of rows) {
      await this.db.query('UPDATE aliases SET member_user_ids = $2 WHERE id = $1', [r.id, users]);
      if (r.stalwart_id) await this.sw.setListRecipients(r.stalwart_id, await this.recipients(users));
    }
  }
}
