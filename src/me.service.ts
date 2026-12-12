import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Directory } from './directory.service';
import { Mailboxes, type MailboxRow } from './mailboxes.service';
import { looksLikeRef, unref } from './messages/ids';
import { MailStore } from './messages/mail-store';
import { Drafts } from './sending/drafts.service';
import { Settings } from './settings';
import { Stalwart } from './stalwart/stalwart';
import { bad, forbidden, isEmail, missing } from './util';

export interface AutoReply {
  enabled: boolean;
  from: string | null;
  until: string | null;
  subject: string;
  body: string;
  followLeave: boolean;
  source?: 'manual' | 'leave' | 'departure';
}

const NO_REPLY: AutoReply = {
  enabled: false,
  from: null,
  until: null,
  subject: 'Absence',
  body: 'Je suis absent(e) et je répondrai à mon retour.',
  followLeave: true,
  source: 'manual',
};

interface RuleRow {
  id: string;
  user_id: string;
  name: string;
  enabled: boolean;
  conditions: Array<{
    field: 'from' | 'subject' | 'to';
    op: 'contains' | 'notContains' | 'equals';
    value: string;
  }>;
  actions: { moveToFolderId?: string; markRead?: boolean; redirectTo?: string };
  position: number;
  external_redirect: boolean;
}

const q = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;

