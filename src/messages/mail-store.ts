import { Injectable } from '@nestjs/common';
import { Stalwart } from '../stalwart/stalwart';

export const SYSTEM_ROLES = ['inbox', 'drafts', 'sent', 'archive', 'junk', 'trash'] as const;
export type Role = (typeof SYSTEM_ROLES)[number];

/** A mailbox of the mail server (a folder), as far as Mail reads it. */
interface JMailbox {
  id: string;
  name: string;
  role?: string | null;
  parentId?: string | null;
  unreadEmails?: number;
  totalEmails?: number;
}

export interface JFolder {
  id: string;
  name: string;
  role: Role | null;
  parentId: string | null;
  unreadCount: number;
  totalCount: number;
}

export interface JAddress {
  name: string | null;
  email: string;
}

export interface JEmail {
  id: string;
  threadId: string;
  mailboxIds: Record<string, boolean>;
  keywords: Record<string, boolean>;
  from?: JAddress[] | null;
  to?: JAddress[] | null;
  cc?: JAddress[] | null;
  bcc?: JAddress[] | null;
  replyTo?: JAddress[] | null;
  subject?: string;
  receivedAt: string;
  sentAt?: string | null;
  messageId?: string[] | null;
  hasAttachment?: boolean;
  preview?: string;
  size?: number;
  htmlBody?: Array<{ partId: string }>;
  textBody?: Array<{ partId: string }>;
  bodyValues?: Record<string, { value: string }>;
  attachments?: Array<{ blobId: string; name?: string | null; size: number; type: string }>;
  'header:X-Tunako-Sent-By:asText'?: string | null;
}

export interface Search {
  folderId?: string;
  q?: string;
  from?: string;
  participant?: string;
  since?: string;
  until?: string;
  hasAttachment?: boolean;
  unread?: boolean;
  /** Search everywhere but the trash and the junk folder. */
  everywhere?: boolean;
}

const LIST_PROPS = [
  'id',
  'threadId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'subject',
  'receivedAt',
  'sentAt',
  'preview',
  'hasAttachment',
];
const FULL_PROPS = [
  ...LIST_PROPS,
  'cc',
  'bcc',
  'replyTo',
  'messageId',
  'size',
  'htmlBody',
  'textBody',
  'bodyValues',
  'attachments',
  'header:X-Tunako-Sent-By:asText',
];

/** Everything Mail asks a mailbox of the mail server, as JMAP calls on one account. Nothing about rights here. */
@Injectable()
export class MailStore {
  constructor(private readonly sw: Stalwart) {}

  // ---- folders ----

  async folders(account: string): Promise<JFolder[]> {
    let list = await this.rawFolders(account);
    // Stalwart does not make an archive folder: Mail adds the one the contract promises.
    if (!list.some((f) => f.role === 'archive')) {
      await this.sw.one([
        'Mailbox/set',
        { accountId: account, create: { a: { name: 'Archive', role: 'archive' } } },
      ]);
      list = await this.rawFolders(account);
    }
    return list;
  }

  private async rawFolders(account: string): Promise<JFolder[]> {
    const r = await this.sw.one<{ list: JMailbox[] }>([
      'Mailbox/get',
      { accountId: account, properties: ['id', 'name', 'role', 'parentId', 'totalEmails', 'unreadEmails'] },
    ]);
    return r.list.map((f) => ({
      id: f.id,
      name: f.name,
      role: SYSTEM_ROLES.find((r) => r === f.role) ?? null,
      parentId: f.parentId ?? null,
      unreadCount: f.unreadEmails ?? 0,
      totalCount: f.totalEmails ?? 0,
    }));
  }

  async folderByRole(account: string, role: Role): Promise<string> {
    const f = (await this.folders(account)).find((x) => x.role === role);
    if (!f) throw new Error(`no ${role} folder`);
    return f.id;
  }

  async createFolder(account: string, name: string, parentId: string | null): Promise<string> {
    const r = await this.sw.one<{ created: { f: { id: string } } }>([
      'Mailbox/set',
      { accountId: account, create: { f: { name, parentId } } },
    ]);
    return r.created.f.id;
  }

