import { resolveTxt } from 'node:dns/promises';
import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { IdClient } from './id-client';
import { Stalwart } from './stalwart/stalwart';
import { bad, conflict, missing } from './util';

export interface DnsRecord {
  kind: 'spf' | 'dkim' | 'dmarc';
  type: 'TXT';
  name: string;
  value: string;
  found: string | null;
  state: 'valid' | 'missing' | 'invalid' | 'weak' | 'pending';
  checkedAt: string | null;
  hint: string | null;
}

interface DomainRow {
  name: string;
  mail_enabled: boolean;
  is_primary: boolean;
  stalwart_id: string | null;
  zone: string;
  dns: DnsRecord[];
}

/** How TXT records are looked up: replaceable, so a test can publish a record without a DNS server. */
export class DnsLookup {
  async txt(name: string): Promise<string[]> {
    try {
      return (await resolveTxt(name)).map((parts) => parts.join(''));
    } catch {
      return [];
    }
  }
}

/** The records of a Stalwart zone file that a person has to publish: SPF, DKIM and DMARC (multi-line values joined). */
export function recordsOf(zone: string, domain: string): DnsRecord[] {
  const joined = zone.replace(/\(\s*\n([\s\S]*?)\n\)/g, (_m, inner: string) =>
    inner
      .split('\n')
      .map((l) => l.trim())
      .join(' '),
  );
  const out: DnsRecord[] = [];
  for (const line of joined.split('\n')) {
    const m = line.match(/^(\S+)\.\s+IN\s+TXT\s+(.*)$/);
    if (!m) continue;
    const name = m[1];
    const value = [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1]).join('');
    const kind = name.includes('_domainkey.')
      ? 'dkim'
      : name === `_dmarc.${domain}`
        ? 'dmarc'
        : name === domain && value.startsWith('v=spf1')
          ? 'spf'
          : null;
    if (kind)
      out.push({
        kind,
        type: 'TXT',
        name,
        value,
        found: null,
        state: 'pending',
        checkedAt: null,
        hint: null,
      });
  }
  return out;
}

const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();

/** The state of one record against what DNS answered. A DMARC policy of `none` is weak, not wrong. */
export function judge(r: DnsRecord, answers: string[]): Pick<DnsRecord, 'found' | 'state' | 'hint'> {
  const prefix = { spf: 'v=spf1', dkim: 'v=DKIM1', dmarc: 'v=DMARC1' }[r.kind];
  const found = answers.find((a) => a.startsWith(prefix) || (r.kind === 'dkim' && a.includes('p='))) ?? null;
  if (!found) return { found: null, state: 'missing', hint: null };
  if (r.kind === 'dmarc') {
    const policy = /p=(\w+)/.exec(found)?.[1];
    if (policy === 'none') return { found, state: 'weak', hint: 'la politique est none' };
    return { found, state: 'valid', hint: null };
  }
  if (r.kind === 'dkim') {
    const key = (s: string) => norm(/p=([^;]*)/.exec(s)?.[1] ?? '');
    return key(found) === key(r.value)
      ? { found, state: 'valid', hint: null }
      : { found, state: 'invalid', hint: null };
  }
  return norm(found) === norm(r.value)
    ? { found, state: 'valid', hint: null }
    : { found, state: 'invalid', hint: 'À renforcer' };
}

