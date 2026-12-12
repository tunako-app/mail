import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { CalSync } from '../calendar/cal-sync';
import { Calendars } from '../calendar/calendar.service';
import { Contacts } from '../contacts/contacts.service';
import { Mailboxes } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { addDays, bad, conflict, missing } from '../util';

/** Reads a secret of Vault by its URN. TODO(contract): Vault's API is not in the contracts yet; this is the call Mail assumes. */
@Injectable()
export class VaultSecrets {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  async read(auth: string, urn: string): Promise<string> {
    const id = urn.split(':').pop();
    const res = await fetch(`${this.cfg.appUrls.vault.replace(/\/$/, '')}/api/secrets/${id}/value`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(10_000),
    }).catch(() => null);
    if (!res?.ok) bad('the secret cannot be read from Vault');
    return ((await (res as Response).json()) as { value: string }).value;
  }
}

export interface GraphMessage {
  id: string;
  isRead: boolean;
  receivedDateTime: string;
}

/** What Mail needs of Microsoft Graph (v1.0). The base addresses can be changed by environment for a test double. */
export class Graph {
  private token = '';

  constructor(
    private readonly tenantId: string,
    private readonly clientId: string,
    private readonly secret: string,
  ) {}

  private get login() {
    return process.env.GRAPH_LOGIN_URL ?? 'https://login.microsoftonline.com';
  }
  private get base() {
    return process.env.GRAPH_URL ?? 'https://graph.microsoft.com/v1.0';
  }

  async connect(): Promise<void> {
    const res = await fetch(`${this.login}/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.secret,
        scope: 'https://graph.microsoft.com/.default',
        grant_type: 'client_credentials',
      }),
    });
    if (!res.ok) throw new Error(`Microsoft refused the application (${res.status})`);
    this.token = ((await res.json()) as { access_token: string }).access_token;
  }

  private async get(url: string): Promise<Response> {
    const res = await fetch(url.startsWith('http') ? url : `${this.base}${url}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new Error(`Graph answered ${res.status} on ${url.replace(/\?.*/, '')}`);
    return res;
  }

  /** Every item of a collection, following `@odata.nextLink`. */
  async *pages<T>(path: string): AsyncGenerator<T> {
    let next: string | undefined = path;
    while (next) {
      const body = (await (await this.get(next)).json()) as { value: T[]; '@odata.nextLink'?: string };
      for (const v of body.value) yield v;
      next = body['@odata.nextLink'];
    }
  }

  async mime(user: string, id: string): Promise<Buffer> {
    return Buffer.from(
      await (
        await this.get(`/users/${encodeURIComponent(user)}/messages/${encodeURIComponent(id)}/$value`)
      ).arrayBuffer(),
    );
  }
}

interface MbRow {
  migration_id: string;
  user_id: string;
  status: 'waiting' | 'running' | 'done' | 'error';
  copied: number;
  total: number;
  parts: string[];
  error: string | null;
}

/**
 * The migration from Exchange Online (MAIL-058): mail, calendar and contacts of the listed people, one mailbox at a
 * time, through Microsoft Graph with an application registration whose secret is read from Vault. Every copied item
 * is noted by the id Microsoft gave it, so a retry resumes after the last one. Accounts are not made here: they come
 * from People and ID.
 */
@Injectable()
export class Migrations {
  private readonly log = new Logger('Migrations');
  readonly running = new Set<Promise<void>>();

  constructor(
    private readonly db: Db,
    private readonly boxes: Mailboxes,
    private readonly store: MailStore,
    private readonly calendars: Calendars,
    private readonly sync: CalSync,
    private readonly contacts: Contacts,
    private readonly vault: VaultSecrets,
  ) {}

  private async view(id: string) {
    const m = (
      await this.db.query<{ id: string; source: string; created_at: Date }>(
        'SELECT * FROM migrations WHERE id = $1',
        [id],
      )
    ).rows[0];
    if (!m) return missing();
    const rows = (
      await this.db.query<MbRow>(
        'SELECT * FROM migration_mailboxes WHERE migration_id = $1 ORDER BY user_id',
        [id],
      )
    ).rows;
    const done = rows.filter((r) => r.status === 'done').length;
    const failed = rows.filter((r) => r.status === 'error').length;
    const live = rows.filter((r) => r.status === 'waiting' || r.status === 'running').length;
    const copied = rows.reduce((n, r) => n + r.copied, 0);
    const total = rows.reduce((n, r) => n + r.total, 0);
    return {
      id: m.id,
      source: m.source,
      status: live > 0 ? 'running' : failed === 0 ? 'done' : done === 0 ? 'failed' : 'partial',
      createdAt: m.created_at.toISOString(),
      progress: total > 0 ? copied / total : live > 0 ? 0 : 1,
      mailboxes: rows.map((r) => ({
        userId: r.user_id,
        status: r.status,
        progress: r.total > 0 ? r.copied / r.total : r.status === 'done' ? 1 : 0,
        messagesCopied: r.copied,
        messagesTotal: r.total,
        parts: r.parts,
        error: r.error,
      })),
    };
  }