  async updateFolder(
    account: string,
    id: string,
    patch: { name?: string; parentId?: string | null },
  ): Promise<void> {
    await this.sw.one(['Mailbox/set', { accountId: account, update: { [id]: patch } }]);
  }

  /** Deleting a folder sends what is in it to the trash first: nothing is lost. */
  async deleteFolder(account: string, id: string): Promise<void> {
    const trash = await this.folderByRole(account, 'trash');
    const all = await this.rawFolders(account);
    // Children first: the server refuses to delete a folder that still has one.
    const family = (parent: string): string[] =>
      all.filter((f) => f.parentId === parent).flatMap((f) => [...family(f.id), f.id]);
    for (const folder of [...family(id), id]) {
      const ids = await this.queryIds(account, { folderId: folder }, 0, 5000);
      if (ids.length > 0) await this.moveEmails(account, ids, trash);
      await this.sw.one(['Mailbox/set', { accountId: account, destroy: [folder] }]);
    }
  }

  // ---- reading ----

  private filter(s: Search, junk?: string[]): Record<string, unknown> {
    const and: Record<string, unknown>[] = [];
    if (s.folderId) and.push({ inMailbox: s.folderId });
    else if (s.everywhere && junk?.length) and.push({ inMailboxOtherThan: junk });
    if (s.q) and.push({ text: s.q });
    if (s.from) and.push({ from: s.from });
    if (s.participant)
      and.push({
        operator: 'OR',
        conditions: [{ from: s.participant }, { to: s.participant }, { cc: s.participant }],
      });
    if (s.since) and.push({ after: s.since });
    if (s.until) and.push({ before: s.until });
    if (s.hasAttachment) and.push({ hasAttachment: true });
    if (s.unread) and.push({ notKeyword: '$seen' });
    return and.length === 1 ? and[0] : { operator: 'AND', conditions: and };
  }

  /** Every email id matching, newest first (used by the actions that work on a whole folder). */
  async queryIds(
    account: string,
    s: Search,
    position: number,
    limit: number,
    collapse = false,
  ): Promise<string[]> {
    const junk = s.everywhere ? await this.junkAndTrash(account) : undefined;
    const r = await this.sw.one<{ ids: string[] }>([
      'Email/query',
      {
        accountId: account,
        filter: this.filter(s, junk),
        sort: [{ property: 'receivedAt', isAscending: false }],
        collapseThreads: collapse,
        position,
        limit,
      },
    ]);
    return r.ids;
  }

  private async junkAndTrash(account: string): Promise<string[]> {
    return (await this.folders(account))
      .filter((f) => f.role === 'junk' || f.role === 'trash')
      .map((f) => f.id);
  }

  async emails(account: string, ids: string[], full = false): Promise<JEmail[]> {
    if (ids.length === 0) return [];
    const r = await this.sw.one<{ list: JEmail[] }>([
      'Email/get',
      {
        accountId: account,
        ids,
        properties: full ? FULL_PROPS : LIST_PROPS,
        ...(full
          ? { fetchHTMLBodyValues: true, fetchTextBodyValues: true, maxBodyValueBytes: 2_000_000 }
          : {}),
      },
    ]);
    return r.list;
  }

  async threadEmailIds(account: string, threadIds: string[]): Promise<Record<string, string[]>> {
    if (threadIds.length === 0) return {};
    const r = await this.sw.one<{ list: Array<{ id: string; emailIds: string[] }> }>([
      'Thread/get',
      { accountId: account, ids: threadIds },
    ]);
    return Object.fromEntries(r.list.map((t) => [t.id, t.emailIds]));
  }