@Injectable()
export class Domains {
  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly id: IdClient,
    readonly dns: DnsLookup,
  ) {}

  async all(): Promise<DomainRow[]> {
    return (await this.db.query<DomainRow>('SELECT * FROM domains ORDER BY name')).rows;
  }

  async get(name: string): Promise<DomainRow | undefined> {
    return (await this.db.query<DomainRow>('SELECT * FROM domains WHERE name = $1', [name])).rows[0];
  }

  async primary(): Promise<DomainRow | undefined> {
    return (await this.db.query<DomainRow>('SELECT * FROM domains WHERE is_primary AND mail_enabled'))
      .rows[0];
  }

  /** A domain mail runs on: boxes can be made on it. */
  async enabled(name: string): Promise<DomainRow> {
    const d = await this.get(name);
    if (!d?.mail_enabled) return bad(`mail is not enabled on ${name}`);
    return d;
  }

  async view(d: DomainRow) {
    const [box, alias, list] = await Promise.all([
      this.db.query<{ n: string }>('SELECT count(*) n FROM mailboxes WHERE domain = $1', [d.name]),
      this.db.query<{ n: string }>(
        "SELECT count(*) n FROM aliases WHERE kind = 'alias' AND address LIKE $1",
        [`%@${d.name}`],
      ),
      this.db.query<{ n: string }>("SELECT count(*) n FROM aliases WHERE kind = 'list' AND address LIKE $1", [
        `%@${d.name}`,
      ]),
    ]);
    return {
      name: d.name,
      verified: true,
      mailEnabled: d.mail_enabled,
      primary: d.is_primary,
      mailboxCount: Number(box.rows[0].n),
      aliasCount: Number(alias.rows[0].n),
      listCount: Number(list.rows[0].n),
      dns: d.dns,
    };
  }

  /** The domains ID owns and Mail's side of them. A domain only Mail knows (made by hand) is listed too. */
  async list(auth: string) {
    const [mine, theirs] = await Promise.all([this.all(), this.id.domains(auth)]);
    const rows = new Map(mine.map((d) => [d.name, d]));
    const out = [];
    for (const idDomain of theirs ?? []) {
      const d = rows.get(idDomain.name);
      rows.delete(idDomain.name);
      out.push(
        d
          ? { ...(await this.view(d)), verified: idDomain.status === 'verified' }
          : {
              name: idDomain.name,
              verified: idDomain.status === 'verified',
              mailEnabled: false,
              primary: false,
              mailboxCount: 0,
              aliasCount: 0,
              listCount: 0,
              dns: [],
            },
      );
    }
    for (const d of rows.values()) out.push(await this.view(d));
    return out;
  }

  /** Turns mail on for a verified domain, or makes it the primary one. */
  async set(auth: string, name: string, patch: { mailEnabled?: boolean; primary?: boolean }) {
    const known = await this.get(name);
    if (patch.mailEnabled === false) {
      const used = await this.db.query('SELECT 1 FROM mailboxes WHERE domain = $1 LIMIT 1', [name]);
      if (used.rowCount) conflict('mail is used on this domain and cannot be turned off');
    }
    if (!known && patch.mailEnabled !== false) {
      const theirs = await this.id.domains(auth);
      if (!theirs?.some((d) => d.name === name && d.status === 'verified'))
        bad('this domain is not verified in ID');
      const sw = await this.sw.ensureDomain(name);
      await this.db.query(
        'INSERT INTO domains (name, mail_enabled, stalwart_id, zone) VALUES ($1, true, $2, $3)',
        [name, sw.id, sw.zone],
      );
    } else if (!known) {
      return missing('unknown domain');
    }
    if (patch.mailEnabled !== undefined)
      await this.db.query('UPDATE domains SET mail_enabled = $2 WHERE name = $1', [name, patch.mailEnabled]);
    if (patch.primary) {
      await this.enabled(name);
      await this.db.tx(async (c) => {
        await c.query('UPDATE domains SET is_primary = false WHERE is_primary');
        await c.query('UPDATE domains SET is_primary = true WHERE name = $1', [name]);
      });
    }
    await this.refreshRecords(name);
    return this.view((await this.get(name)) as DomainRow);
  }

  /** Reads the zone Stalwart wants, keeps the last DNS answer of each record that did not change. */
  private async refreshRecords(name: string): Promise<DomainRow> {
    const d = (await this.get(name)) as DomainRow;
    const sw = await this.sw.domain(name);
    const zone = sw?.zone ?? d.zone;
    const old = new Map(d.dns.map((r) => [`${r.kind}:${r.name}`, r]));
    const dns = recordsOf(zone, name).map((r) => ({
      ...r,
      ...(old.get(`${r.kind}:${r.name}`)?.value === r.value ? old.get(`${r.kind}:${r.name}`) : {}),
    }));
    await this.db.query('UPDATE domains SET zone = $2, dns = $3 WHERE name = $1', [
      name,
      zone,
      JSON.stringify(dns),
    ]);
    return { ...d, zone, dns };
  }

  async records(name: string): Promise<DnsRecord[]> {
    const d = await this.get(name);
    if (!d) return missing('unknown domain');
    return (await this.refreshRecords(name)).dns;
  }

  /** Looks every record up in DNS now. */
  async check(name: string): Promise<DnsRecord[]> {
    const records = await this.records(name);
    const now = new Date().toISOString();
    const checked = await Promise.all(
      records.map(async (r) => ({ ...r, ...judge(r, await this.dns.txt(r.name)), checkedAt: now })),
    );
    await this.db.query('UPDATE domains SET dns = $2, checked_at = now() WHERE name = $1', [
      name,
      JSON.stringify(checked),
    ]);
    return checked;
  }
}