  async list() {
    const { rows } = await this.db.query<{ id: string }>(
      'SELECT id FROM migrations ORDER BY created_at DESC',
    );
    return Promise.all(rows.map((r) => this.view(r.id)));
  }

  get = (id: string) => (/^[0-9a-f-]{36}$/.test(id) ? this.view(id) : missing());

  async start(adminId: string, auth: string, b: Record<string, any>) {
    if (b.source !== 'exchange-online') bad('source must be exchange-online');
    for (const k of ['tenantId', 'clientId', 'vaultSecretUrn'])
      if (typeof b[k] !== 'string' || !b[k]) bad(`${k} is required`);
    if (!Array.isArray(b.userIds) || b.userIds.length === 0) bad('userIds needs at least one user');
    for (const u of b.userIds)
      if (!(await this.boxes.byUser(u))) bad(`${u} has no mailbox: accounts come from People and ID`);
    await this.vault.read(auth, b.vaultSecretUrn); // refuses now rather than failing every mailbox later
    const id = randomUUID();
    await this.db.tx(async (c) => {
      await c.query(
        'INSERT INTO migrations (id, source, tenant_id, client_id, vault_secret_urn, created_by) VALUES ($1, $2, $3, $4, $5, $6)',
        [id, b.source, b.tenantId, b.clientId, b.vaultSecretUrn, adminId],
      );
      for (const u of b.userIds as string[])
        await c.query(
          "INSERT INTO migration_mailboxes (migration_id, user_id, parts) VALUES ($1, $2, '{mail,calendar,contacts}')",
          [id, u],
        );
      await this.boxes.journal(c, 'migration.started', adminId, null, {
        source: b.source,
        users: b.userIds.length,
      });
    });
    this.launch(id, auth);
    return this.view(id);
  }

  async retry(id: string, userId: string, auth: string) {
    const r = (
      await this.db.query<MbRow>(
        'SELECT * FROM migration_mailboxes WHERE migration_id = $1 AND user_id = $2',
        [id, userId],
      )
    ).rows[0];
    if (!r) return missing();
    if (r.status !== 'error') conflict('that mailbox did not fail');
    await this.db.query(
      "UPDATE migration_mailboxes SET status = 'waiting', error = NULL WHERE migration_id = $1 AND user_id = $2",
      [id, userId],
    );
    this.launch(id, auth);
  }

  private launch(id: string, auth: string): void {
    const job = this.run(id, auth).finally(() => this.running.delete(job));
    this.running.add(job);
  }

  private async run(id: string, auth: string): Promise<void> {
    const m = (
      await this.db.query<{ tenant_id: string; client_id: string; vault_secret_urn: string }>(
        'SELECT * FROM migrations WHERE id = $1',
        [id],
      )
    ).rows[0];
    let graph: Graph;
    try {
      graph = new Graph(m.tenant_id, m.client_id, await this.vault.read(auth, m.vault_secret_urn));
      await graph.connect();
    } catch (err) {
      await this.db.query(
        "UPDATE migration_mailboxes SET status = 'error', error = $2 WHERE migration_id = $1 AND status = 'waiting'",
        [id, (err as Error).message.slice(0, 300)],
      );
      return;
    }
    for (const r of (
      await this.db.query<MbRow>(
        "SELECT * FROM migration_mailboxes WHERE migration_id = $1 AND status = 'waiting' ORDER BY user_id",
        [id],
      )
    ).rows) {
      await this.db.query(
        "UPDATE migration_mailboxes SET status = 'running' WHERE migration_id = $1 AND user_id = $2",
        [id, r.user_id],
      );
      try {
        await this.copy(graph, id, r);
        await this.db.query(
          "UPDATE migration_mailboxes SET status = 'done' WHERE migration_id = $1 AND user_id = $2",
          [id, r.user_id],
        );
      } catch (err) {
        this.log.warn(`migration of ${r.user_id}: ${(err as Error).message}`);
        await this.db.query(
          "UPDATE migration_mailboxes SET status = 'error', error = $3 WHERE migration_id = $1 AND user_id = $2",
          [id, r.user_id, (err as Error).message.slice(0, 300)],
        );
      }
    }
  }

  private async seen(id: string, userId: string, sourceId: string): Promise<boolean> {
    return (
      (
        await this.db.query(
          'SELECT 1 FROM migration_copied WHERE migration_id = $1 AND user_id = $2 AND source_id = $3',
          [id, userId, sourceId],
        )
      ).rows.length > 0
    );
  }

  private async note(id: string, userId: string, sourceId: string) {
    await this.db.query('INSERT INTO migration_copied VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
      id,
      userId,
      sourceId,
    ]);
    await this.db.query(
      'UPDATE migration_mailboxes SET copied = copied + 1 WHERE migration_id = $1 AND user_id = $2',
      [id, userId],
    );
  }

