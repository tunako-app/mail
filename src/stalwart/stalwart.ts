import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';

export type Call = [method: string, args: Record<string, unknown>, tag?: string];
/** What a JMAP answer holds: read through the types each caller names (`one<T>`), never assumed. */
export type Json = Record<string, unknown>;
type Reply = [method: string, args: Json, tag: string];

/** What Stalwart refused, with its own words. */
export class StalwartError extends Error {
  constructor(
    message: string,
    readonly type = 'error',
  ) {
    super(message);
  }
}

const USING = [
  'urn:ietf:params:jmap:core',
  'urn:stalwart:jmap',
  'urn:ietf:params:jmap:mail',
  'urn:ietf:params:jmap:submission',
  'urn:ietf:params:jmap:vacationresponse',
  'urn:ietf:params:jmap:sieve',
  'urn:ietf:params:jmap:blob',
  'urn:ietf:params:jmap:calendars',
  'urn:ietf:params:jmap:contacts',
];

/**
 * The one door to Stalwart. The Mail service signs in as an administrator and acts on any account by naming its
 * `accountId` in the JMAP call, so it never holds a password of a person: a person's rights are checked by Mail
 * (OpenFGA) before a call is made, and Stalwart is never reachable from outside.
 *
 * Environment: STALWART_URL (default the development server), STALWART_ADMIN_USER (default `admin`),
 * STALWART_ADMIN_PASSWORD.
 */
@Injectable()
export class Stalwart {
  private readonly log = new Logger('Stalwart');
  readonly url = (process.env.STALWART_URL ?? 'http://127.0.0.1:5190').replace(/\/$/, '');
  private readonly auth = `Basic ${Buffer.from(
    `${process.env.STALWART_ADMIN_USER ?? 'admin'}:${process.env.STALWART_ADMIN_PASSWORD ?? ''}`,
  ).toString('base64')}`;

