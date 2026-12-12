import { Injectable } from '@nestjs/common';
import { Db, Outbox } from '@tunako/nest';
import { Directory } from '../directory.service';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { Limits } from '../sending/limits';
import { type AdminSettings, Settings } from '../settings';
import { Urns } from '../urns';
import { bad, cursorOf, missing, offsetOf } from '../util';

const hasOnly = (o: object, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));

/** The admin screens: sizes, addresses and limits. Nothing here reads a message. */
@Injectable()
export class Admin {
  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
    private readonly boxes: Mailboxes,
    private readonly limits: Limits,
    private readonly directory: Directory,
    private readonly outbox: Outbox,
    private readonly urns: Urns,
  ) {}

  journal = (type: string, actor: string, subject: string | null, detail: Record<string, unknown> = {}) =>
    this.boxes.journal(this.db, type, actor, subject, detail);

  // ---- settings ----

  /** Checks and saves the settings. The daily limit does not exist and cannot be added: an unknown key is refused. */
  async saveSettings(actor: string, b: Record<string, any>): Promise<AdminSettings> {
    const before = await this.settings.admin();
    const int = (v: unknown, name: string, min: number, max = Number.MAX_SAFE_INTEGER) => {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
        bad(`${name} must be a whole number from ${min}`);
      return v as number;
    };
    if (!b || typeof b !== 'object') bad('settings are expected');
    const limits = b.sendLimits ?? {};
    if (!hasOnly(limits, ['minIntervalMs', 'perMinute']))
      bad('only minIntervalMs and perMinute are limits: there is no daily limit');
    const next: AdminSettings = {
      defaultQuotaBytes: int(b.defaultQuotaBytes, 'defaultQuotaBytes', 1),
      quotaAlertPercent: int(b.quotaAlertPercent ?? 90, 'quotaAlertPercent', 50, 100),
      sendLimits: {
        minIntervalMs: int(limits.minIntervalMs, 'minIntervalMs', 0),
        perMinute: int(limits.perMinute, 'perMinute', 1),
      },
      maxAttachmentBytes: int(b.maxAttachmentBytes, 'maxAttachmentBytes', 1),
      companySignatureHtml: typeof b.companySignatureHtml === 'string' ? b.companySignatureHtml : '',
      antivirus: b.antivirus !== false,
      antispam: b.antispam !== false,
      forbidExternalRedirect: b.forbidExternalRedirect === true,
      departure: {
        redirectDays: [60, 90].includes(b.departure?.redirectDays)
          ? b.departure.redirectDays
          : bad('departure.redirectDays must be 60 or 90'),
        after: ['archive', 'delete'].includes(b.departure?.after)
          ? b.departure.after
          : bad('departure.after must be archive or delete'),
        autoReply: b.departure.autoReply !== false,
      },
      branding: {},
    };
    const br = b.branding ?? {};
    if (br.accentColor !== undefined && !/^#[0-9a-fA-F]{6}$/.test(br.accentColor))
      bad('accentColor must look like #1a2b3c');
    next.branding = {
      companyName: br.companyName,
      accentColor: br.accentColor,
      logoFileUrn: br.logoFileUrn ?? null,
    };
    await this.settings.save('admin', next);
    await this.boxes.journal(this.db, 'settings.changed', actor, null, {
      keys: Object.keys(next).filter(
        (k) => JSON.stringify((next as never)[k]) !== JSON.stringify((before as never)[k]),
      ),
    });
    if (next.defaultQuotaBytes !== before.defaultQuotaBytes) await this.boxes.applyDefaultQuota();
    return next;
  }

  // ---- mailboxes ----

  private async stateOf(
    row: MailboxRow,
    used: number,
    quota: number,
    alertPercent: number,
  ): Promise<'ok' | 'near-full' | 'full' | 'send-suspended' | 'departed'> {
    if (row.state === 'departed') return 'departed';
    if (row.user_id && (await this.limits.suspended(row.user_id))) return 'send-suspended';
    if (used >= quota) return 'full';
    return used >= (quota * alertPercent) / 100 ? 'near-full' : 'ok';
  }

  async listMailboxes(q: { q?: string; nearFull?: string; limit?: string; cursor?: string }) {
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const { rows } = await this.db.query<MailboxRow>(
      'SELECT * FROM mailboxes WHERE ($1::text IS NULL OR address ILIKE $1 OR name ILIKE $1) ORDER BY address',
      [q.q ? `%${q.q}%` : null],
    );
    const usage = await this.boxes.usages();
    const s = await this.settings.admin();
    const all = [];
    for (const r of rows) {
      const used = usage.get(r.stalwart_id) ?? 0;
      const quota = await this.boxes.quotaOf(r);
      const state = await this.stateOf(r, used, quota, s.quotaAlertPercent);
      if (q.nearFull === 'true' && state !== 'near-full' && state !== 'full') continue;
      all.push({
        id: r.id,
        urn: this.urns.mailbox(r.id),
        kind: r.kind,
        address: r.address,
        userId: r.user_id,
        name: r.name,
        usedBytes: used,
        quotaBytes: quota,
        customQuota: r.quota_bytes !== null,
        state,
      });
    }
    const start = offsetOf(q.cursor);
    return {
      items: all.slice(start, start + limit),
      nextCursor: start + limit < all.length ? cursorOf(start + limit) : null,
    };
  }

  async adminView(row: MailboxRow) {
    const used = await this.boxes.usages().then((u) => u.get(row.stalwart_id) ?? 0);
    const quota = await this.boxes.quotaOf(row);
    return {
      id: row.id,
      urn: this.urns.mailbox(row.id),
      kind: row.kind,
      address: row.address,
      userId: row.user_id,
      name: row.name,
      usedBytes: used,
      quotaBytes: quota,
      customQuota: row.quota_bytes !== null,
      state: await this.stateOf(row, used, quota, (await this.settings.admin()).quotaAlertPercent),
    };
  }

  /** A personal mailbox by hand, or the retry of a failed arrival (idempotent per user: the event is published again). */
  async provision(actor: string, b: { userId?: string; localPart?: string; domain?: string }) {
    if (!b.userId) bad('userId is required');
    const userId = b.userId as string;
    const existing = await this.boxes.byUser(userId);
    if (existing) {
      await this.republish(existing, actor);
      return this.adminView(existing);
    }
    const person = (await this.directory.people([userId])).get(userId);
    const emp = (
      await this.db.query<{ employee_urn: string; email: string | null }>(
        'SELECT employee_urn, email FROM directory WHERE user_id = $1',
        [userId],
      )
    ).rows[0];
    const { row } = await this.boxes.providePersonal(
      {
        userId,
        employeeUrn: emp?.employee_urn ?? null,
        name: person?.name ?? userId,
        email: emp?.email,
        localPart: b.localPart,
        domain: b.domain,
      },
      actor,
    );
    return this.adminView(row);
  }

  async republish(row: MailboxRow, actor: string): Promise<void> {
    const aliases = (
      await this.db.query<{ address: string }>(
        'SELECT address FROM identities WHERE mailbox_id = $1 AND NOT is_primary',
        [row.id],
      )
    ).rows.map((r) => r.address);
    const quotaBytes = await this.boxes.quotaOf(row);
    await this.db.tx((c) =>
      this.outbox.add(
        c,
        'app.tunako.mail.mailbox.provisioned',
        this.urns.mailbox(row.id),
        {
          mailboxUrn: this.urns.mailbox(row.id),
          kind: row.kind,
          userId: row.user_id,
          employeeUrn: row.employee_urn,
          address: row.address,
          aliases,
          quotaBytes,
          refs: [],
        },
        actor,
      ),
    );
  }

  async patchMailbox(id: string, b: { quotaBytes?: number | null }) {
    if (
      b.quotaBytes !== undefined &&
      b.quotaBytes !== null &&
      (!Number.isInteger(b.quotaBytes) || b.quotaBytes < 1)
    )
      bad('quotaBytes must be a positive whole number or null');
    const row = await this.boxes.byId(id);
    if (!row) return missing('unknown mailbox');
    if (b.quotaBytes !== undefined) await this.boxes.setQuota(id, b.quotaBytes);
    return this.adminView((await this.boxes.byId(id)) as MailboxRow);
  }

  async createShared(actor: string, b: Record<string, any>) {
    if (
      typeof b.localPart !== 'string' ||
      typeof b.domain !== 'string' ||
      typeof b.name !== 'string' ||
      !b.name.trim()
    )
      bad('localPart, domain and name are required');
    const row = await this.boxes.createShared(
      {
        localPart: b.localPart,
        domain: b.domain,
        name: b.name.trim(),
        managerIds: b.managerIds,
        memberIds: b.memberIds,
        memberTeamIds: b.memberTeamIds,
      },
      actor,
    );
    return this.adminView(row);
  }

  // ---- suspensions ----

  async suspensions() {
    const { rows } = await this.db.query<{ user_id: string; since: Date; reason: string }>(
      'SELECT * FROM send_suspensions ORDER BY since DESC',
    );
    return rows.map((r) => ({ userId: r.user_id, since: r.since.toISOString(), reason: r.reason }));
  }

  async restore(actor: string, userId: string): Promise<void> {
    if (!(await this.limits.restore(userId, actor))) missing('this account is not suspended');
  }

  // ---- the journal ----

  async audit(q: {
    type?: string;
    actorId?: string;
    from?: string;
    to?: string;
    limit?: string;
    cursor?: string;
  }) {
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const offset = offsetOf(q.cursor);
    const { rows } = await this.db.query<{
      id: string;
      at: Date;
      type: string;
      actor_id: string;
      subject: string | null;
      detail: Record<string, unknown>;
    }>(
      `SELECT * FROM audit WHERE ($1::text IS NULL OR type = $1) AND ($2::text IS NULL OR actor_id = $2)
         AND ($3::timestamptz IS NULL OR at >= $3) AND ($4::timestamptz IS NULL OR at <= $4)
       ORDER BY at DESC, id LIMIT $5 OFFSET $6`,
      [q.type ?? null, q.actorId ?? null, q.from ?? null, q.to ?? null, limit + 1, offset],
    );
    return {
      items: rows.slice(0, limit).map((r) => ({
        id: r.id,
        at: r.at.toISOString(),
        type: r.type,
        actorId: r.actor_id,
        subject: r.subject,
        detail: r.detail,
      })),
      nextCursor: rows.length > limit ? cursorOf(offset + limit) : null,
    };
  }
}