  private async copy(graph: Graph, id: string, r: MbRow): Promise<void> {
    const box = (await this.boxes.byUser(r.user_id)) ?? bad('the mailbox is gone');
    const upn = box.address;
    const total = async (path: string) => {
      let n = 0;
      for await (const _ of graph.pages(path)) n++;
      return n;
    };
    const folders = [
      ...(await this.drain<{ id: string; displayName: string; wellKnownName?: string }>(
        graph,
        `/users/${encodeURIComponent(upn)}/mailFolders?$top=100`,
      )),
    ];
    const roleOf: Record<string, 'inbox' | 'sent' | 'drafts' | 'trash' | 'junk' | 'archive'> = {
      inbox: 'inbox',
      sentitems: 'sent',
      drafts: 'drafts',
      deleteditems: 'trash',
      junkemail: 'junk',
      archive: 'archive',
    };
    let count = 0;
    for (const f of folders)
      count += await total(
        `/users/${encodeURIComponent(upn)}/mailFolders/${f.id}/messages?$select=id&$top=100`,
      );
    count += await total(`/users/${encodeURIComponent(upn)}/events?$select=id&$top=100`);
    count += await total(`/users/${encodeURIComponent(upn)}/contacts?$select=id&$top=100`);
    await this.db.query(
      'UPDATE migration_mailboxes SET total = $3 WHERE migration_id = $1 AND user_id = $2',
      [id, r.user_id, count],
    );

    for (const f of folders) {
      const role = f.wellKnownName ? roleOf[f.wellKnownName] : undefined;
      const jmapFolder = role
        ? await this.store.folderByRole(box.stalwart_id, role)
        : await this.folderNamed(box.stalwart_id, f.displayName);
      for await (const m of graph.pages<GraphMessage>(
        `/users/${encodeURIComponent(upn)}/mailFolders/${f.id}/messages?$select=id,isRead,receivedDateTime&$top=100`,
      )) {
        if (await this.seen(id, r.user_id, m.id)) continue;
        await this.store.importRaw(
          box.stalwart_id,
          jmapFolder,
          await graph.mime(upn, m.id),
          m.isRead ? { $seen: true } : {},
        );
        await this.note(id, r.user_id, m.id);
      }
    }
    const personal = await this.calendars.personalCalendarOf(r.user_id);
    for await (const e of graph.pages<Record<string, any>>(
      `/users/${encodeURIComponent(upn)}/events?$top=100`,
    )) {
      if (await this.seen(id, r.user_id, e.id)) continue;
      if (personal) await this.importEvent(r.user_id, personal.id, e);
      await this.note(id, r.user_id, e.id);
    }
    for await (const c of graph.pages<Record<string, any>>(
      `/users/${encodeURIComponent(upn)}/contacts?$top=100`,
    )) {
      if (await this.seen(id, r.user_id, c.id)) continue;
      await this.contacts
        .create(r.user_id, false, {
          name: c.displayName ?? 'Sans nom',
          emails: (c.emailAddresses ?? [])
            .filter((e: { address?: string }) => e.address)
            .map((e: { address: string }) => ({ address: e.address })),
          phones: [...(c.businessPhones ?? []), ...(c.mobilePhone ? [c.mobilePhone] : [])].map(
            (number: string) => ({ number }),
          ),
          organization: c.companyName ?? undefined,
          jobTitle: c.jobTitle ?? undefined,
        })
        .catch(() => undefined);
      await this.note(id, r.user_id, c.id);
    }
  }

  private async drain<T>(graph: Graph, path: string): Promise<T[]> {
    const out: T[] = [];
    for await (const x of graph.pages<T>(path)) out.push(x);
    return out;
  }

  private async folderNamed(account: string, name: string): Promise<string> {
    const found = (await this.store.folders(account)).find((f) => !f.role && f.name === name);
    return found?.id ?? (await this.store.createFolder(account, name, null));
  }

  private async importEvent(userId: string, calendarId: string, e: Record<string, any>): Promise<void> {
    const id = randomUUID();
    const allDay = e.isAllDay === true;
    const startRaw = String(e.start?.dateTime ?? '');
    const endRaw = String(e.end?.dateTime ?? '');
    if (!startRaw || !endRaw) return;
    const when = (s: string) => new Date(s.endsWith('Z') ? s : `${s}Z`);
    await this.db.query(
      `INSERT INTO events (id, calendar_id, uid, title, description, location, all_day, start_at, end_at, start_date, end_date, timezone, kind, organizer_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'event', $13)`,
      [
        id,
        calendarId,
        `${id}@tunako`,
        e.subject ?? '(sans titre)',
        e.bodyPreview ?? null,
        e.location?.displayName || null,
        allDay,
        allDay ? null : when(startRaw),
        allDay ? null : when(endRaw),
        allDay ? startRaw.slice(0, 10) : null,
        allDay
          ? endRaw.slice(0, 10) > startRaw.slice(0, 10)
            ? endRaw.slice(0, 10)
            : addDays(startRaw.slice(0, 10), 1)
          : null,
        null,
        userId,
      ],
    );
    await this.sync.pushEvent(id);
  }
}