  private async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    try {
      return await fetch(`${this.url}${path}`, {
        ...init,
        headers: { Authorization: this.auth, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      this.log.error(`Stalwart is not reachable on ${this.url}: ${(err as Error).message}`);
      throw new ServiceUnavailableException('the mail server is not reachable');
    }
  }

  /** One JMAP request. An error answer, or a method that refused an item, throws with Stalwart's description. */
  async call(calls: Call[]): Promise<Reply[]> {
    const res = await this.fetch('/jmap/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ using: USING, methodCalls: calls.map(([m, a, t], i) => [m, a, t ?? `c${i}`]) }),
    });
    const body = (await res.json().catch(() => ({}))) as { methodResponses?: Reply[]; detail?: string };
    if (!res.ok || !body.methodResponses)
      throw new StalwartError(body.detail ?? `Stalwart answered ${res.status}`, String(res.status));
    for (const [method, args] of body.methodResponses) {
      if (method === 'error')
        throw new StalwartError(`${args.type}: ${args.description ?? ''}`, String(args.type));
      for (const key of ['notCreated', 'notUpdated', 'notDestroyed'] as const) {
        const failed = Object.values((args[key] as Json | undefined) ?? {})[0] as
          | { type: string; description?: string }
          | undefined;
        if (failed) throw new StalwartError(`${failed.type}: ${failed.description ?? ''}`, failed.type);
      }
    }
    return body.methodResponses;
  }

  /** The arguments of the first answer. */
  async one<T = Json>(call: Call): Promise<T> {
    return (await this.call([call]))[0][1] as T;
  }

  /** A raw HTTP call (blob upload and download). */
  raw(path: string, init?: RequestInit): Promise<Response> {
    return this.fetch(path, init);
  }

  async alive(): Promise<boolean> {
    try {
      return (await fetch(`${this.url}/healthz/live`, { signal: AbortSignal.timeout(2000) })).ok;
    } catch {
      return false;
    }
  }

  // ---- the registry: domains, accounts, lists ----

  /** A domain by name, with the DNS zone Stalwart wants published. Null when unknown. */
  async domain(name: string): Promise<{ id: string; zone: string } | null> {
    const r = await this.one<{ list: Array<{ id: string; name: string; dnsZoneFile?: string }> }>([
      'x:Domain/get',
      { ids: null, properties: ['name', 'dnsZoneFile'] },
    ]);
    const d = r.list.find((x) => x.name === name);
    return d ? { id: d.id, zone: d.dnsZoneFile ?? '' } : null;
  }

  /** Creates the domain (DKIM keys are made by the server) unless it exists. */
  async ensureDomain(name: string): Promise<{ id: string; zone: string }> {
    const known = await this.domain(name);
    if (known) return known;
    await this.one([
      'x:Domain/set',
      {
        create: {
          d: {
            name,
            certificateManagement: { '@type': 'Manual' },
            dkimManagement: {
              '@type': 'Automatic',
              algorithms: { Dkim1Ed25519Sha256: true, Dkim1RsaSha256: true },
            },
            dnsManagement: { '@type': 'Manual' },
          },
        },
      },
    ]);
    // The zone file (with the DKIM public keys) is filled a moment after the keys are made.
    for (let i = 0; i < 20; i++) {
      const d = await this.domain(name);
      if (d?.zone.includes('_domainkey')) return d;
      await new Promise((r) => setTimeout(r, 250));
    }
    return (await this.domain(name)) as { id: string; zone: string };
  }

  async deleteDomain(name: string): Promise<void> {
    const d = await this.domain(name);
    if (d) await this.one(['x:Domain/set', { destroy: [d.id] }]);
  }

  /** The account of this name on this domain, or null. */
  async findAccount(name: string, domainId: string): Promise<string | null> {
    const r = await this.one<{ list: Array<{ id: string; name: string; domainId: string }> }>([
      'x:Account/get',
      { ids: null, properties: ['name', 'domainId'] },
    ]);
    return r.list.find((a) => a.name === name && a.domainId === domainId)?.id ?? null;
  }

  async createAccount(
    name: string,
    domainId: string,
    opts: { quotaBytes?: number; description?: string } = {},
  ): Promise<string> {
    const r = await this.one<{ created: { a: { id: string } } }>([
      'x:Account/set',
      {
        create: {
          a: {
            '@type': 'User',
            name,
            domainId,
            description: opts.description ?? null,
            ...(opts.quotaBytes ? { quotas: { maxDiskQuota: opts.quotaBytes } } : {}),
          },
        },
      },
    ]);
    return r.created.a.id;
  }

  /** Patches an account (quota, aliases). Patch keys use JMAP's `a/b` paths. */
  async updateAccount(id: string, patch: Record<string, unknown>): Promise<void> {
    await this.one(['x:Account/set', { update: { [id]: patch } }]);
  }

  async setQuota(accountId: string, bytes: number): Promise<void> {
    await this.updateAccount(accountId, { 'quotas/maxDiskQuota': bytes });
  }

  async setAliases(accountId: string, addresses: Array<{ name: string; domainId: string }>): Promise<void> {
    const aliases = Object.fromEntries(addresses.map((a, i) => [String(i), { ...a, enable: true }]));
    await this.updateAccount(accountId, { aliases });
  }

  /**
   * The allowed and blocked senders of one account. Stalwart keeps them per account (a blocked sender's mail goes to
   * Junk, an allowed one's never does), so the organization's two lists are written into every account.
   */
  async setSenderLists(accountId: string, lists: { allow: string[]; block: string[] }): Promise<void> {
    for (const [type, list] of [
      ['SafeSender', lists.allow],
      ['BlockedSender', lists.block],
    ] as const) {
      const old = await this.one<{ list: Array<{ id: string }> }>([
        `x:${type}/get`,
        { accountId, ids: null, properties: ['address'] },
      ]);
      if (old.list.length)
        await this.one([`x:${type}/set`, { accountId, destroy: old.list.map((x) => x.id) }]);
      if (list.length)
        await this.one([
          `x:${type}/set`,
          { accountId, create: Object.fromEntries(list.map((address, i) => [`s${i}`, { address }])) },
        ]);
    }
  }

  async deleteAccount(id: string): Promise<void> {
    await this.one(['x:Account/set', { destroy: [id] }]);
  }

  async usedBytes(accountId: string): Promise<number> {
    const r = await this.one<{ list: Array<{ usedDiskQuota?: number }> }>([
      'x:Account/get',
      { ids: [accountId], properties: ['usedDiskQuota'] },
    ]);
    return Number(r.list[0]?.usedDiskQuota ?? 0);
  }

  /** Every account with what it uses, for the admin screen (no content). */
  async usages(): Promise<Map<string, number>> {
    const r = await this.one<{ list: Array<{ id: string; usedDiskQuota?: number }> }>([
      'x:Account/get',
      { ids: null, properties: ['usedDiskQuota'] },
    ]);
    return new Map(r.list.map((a) => [a.id, Number(a.usedDiskQuota ?? 0)]));
  }

  async createList(name: string, domainId: string, recipients: string[]): Promise<string> {
    const r = await this.one<{ created: { l: { id: string } } }>([
      'x:MailingList/set',
      { create: { l: { name, domainId, recipients: Object.fromEntries(recipients.map((a) => [a, true])) } } },
    ]);
    return r.created.l.id;
  }

  async setListRecipients(id: string, recipients: string[]): Promise<void> {
    await this.one([
      'x:MailingList/set',
      { update: { [id]: { recipients: Object.fromEntries(recipients.map((a) => [a, true])) } } },
    ]);
  }

  async deleteList(id: string): Promise<void> {
    await this.one(['x:MailingList/set', { destroy: [id] }]);
  }

  /** A password for a third-party client (IMAP, SMTP, CalDAV, CardDAV). Shown once: Stalwart keeps a hash. */
  async createAppPassword(accountId: string, description: string): Promise<{ id: string; secret: string }> {
    const r = await this.one<{ created: { p: { id: string; secret: string } } }>([
      'x:AppPassword/set',
      { accountId, create: { p: { description } } },
    ]);
    return r.created.p;
  }

  async revokeAppPassword(accountId: string, id: string): Promise<void> {
    await this.one(['x:AppPassword/set', { accountId, destroy: [id] }]);
  }
}
