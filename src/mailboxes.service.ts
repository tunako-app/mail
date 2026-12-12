import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import type { PoolClient } from 'pg';
import { Access, type MemberRow } from './access';
import { Domains } from './domains.service';
import { MailStore } from './messages/mail-store';
import { Settings } from './settings';
import { Stalwart } from './stalwart/stalwart';
import { Urns } from './urns';
import { bad, conflict, forbidden, isEmail, missing, slugName } from './util';

export interface MailboxRow {
  id: string;
  kind: 'personal' | 'shared';
  name: string;
  local_part: string;
  domain: string;
  address: string;
  user_id: string | null;
  employee_urn: string | null;
  stalwart_id: string;
  quota_bytes: string | null;
  state: 'ok' | 'departed';
}

export interface MemberInput {
  subjectType: 'user' | 'team';
  subjectId: string;
  role: 'manager' | 'member';
}

export interface PersonalInput {
  userId?: string | null;
  employeeUrn?: string | null;
  name: string;
  email?: string | null;
  localPart?: string;
  domain?: string;
}

/** Making, finding and sizing mailboxes: a row here, an account in Stalwart, tuples in OpenFGA. */
@Injectable()
export class Mailboxes {
  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly access: Access,
    private readonly domains: Domains,
    private readonly settings: Settings,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
  ) {}

  // ---- lookups ----

  async byId(id: string): Promise<MailboxRow | undefined> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
    return (await this.db.query<MailboxRow>('SELECT * FROM mailboxes WHERE id = $1', [id])).rows[0];
  }

  async byUser(userId: string): Promise<MailboxRow | undefined> {
    return (await this.db.query<MailboxRow>('SELECT * FROM mailboxes WHERE user_id = $1', [userId])).rows[0];
  }

  async byAddress(address: string): Promise<MailboxRow | undefined> {
    return (
      await this.db.query<MailboxRow>('SELECT * FROM mailboxes WHERE address = $1', [address.toLowerCase()])
    ).rows[0];
  }

  /** Their own, then the shared ones they manage or belong to (the answer of OpenFGA, so teams count). */
  async visibleTo(userId: string): Promise<MailboxRow[]> {
    const own = await this.byUser(userId);
    const shared = await this.access.sharedMailboxIds(userId);
    const { rows } = shared.length
      ? await this.db.query<MailboxRow>(
          "SELECT * FROM mailboxes WHERE kind = 'shared' AND id = ANY($1::uuid[]) ORDER BY name",
          [shared],
        )
      : { rows: [] as MailboxRow[] };
    return own ? [own, ...rows] : rows;
  }

  /** The row, once the caller is known to be allowed to view it: the same 403 whether it exists or not. */
  async viewable(userId: string, id: string): Promise<MailboxRow> {
    const row = await this.byId(id);
    if (!row || !(await this.access.mayView(userId, id))) return forbidden();
    return row;
  }

  usages = () => this.sw.usages();

  quotaOf = async (row: MailboxRow): Promise<number> =>
    row.quota_bytes !== null ? Number(row.quota_bytes) : (await this.settings.admin()).defaultQuotaBytes;

  async members(id: string): Promise<MemberRow[]> {
    return (
      await this.db.query<MemberRow>(
        'SELECT * FROM mailbox_members WHERE mailbox_id = $1 ORDER BY role, subject_id',
        [id],
      )
    ).rows;
  }

  // ---- making ----

  private async freeLocalPart(domain: string, wanted: string): Promise<string> {
    for (let n = 1; n < 200; n++) {
      const local = n === 1 ? wanted : `${wanted}${n}`;
      const taken = await this.db.query(
        'SELECT 1 FROM mailboxes WHERE address = $1 UNION SELECT 1 FROM aliases WHERE address = $1',
        [`${local}@${domain}`],
      );
      if (!taken.rowCount) return local;
    }
    return bad('no free address for this name');
  }

  private async makeAccount(
    local: string,
    domainStalwartId: string,
    quotaBytes: number,
    description: string,
  ): Promise<string> {
    // A retry after a crash finds the account it made before the row was written.
    const known = await this.sw.findAccount(local, domainStalwartId);
    if (known) return known;
    const id = await this.sw.createAccount(local, domainStalwartId, { quotaBytes, description });
    // The organization's allowed and blocked senders apply to every account, new ones included.
    const lists = await this.settings.senderRules();
    if (lists.allow.length || lists.block.length) await this.sw.setSenderLists(id, lists);
    return id;
  }

  private provisionedData(row: MailboxRow, quota: number, aliases: string[]) {
    return {
      mailboxUrn: this.urns.mailbox(row.id),
      kind: row.kind,
      userId: row.user_id,
      employeeUrn: row.employee_urn,
      address: row.address,
      aliases,
      quotaBytes: quota,
      refs: [],
    };
  }

  /**
   * A personal mailbox, for an arrival or by hand. Idempotent per employee (or per user): asking again returns the
   * box that exists. The address is `prenom.nom@domain` unless one is given or already announced by People.
   */
  async providePersonal(
    input: PersonalInput,
    actor = 'system',
  ): Promise<{ row: MailboxRow; created: boolean }> {
    const existing =
      (input.employeeUrn &&
        (
          await this.db.query<MailboxRow>('SELECT * FROM mailboxes WHERE employee_urn = $1', [
            input.employeeUrn,
          ])
        ).rows[0]) ||
      (input.userId && (await this.byUser(input.userId)));
    if (existing) return { row: existing, created: false };

    const domain = input.domain ? await this.domains.enabled(input.domain) : await this.domains.primary();
    if (!domain) return bad('no domain has mail enabled yet');
    if (input.localPart !== undefined && !/^[a-z0-9._-]{1,64}$/i.test(input.localPart))
      bad('the address is not valid');
    const announced =
      input.email && isEmail(input.email) && input.email.toLowerCase().endsWith(`@${domain.name}`)
        ? input.email.split('@')[0].toLowerCase()
        : null;
    const wanted = input.localPart?.toLowerCase() ?? announced ?? slugName(input.name);
    const local = input.localPart ? wanted : await this.freeLocalPart(domain.name, wanted);
    const address = `${local}@${domain.name}`;
    if ((await this.db.query('SELECT 1 FROM mailboxes WHERE address = $1', [address])).rowCount)
      conflict('the address is taken');

    const quota = (await this.settings.admin()).defaultQuotaBytes;
    const swId = await this.makeAccount(local, domain.stalwart_id as string, quota, input.name);
    const id = randomUUID();
    const jmapIdentity = await this.store.identityId(swId, address);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<MailboxRow>(
        `INSERT INTO mailboxes (id, kind, name, local_part, domain, address, user_id, employee_urn, stalwart_id)
         VALUES ($1, 'personal', $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [id, input.name, local, domain.name, address, input.userId ?? null, input.employeeUrn ?? null, swId],
      );
      await this.addIdentity(c, id, address, input.name, jmapIdentity, true);
      await this.outbox.add(
        c,
        'app.tunako.mail.mailbox.provisioned',
        this.urns.mailbox(id),
        this.provisionedData(rows[0], quota, []),
        actor,
      );
      return rows[0];
    });
    await this.store.folders(swId); // makes the archive folder now, so the first screen finds it
    await this.access.write(this.access.mailboxTuples(row, []));
    return { row, created: true };
  }

  private async addIdentity(
    c: PoolClient,
    mailboxId: string,
    address: string,
    name: string,
    jmapId: string,
    primary: boolean,
  ) {
    await c.query(
      `INSERT INTO identities (id, mailbox_id, address, name, jmap_id, is_primary) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (address) DO NOTHING`,
      [randomUUID(), mailboxId, address, name, jmapId, primary],
    );
  }

  /** ID has made the account: the mailbox belongs to that user from now on. */
  async bindUser(employeeUrn: string, userId: string): Promise<MailboxRow | null> {
    const { rows } = await this.db.query<MailboxRow>(
      'UPDATE mailboxes SET user_id = $2 WHERE employee_urn = $1 AND (user_id IS NULL OR user_id = $2) RETURNING *',
      [employeeUrn, userId],
    );
    if (!rows[0]) return null;
    await this.access.write(this.access.mailboxTuples(rows[0], []));
    return rows[0];
  }

  async createShared(
    input: {
      localPart: string;
      domain: string;
      name: string;
      managerIds: string[];
      memberIds?: string[];
      memberTeamIds?: string[];
    },
    actor: string,
  ): Promise<MailboxRow> {
    if (!/^[a-z0-9._-]{1,64}$/i.test(input.localPart)) bad('the address is not valid');
    if (!input.managerIds?.length) bad('a shared mailbox needs at least one manager');
    const domain = await this.domains.enabled(input.domain);
    const local = input.localPart.toLowerCase();
    const address = `${local}@${domain.name}`;
    if (
      (
        await this.db.query(
          'SELECT 1 FROM mailboxes WHERE address = $1 UNION SELECT 1 FROM aliases WHERE address = $1',
          [address],
        )
      ).rowCount
    )
      conflict('the address is taken');
    const quota = (await this.settings.admin()).defaultQuotaBytes;
    const swId = await this.makeAccount(local, domain.stalwart_id as string, quota, input.name);
    const id = randomUUID();
    const members: MemberInput[] = [
      ...input.managerIds.map((u) => ({
        subjectType: 'user' as const,
        subjectId: u,
        role: 'manager' as const,
      })),
      ...(input.memberIds ?? []).map((u) => ({
        subjectType: 'user' as const,
        subjectId: u,
        role: 'member' as const,
      })),
      ...(input.memberTeamIds ?? []).map((t) => ({
        subjectType: 'team' as const,
        subjectId: t,
        role: 'member' as const,
      })),
    ];
    const jmapIdentity = await this.store.identityId(swId, address);
    const row = await this.db.tx(async (c) => {
      const { rows } = await c.query<MailboxRow>(
        `INSERT INTO mailboxes (id, kind, name, local_part, domain, address, stalwart_id)
         VALUES ($1, 'shared', $2, $3, $4, $5, $6) RETURNING *`,
        [id, input.name, local, domain.name, address, swId],
      );
      await this.addIdentity(c, id, address, input.name, jmapIdentity, true);
      await this.writeMembers(c, id, members);
      await this.outbox.add(
        c,
        'app.tunako.mail.mailbox.provisioned',
        this.urns.mailbox(id),
        this.provisionedData(rows[0], quota, []),
        actor,
      );
      await this.journal(c, 'mailbox.created', actor, this.urns.mailbox(id), { address });
      return rows[0];
    });
    await this.store.folders(swId);
    await this.access.write(this.access.mailboxTuples(row, await this.members(id)));
    return row;
  }

  private async writeMembers(c: PoolClient, id: string, members: MemberInput[]) {
    await c.query('DELETE FROM mailbox_members WHERE mailbox_id = $1', [id]);
    for (const m of members)
      await c.query(
        `INSERT INTO mailbox_members (mailbox_id, subject_type, subject_id, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (mailbox_id, subject_type, subject_id) DO UPDATE SET role = CASE WHEN mailbox_members.role = 'manager' THEN 'manager' ELSE $4 END`,
        [id, m.subjectType, m.subjectId, m.role],
      );
  }

  /** Replaces who may use a shared mailbox. A person who is removed loses it at once; every change is journaled. */
  async setMembers(row: MailboxRow, members: MemberInput[], actor: string): Promise<MemberRow[]> {
    if (row.kind !== 'shared') bad('a personal mailbox has no members');
    if (!members.some((m) => m.role === 'manager')) bad('the last manager cannot be removed');
    for (const m of members) {
      if (
        !['user', 'team'].includes(m.subjectType) ||
        !['manager', 'member'].includes(m.role) ||
        !m.subjectId
      )
        bad('a member is not valid');
    }
    const before = await this.members(row.id);
    await this.db.tx(async (c) => {
      await this.writeMembers(c, row.id, members);
      const key = (m: {
        subject_type?: string;
        subjectType?: string;
        subject_id?: string;
        subjectId?: string;
      }) => `${m.subject_type ?? m.subjectType}:${m.subject_id ?? m.subjectId}`;
      const old = new Set(before.map(key));
      for (const m of members.filter((x) => !old.has(key(x))))
        await this.journal(c, 'mailbox.member.added', actor, this.urns.mailbox(row.id), {
          subjectType: m.subjectType,
          subjectId: m.subjectId,
          role: m.role,
          self: m.subjectId === actor,
        });
      const now = new Set(members.map(key));
      for (const m of before.filter((x) => !now.has(key(x))))
        await this.journal(c, 'mailbox.member.removed', actor, this.urns.mailbox(row.id), {
          subjectType: m.subject_type,
          subjectId: m.subject_id,
        });
    });
    const after = await this.members(row.id);
    await this.access.remove(this.access.mailboxTuples(row, before));
    await this.access.write(this.access.mailboxTuples(row, after));
    return after;
  }

  async setQuota(id: string, bytes: number | null): Promise<MailboxRow> {
    const row = await this.byId(id);
    if (!row) return missing();
    await this.db.query('UPDATE mailboxes SET quota_bytes = $2 WHERE id = $1', [id, bytes]);
    await this.sw.setQuota(row.stalwart_id, bytes ?? (await this.settings.admin()).defaultQuotaBytes);
    return (await this.byId(id)) as MailboxRow;
  }

  /** The default size changed: every box without a size of its own follows. */
  async applyDefaultQuota(): Promise<void> {
    const quota = (await this.settings.admin()).defaultQuotaBytes;
    const { rows } = await this.db.query<{ stalwart_id: string }>(
      'SELECT stalwart_id FROM mailboxes WHERE quota_bytes IS NULL',
    );
    for (const r of rows) await this.sw.setQuota(r.stalwart_id, quota);
  }

  async deleteShared(id: string, actor: string): Promise<void> {
    const row = await this.byId(id);
    if (!row) return missing();
    if (row.kind !== 'shared') bad('a personal mailbox is archived or deleted by the departure rule');
    const members = await this.members(id);
    await this.db.tx(async (c) => {
      await c.query('DELETE FROM mailboxes WHERE id = $1', [id]);
      await this.outbox.addDeleted(c, this.urns.mailbox(id), actor);
      await this.journal(c, 'mailbox.deleted', actor, this.urns.mailbox(id), { address: row.address });
    });
    await this.access.remove(this.access.mailboxTuples(row, members));
    await this.sw.deleteAccount(row.stalwart_id).catch(() => undefined);
  }

  // ---- the journal ----

  async journal(
    c: { query: Db['query'] } | Db,
    type: string,
    actor: string,
    subject: string | null,
    detail: Record<string, unknown> = {},
  ) {
    await c.query('INSERT INTO audit (id, type, actor_id, subject, detail) VALUES ($1, $2, $3, $4, $5)', [
      randomUUID(),
      type,
      actor,
      subject,
      JSON.stringify(detail),
    ]);
  }

  // ---- the answers of the API ----

  async view(row: MailboxRow, userId: string, usage?: Map<string, number>, withFolders = false) {
    const folders = await this.store.folders(row.stalwart_id);
    const used = usage ? (usage.get(row.stalwart_id) ?? 0) : await this.sw.usedBytes(row.stalwart_id);
    const role =
      row.kind === 'personal'
        ? 'owner'
        : (await this.access.mayManage(userId, row.id))
          ? 'manager'
          : 'member';
    return {
      id: row.id,
      urn: this.urns.mailbox(row.id),
      kind: row.kind,
      name: row.name,
      address: row.address,
      usedBytes: used,
      quotaBytes: await this.quotaOf(row),
      unreadCount: folders.find((f) => f.role === 'inbox')?.unreadCount ?? 0,
      role,
      ...(withFolders
        ? {
            folders: folders.map((f) => ({
              ...f,
              id: `${row.id}_${f.id}`,
              parentId: f.parentId ? `${row.id}_${f.parentId}` : null,
            })),
          }
        : {}),
    };
  }
}