  /** One page of conversations: the newest email of each thread, then every email of those threads. */
  async threadPage(
    account: string,
    s: Search,
    position: number,
    limit: number,
    collapse: boolean,
  ): Promise<{ head: JEmail[]; byThread: Record<string, JEmail[]>; more: boolean }> {
    const ids = await this.queryIds(account, s, position, limit + 1, collapse);
    const more = ids.length > limit;
    const head = await this.emails(account, ids.slice(0, limit));
    // The order of the query is kept: JMAP does not promise it for `get`.
    const order = new Map(ids.map((id, i) => [id, i]));
    head.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    if (!collapse) return { head, byThread: {}, more };
    const threads = await this.threadEmailIds(account, [...new Set(head.map((e) => e.threadId))]);
    const all = await this.emails(account, Object.values(threads).flat());
    const byThread: Record<string, JEmail[]> = {};
    for (const e of all) {
      byThread[e.threadId] = [...(byThread[e.threadId] ?? []), e];
    }
    return { head, byThread, more };
  }

  async thread(account: string, threadId: string): Promise<JEmail[]> {
    const ids = (await this.threadEmailIds(account, [threadId]))[threadId] ?? [];
    const list = await this.emails(account, ids, true);
    return list.sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));
  }

  async email(account: string, id: string): Promise<JEmail | null> {
    return (await this.emails(account, [id], true))[0] ?? null;
  }

  /** The whole message as received (RFC 5322), for an export. */
  async rawMessage(account: string, emailId: string): Promise<Buffer> {
    const r = await this.sw.one<{ list: Array<{ blobId: string }> }>([
      'Email/get',
      { accountId: account, ids: [emailId], properties: ['blobId'] },
    ]);
    return this.blob(account, r.list[0].blobId, 'message.eml');
  }

  async blob(account: string, blobId: string, name: string): Promise<Buffer> {
    const res = await this.sw.raw(
      `/jmap/download/${account}/${blobId}/${encodeURIComponent(name || 'file')}?accept=application/octet-stream`,
    );
    if (!res.ok) throw new Error(`blob ${blobId} answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  // ---- changing ----

  async moveEmails(
    account: string,
    ids: string[],
    folderId: string,
    keywords: Record<string, boolean | null> = {},
  ): Promise<void> {
    const patch = Object.fromEntries(
      ids.map((id) => [
        id,
        {
          mailboxIds: { [folderId]: true },
          ...Object.fromEntries(Object.entries(keywords).map(([k, v]) => [`keywords/${k}`, v])),
        },
      ]),
    );
    await this.sw.one(['Email/set', { accountId: account, update: patch }]);
  }

  async setKeyword(account: string, ids: string[], keyword: string, on: boolean): Promise<void> {
    const patch = Object.fromEntries(ids.map((id) => [id, { [`keywords/${keyword}`]: on ? true : null }]));
    await this.sw.one(['Email/set', { accountId: account, update: patch }]);
  }

  async destroyEmails(account: string, ids: string[]): Promise<void> {
    await this.sw.one(['Email/set', { accountId: account, destroy: ids }]);
  }

  /** The emails of the trash that came in before `before`, to be deleted for good (MAIL-006: 30 days). */
  async oldTrash(account: string, before: Date): Promise<string[]> {
    const trash = await this.folderByRole(account, 'trash');
    const r = await this.sw.one<{ ids: string[] }>([
      'Email/query',
      { accountId: account, filter: { inMailbox: trash, before: before.toISOString() }, limit: 500 },
    ]);
    return r.ids;
  }

  /** Imports raw RFC 5322 into a folder (migration, tests), returns the new email id. */
  async importRaw(
    account: string,
    folderId: string,
    raw: Buffer,
    keywords: Record<string, boolean> = {},
  ): Promise<string> {
    const up = await this.sw.raw(`/jmap/upload/${account}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'message/rfc822' },
      body: new Uint8Array(raw),
    });
    const { blobId } = (await up.json()) as { blobId: string };
    const r = await this.sw.one<{ created: { i: { id: string } } }>([
      'Email/import',
      { accountId: account, emails: { i: { blobId, mailboxIds: { [folderId]: true }, keywords } } },
    ]);
    return r.created.i.id;
  }

  async uploadBlob(account: string, bytes: Buffer, type: string): Promise<string> {
    const up = await this.sw.raw(`/jmap/upload/${account}/`, {
      method: 'POST',
      headers: { 'Content-Type': type },
      body: new Uint8Array(bytes),
    });
    if (!up.ok) throw new Error(`blob upload answered ${up.status}`);
    return ((await up.json()) as { blobId: string }).blobId;
  }

  // ---- sending ----

  async identityId(account: string, address: string): Promise<string> {
    const r = await this.sw.one<{ list: Array<{ id: string; email: string }> }>([
      'Identity/get',
      { accountId: account },
    ]);
    const found = r.list.find((i) => i.email.toLowerCase() === address.toLowerCase());
    if (found) return found.id;
    const c = await this.sw.one<{ created: { i: { id: string } } }>([
      'Identity/set',
      { accountId: account, create: { i: { email: address, name: '' } } },
    ]);
    return c.created.i.id;
  }

  /**
   * Builds the message in the Drafts folder, submits it, then files it in Sent: one JMAP request, so a message is
   * never half sent. Delivery to a local address is immediate; anything else goes into Stalwart's own queue.
   */
  async send(
    account: string,
    msg: {
      from: JAddress;
      to: JAddress[];
      cc: JAddress[];
      bcc: JAddress[];
      subject: string;
      html: string;
      text: string;
      inReplyTo?: string[];
      references?: string[];
      headers?: Record<string, string>;
      calendar?: string;
      attachments?: Array<{ blobId: string; name: string; type: string }>;
    },
  ): Promise<{ emailId: string; threadId: string; messageId: string }> {
    const drafts = await this.folderByRole(account, 'drafts');
    const sent = await this.folderByRole(account, 'sent');
    const identityId = await this.identityId(account, msg.from.email);
    const parts: unknown[] = [
      { partId: 'text', type: 'text/plain' },
      { partId: 'html', type: 'text/html' },
    ];
    const bodyValues: Record<string, unknown> = { text: { value: msg.text }, html: { value: msg.html } };
    if (msg.calendar) {
      parts.push({ partId: 'ics', type: 'text/calendar; method=REQUEST; charset=utf-8' });
      bodyValues.ics = { value: msg.calendar };
    }
    const alternative = { type: 'multipart/alternative', subParts: parts };
    const structure = msg.attachments?.length
      ? {
          type: 'multipart/mixed',
          subParts: [
            alternative,
            ...msg.attachments.map((a) => ({
              blobId: a.blobId,
              name: a.name,
              type: a.type,
              disposition: 'attachment',
            })),
          ],
        }
      : alternative;
    const email: Record<string, unknown> = {
      mailboxIds: { [drafts]: true },
      keywords: { $draft: true, $seen: true },
      from: [msg.from],
      to: msg.to,
      cc: msg.cc,
      bcc: msg.bcc,
      subject: msg.subject,
      bodyStructure: structure,
      bodyValues,
      ...(msg.inReplyTo?.length ? { inReplyTo: msg.inReplyTo } : {}),
      ...(msg.references?.length ? { references: msg.references } : {}),
      ...Object.fromEntries(Object.entries(msg.headers ?? {}).map(([k, v]) => [`header:${k}:asText`, v])),
    };
    const rcpt = [...msg.to, ...msg.cc, ...msg.bcc].map((a) => ({ email: a.email }));
    const replies = await this.sw.call([
      ['Email/set', { accountId: account, create: { m: email } }, 'e'],
      [
        'EmailSubmission/set',
        {
          accountId: account,
          create: {
            s: { identityId, emailId: '#m', envelope: { mailFrom: { email: msg.from.email }, rcptTo: rcpt } },
          },
          onSuccessUpdateEmail: {
            '#s': { 'keywords/$draft': null, [`mailboxIds/${drafts}`]: null, [`mailboxIds/${sent}`]: true },
          },
        },
        's',
      ],
      [
        'Email/get',
        {
          accountId: account,
          '#ids': { resultOf: 'e', name: 'Email/set', path: '/created/m/id' },
          properties: ['id', 'threadId', 'messageId'],
        },
        'g',
      ],
    ]);
    const got = (replies.find((r) => r[0] === 'Email/get')?.[1] as { list: unknown[] } | undefined)
      ?.list[0] as {
      id: string;
      threadId: string;
      messageId: string[];
    };
    return { emailId: got.id, threadId: got.threadId, messageId: got.messageId?.[0] ?? '' };
  }
}