/** What a person sets for themselves: reading preferences, signatures, sorting rules, the out-of-office reply, app passwords. */
@Injectable()
export class Me {
  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly boxes: Mailboxes,
    private readonly settings: Settings,
    private readonly directory: Directory,
    private readonly drafts: Drafts,
  ) {}

  private async mailbox(userId: string): Promise<MailboxRow> {
    return (await this.boxes.byUser(userId)) ?? forbidden('you have no mailbox');
  }

  // ---- identities and signatures ----

  async identities(userId: string) {
    const settings = await this.getSettings(userId);
    const list = await this.drafts.identities(userId);
    return list.map((i, n) => ({
      id: i.id,
      address: i.address,
      name: i.name,
      mailboxId: i.mailbox_id,
      default: settings.defaultIdentityId ? settings.defaultIdentityId === i.id : n === 0,
      signatureHtml: i.signature_html,
      companySignatureHtml: i.company,
    }));
  }

  async setSignature(userId: string, identityId: string, html: string) {
    const identity = (await this.drafts.identities(userId)).find((i) => i.id === identityId);
    if (!identity) return forbidden();
    const box = (await this.boxes.byId(identity.mailbox_id)) as MailboxRow;
    if (box.kind === 'shared') return forbidden('a shared mailbox has no personal signature');
    await this.db.query('UPDATE identities SET signature_html = $2 WHERE id = $1', [identityId, html]);
    return (await this.identities(userId)).find((i) => i.id === identityId);
  }

  // ---- reading preferences ----

  async getSettings(userId: string) {
    const { rows } = await this.db.query<{
      default_identity_id: string | null;
      view: string;
      external_images: string;
      language: string | null;
    }>('SELECT default_identity_id, view, external_images, language FROM user_settings WHERE user_id = $1', [
      userId,
    ]);
    const r = rows[0];
    return {
      ...(r?.default_identity_id ? { defaultIdentityId: r.default_identity_id } : {}),
      view: (r?.view ?? 'threads') as 'threads' | 'list',
      externalImages: (r?.external_images ?? 'ask') as 'ask' | 'always' | 'never',
      ...(r?.language ? { language: r.language } : {}),
    };
  }

  async setSettings(userId: string, b: Record<string, unknown>) {
    const view = b.view ?? 'threads';
    const images = b.externalImages ?? 'ask';
    if (!['threads', 'list'].includes(view as string)) bad('view must be threads or list');
    if (!['ask', 'always', 'never'].includes(images as string))
      bad('externalImages must be ask, always or never');
    if (
      b.defaultIdentityId !== undefined &&
      !(await this.drafts.identities(userId)).some((i) => i.id === b.defaultIdentityId)
    )
      forbidden('this address is not yours');
    await this.db.query(
      `INSERT INTO user_settings (user_id, default_identity_id, view, external_images, language) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET default_identity_id = $2, view = $3, external_images = $4, language = $5`,
      [userId, b.defaultIdentityId ?? null, view, images, b.language ?? null],
    );
    return this.getSettings(userId);
  }

  // ---- sorting rules, run by the mail server as a Sieve script ----

  private ruleView(r: RuleRow) {
    return {
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      conditions: r.conditions,
      actions: r.actions,
      order: r.position,
      externalRedirect: r.external_redirect,
    };
  }

  async rules(userId: string) {
    const { rows } = await this.db.query<RuleRow>(
      'SELECT * FROM rules WHERE user_id = $1 ORDER BY position',
      [userId],
    );
    return rows.map((r) => this.ruleView(r));
  }

  private async checkRule(userId: string, b: Record<string, any>) {
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    if (!Array.isArray(b.conditions) || b.conditions.length === 0) bad('a rule needs at least one condition');
    for (const c of b.conditions) {
      if (
        !['from', 'subject', 'to'].includes(c?.field) ||
        !['contains', 'notContains', 'equals'].includes(c?.op) ||
        typeof c?.value !== 'string' ||
        !c.value
      )
        bad('a condition is not valid');
    }
    const actions = (b.actions ?? {}) as { moveToFolderId?: string; markRead?: boolean; redirectTo?: string };
    if (!actions.moveToFolderId && !actions.markRead && !actions.redirectTo) bad('a rule needs an action');
    const box = await this.mailbox(userId);
    if (actions.moveToFolderId) {
      const folders = await this.store.folders(box.stalwart_id);
      const ok =
        looksLikeRef(actions.moveToFolderId) &&
        unref(actions.moveToFolderId).mailboxId === box.id &&
        folders.some((f) => f.id === unref(actions.moveToFolderId as string).jmapId);
      if (!ok) bad('unknown folder');
    }
    let external = false;
    if (actions.redirectTo !== undefined) {
      if (!isEmail(actions.redirectTo)) bad('the redirect address is not valid');
      external = await this.directory.isExternal(actions.redirectTo);
      if (external && (await this.settings.admin()).forbidExternalRedirect)
        forbidden('redirects outside the organization are forbidden');
    }
    return { actions, external };
  }

  async createRule(userId: string, b: Record<string, any>) {
    const { actions, external } = await this.checkRule(userId, b);
    const { rows: last } = await this.db.query<{ n: number }>(
      'SELECT coalesce(max(position), -1) + 1 AS n FROM rules WHERE user_id = $1',
      [userId],
    );
    const id = randomUUID();
    const { rows } = await this.db.query<RuleRow>(
      `INSERT INTO rules (id, user_id, name, enabled, conditions, actions, position, external_redirect) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [
        id,
        userId,
        b.name.trim(),
        b.enabled !== false,
        JSON.stringify(b.conditions),
        JSON.stringify(actions),
        last[0].n,
        external,
      ],
    );
    if (external)
      await this.boxes.journal(this.db, 'redirect.external', userId, null, { to: actions.redirectTo });
    await this.publishRules(userId);
    return this.ruleView(rows[0]);
  }

  async updateRule(userId: string, id: string, b: Record<string, any>) {
    const old = await this.ownRule(userId, id);
    const { actions, external } = await this.checkRule(userId, b);
    const { rows } = await this.db.query<RuleRow>(
      `UPDATE rules SET name = $2, enabled = $3, conditions = $4, actions = $5, external_redirect = $6 WHERE id = $1 RETURNING *`,
      [
        id,
        b.name.trim(),
        b.enabled !== false,
        JSON.stringify(b.conditions),
        JSON.stringify(actions),
        external,
      ],
    );
    if (external && old.actions.redirectTo !== actions.redirectTo)
      await this.boxes.journal(this.db, 'redirect.external', userId, null, { to: actions.redirectTo });
    await this.publishRules(userId);
    return this.ruleView(rows[0]);
  }

  private async ownRule(userId: string, id: string): Promise<RuleRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<RuleRow>('SELECT * FROM rules WHERE id = $1', [id])).rows[0]
      : undefined;
    if (!row || row.user_id !== userId) return forbidden();
    return row;
  }

  async deleteRule(userId: string, id: string): Promise<void> {
    await this.ownRule(userId, id);
    await this.db.query('DELETE FROM rules WHERE id = $1', [id]);
    await this.publishRules(userId);
  }

  async orderRules(userId: string, ids: string[]) {
    const mine = (await this.rules(userId)).map((r) => r.id);
    if (
      !Array.isArray(ids) ||
      ids.length !== mine.length ||
      new Set(ids).size !== ids.length ||
      ids.some((i) => !mine.includes(i))
    )
      bad('send exactly the ids of your rules');
    await this.db.tx(async (c) => {
      for (const [n, id] of ids.entries())
        await c.query('UPDATE rules SET position = $2 WHERE id = $1', [id, n]);
    });
    await this.publishRules(userId);
    return this.rules(userId);
  }

  /** The Sieve script of a person's rules: the mail server runs it when a message arrives, in order. */
  async sieveOf(userId: string, box: MailboxRow): Promise<string> {
    const { rows } = await this.db.query<RuleRow>(
      'SELECT * FROM rules WHERE user_id = $1 AND enabled ORDER BY position',
      [userId],
    );
    const folders = await this.store.folders(box.stalwart_id);
    const path = (id: string): string => {
      const f = folders.find((x) => x.id === id);
      return f ? (f.parentId ? `${path(f.parentId)}/${f.name}` : f.name) : 'INBOX';
    };
    const header = { from: 'from', subject: 'subject', to: ['to', 'cc'] } as const;
    // Stalwart keeps the allowed and blocked senders in its own "managed" script, and only one script runs: ours includes it.
    const out = ['require ["fileinto", "imap4flags", "include"];', 'include :personal :optional "managed";'];
    for (const r of rows) {
      const tests = r.conditions.map((c) => {
        const names = [header[c.field]].flat().map(q).join(', ');
        const t =
          c.op === 'equals'
            ? `header :is [${names}] ${q(c.value)}`
            : `header :contains [${names}] ${q(c.value)}`;
        return c.op === 'notContains' ? `not ${t}` : t;
      });
      const acts: string[] = [];
      if (r.actions.markRead) acts.push('addflag "\\\\Seen";');
      if (r.actions.moveToFolderId) acts.push(`fileinto ${q(path(unref(r.actions.moveToFolderId).jmapId))};`);
      if (r.actions.redirectTo) acts.push(`redirect ${q(r.actions.redirectTo)};`);
      out.push(`if allof (${tests.join(', ')}) {\n  ${acts.join('\n  ')}\n}`);
    }
    return `${out.join('\n')}\n`;
  }

  async publishRules(userId: string): Promise<void> {
    const box = await this.mailbox(userId);
    const script = await this.sieveOf(userId, box);
    const blobId = await this.store.uploadBlob(box.stalwart_id, Buffer.from(script), 'application/sieve');
    const existing = await this.sw.one<{ list: Array<{ id: string; name: string }> }>([
      'SieveScript/get',
      { accountId: box.stalwart_id },
    ]);
    const mine = existing.list.find((s) => s.name === 'tunako-rules');
    if (mine)
      await this.sw.call([
        [
          'SieveScript/set',
          { accountId: box.stalwart_id, update: { [mine.id]: { blobId } }, onSuccessActivateScript: mine.id },
        ],
      ]);
    else
      await this.sw.call([
        [
          'SieveScript/set',
          {
            accountId: box.stalwart_id,
            create: { s: { name: 'tunako-rules', blobId } },
            onSuccessActivateScript: '#s',
          },
        ],
      ]);
  }

  // ---- the out-of-office reply ----

  async autoReply(userId: string): Promise<AutoReply> {
    const { rows } = await this.db.query<{ auto_reply: Partial<AutoReply> }>(
      'SELECT auto_reply FROM user_settings WHERE user_id = $1',
      [userId],
    );
    return { ...NO_REPLY, ...(rows[0]?.auto_reply ?? {}) };
  }

  async setAutoReply(
    userId: string,
    b: Record<string, any>,
    source: 'manual' | 'leave' | 'departure' = 'manual',
  ): Promise<AutoReply> {
    const old = await this.autoReply(userId);
    const next: AutoReply = {
      enabled: b.enabled === true,
      from: b.from ?? null,
      until: b.until ?? null,
      subject: typeof b.subject === 'string' ? b.subject : old.subject,
      body: typeof b.body === 'string' ? b.body : old.body,
      followLeave: b.followLeave !== false,
      source,
    };
    if (next.from && next.until && Date.parse(next.until) < Date.parse(next.from))
      bad('until is before from');
    await this.saveAutoReply(userId, next);
    return next;
  }

  private async saveAutoReply(userId: string, next: AutoReply): Promise<void> {
    const box = await this.mailbox(userId);
    await this.db.query(
      `INSERT INTO user_settings (user_id, auto_reply) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET auto_reply = $2`,
      [userId, JSON.stringify(next)],
    );
    await this.pushVacation(box, next);
  }

  /** The mail server answers each sender once a day while the reply is on, and never lists or bulk mail. */
  async pushVacation(box: MailboxRow, r: AutoReply): Promise<void> {
    await this.sw.one([
      'VacationResponse/set',
      {
        accountId: box.stalwart_id,
        update: {
          singleton: {
            isEnabled: r.enabled,
            fromDate: r.from,
            toDate: r.until,
            subject: r.subject,
            textBody: r.body,
          },
        },
      },
    ]);
  }

  /** An approved leave switches the reply on for its dates, unless the person turned following off (MAIL-009). */
  async leaveApproved(userId: string, startDate: string, endDate: string): Promise<void> {
    if (!(await this.boxes.byUser(userId))) return;
    const old = await this.autoReply(userId);
    if (!old.followLeave) return;
    await this.saveAutoReply(userId, {
      ...old,
      enabled: true,
      from: `${startDate}T00:00:00Z`,
      until: `${endDate}T23:59:59Z`,
      source: 'leave',
    });
  }

  async leaveCancelled(userId: string): Promise<void> {
    if (!(await this.boxes.byUser(userId))) return;
    const old = await this.autoReply(userId);
    if (old.source === 'leave' && old.enabled) await this.saveAutoReply(userId, { ...old, enabled: false });
  }

  // ---- app passwords ----

  async appPasswords(userId: string) {
    const { rows } = await this.db.query<{
      id: string;
      name: string;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      'SELECT id, name, created_at, last_used_at FROM app_passwords WHERE user_id = $1 ORDER BY created_at',
      [userId],
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: 'password' as const,
      createdAt: r.created_at.toISOString(),
      lastUsedAt: r.last_used_at?.toISOString() ?? null,
    }));
  }

  async createAppPassword(userId: string, name: string) {
    if (!name?.trim()) bad('name is required');
    const box = await this.mailbox(userId);
    const made = await this.sw.createAppPassword(box.stalwart_id, name.trim());
    const id = randomUUID();
    const { rows } = await this.db.query<{ created_at: Date }>(
      'INSERT INTO app_passwords (id, user_id, name, stalwart_id) VALUES ($1, $2, $3, $4) RETURNING created_at',
      [id, userId, name.trim(), made.id],
    );
    return {
      id,
      name: name.trim(),
      kind: 'password' as const,
      createdAt: rows[0].created_at.toISOString(),
      lastUsedAt: null,
      value: made.secret,
    };
  }

  async revokeAppPassword(userId: string, id: string): Promise<void> {
    const { rows } = await this.db.query<{ stalwart_id: string }>(
      'SELECT stalwart_id FROM app_passwords WHERE id = $1 AND user_id = $2',
      [/^[0-9a-f-]{36}$/.test(id) ? id : randomUUID(), userId],
    );
    if (!rows[0]) return missing();
    await this.sw.revokeAppPassword((await this.mailbox(userId)).stalwart_id, rows[0].stalwart_id);
    await this.db.query('DELETE FROM app_passwords WHERE id = $1', [id]);
  }
}
