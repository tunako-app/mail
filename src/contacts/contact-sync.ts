import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { StalwartHome } from '../calendar/cal-sync';
import { Stalwart } from '../stalwart/stalwart';

interface BookRow {
  id: string;
  name: string;
  kind: 'personal' | 'shared' | 'directory' | 'crm';
  owner_id: string | null;
  jmap_account: string | null;
  jmap_id: string | null;
}

interface ContactRow {
  id: string;
  address_book_id: string;
  name: string;
  emails: Array<{ address: string; label?: string }>;
  phones: Array<{ number: string; label?: string }>;
  organization: string | null;
  job_title: string | null;
  notes: string | null;
  jmap_account: string | null;
  jmap_id: string | null;
}

interface JsCard {
  id: string;
  name?: { full?: string };
  emails?: Record<string, { address?: string; contexts?: Record<string, boolean> }>;
  phones?: Record<string, { number?: string; contexts?: Record<string, boolean> }>;
  organizations?: Record<string, { name?: string }>;
  titles?: Record<string, { name?: string }>;
  notes?: Record<string, { note?: string }>;
  addressBookIds?: Record<string, boolean>;
}

const label = (c?: Record<string, boolean>) => Object.keys(c ?? {})[0];

/** A contact as a JSContact card. */
export function toCard(c: ContactRow, bookId: string): Record<string, unknown> {
  return {
    '@type': 'Card',
    version: '1.0',
    uid: `${c.id}@tunako`,
    kind: 'individual',
    addressBookIds: { [bookId]: true },
    name: { '@type': 'Name', full: c.name },
    emails: c.emails.length
      ? Object.fromEntries(
          c.emails.map((e, i) => [
            `e${i}`,
            {
              '@type': 'EmailAddress',
              address: e.address,
              ...(e.label ? { contexts: { [e.label === 'travail' ? 'work' : e.label]: true } } : {}),
            },
          ]),
        )
      : null,
    phones: c.phones.length
      ? Object.fromEntries(
          c.phones.map((p, i) => [
            `p${i}`,
            { '@type': 'Phone', number: p.number, ...(p.label ? { contexts: { [p.label]: true } } : {}) },
          ]),
        )
      : null,
    organizations: c.organization ? { o: { '@type': 'Organization', name: c.organization } } : null,
    titles: c.job_title ? { t: { '@type': 'Title', name: c.job_title, kind: 'title' } } : null,
    notes: c.notes ? { n: { '@type': 'Note', note: c.notes } } : null,
  };
}

export function fromCard(js: JsCard) {
  return {
    name: js.name?.full ?? '(sans nom)',
    emails: Object.values(js.emails ?? {})
      .filter((e) => e.address)
      .map((e) => ({
        address: e.address as string,
        ...(label(e.contexts) ? { label: label(e.contexts) === 'work' ? 'travail' : label(e.contexts) } : {}),
      })),
    phones: Object.values(js.phones ?? {})
      .filter((p) => p.number)
      .map((p) => ({
        number: p.number as string,
        ...(label(p.contexts) ? { label: label(p.contexts) } : {}),
      })),
    organization: Object.values(js.organizations ?? {})[0]?.name ?? null,
    jobTitle: Object.values(js.titles ?? {})[0]?.name ?? null,
    notes: Object.values(js.notes ?? {})[0]?.note ?? null,
  };
}

/**
 * Contacts in Stalwart (JMAP ContactCard, so CardDAV): a person's own book in their account, the shared, directory
 * and CRM books in the shared account, shared account by account. Mail writes there on every change and, before it
 * reads, takes in what was changed or deleted in a phone's address book.
 */
@Injectable()
export class ContactSync {
  private readonly log = new Logger('ContactSync');
  private readonly pulled = new Map<string, number>();

  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly home: StalwartHome,
  ) {}

  async ensureBook(b: BookRow): Promise<{ account: string; id: string } | null> {
    if (b.jmap_account && b.jmap_id) return { account: b.jmap_account, id: b.jmap_id };
    const own = b.kind === 'personal' && b.owner_id;
    const account = own ? await this.home.accountOf(b.owner_id as string) : await this.home.serviceAccount();
    if (!account) return null;
    let id: string;
    if (own) {
      const list = await this.sw.one<{ list: Array<{ id: string; isDefault: boolean }> }>([
        'AddressBook/get',
        { accountId: account, properties: ['isDefault'] },
      ]);
      id = (list.list.find((x) => x.isDefault) ?? list.list[0]).id;
      await this.sw.one(['AddressBook/set', { accountId: account, update: { [id]: { name: b.name } } }]);
    } else {
      id = (
        await this.sw.one<{ created: { b: { id: string } } }>([
          'AddressBook/set',
          { accountId: account, create: { b: { name: b.name } } },
        ])
      ).created.b.id;
    }
    await this.db.query('UPDATE address_books SET jmap_account = $2, jmap_id = $3 WHERE id = $1', [
      b.id,
      account,
      id,
    ]);
    await this.syncShares(b.id);
    return { account, id };
  }

  async syncShares(bookId: string): Promise<void> {
    const b = (await this.db.query<BookRow>('SELECT * FROM address_books WHERE id = $1', [bookId])).rows[0];
    if (!b?.jmap_id || !b.jmap_account) return;
    const shares = (
      await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
        'SELECT subject_type, subject_id, role FROM address_book_shares WHERE address_book_id = $1',
        [bookId],
      )
    ).rows;
    const shareWith = await this.home.grants(
      shares,
      b.jmap_account,
      b.owner_id,
      b.kind === 'directory' || b.kind === 'crm',
      'book',
    );
    await this.sw.one([
      'AddressBook/set',
      {
        accountId: b.jmap_account,
        update: { [b.jmap_id]: { shareWith: Object.keys(shareWith).length ? shareWith : null } },
      },
    ]);
  }

  async renameBook(b: BookRow): Promise<void> {
    if (b.jmap_id && b.jmap_account)
      await this.sw.one([
        'AddressBook/set',
        { accountId: b.jmap_account, update: { [b.jmap_id]: { name: b.name } } },
      ]);
  }

  async dropBook(b: { jmap_account: string | null; jmap_id: string | null }): Promise<void> {
    if (b.jmap_id && b.jmap_account)
      await this.sw
        .one([
          'AddressBook/set',
          { accountId: b.jmap_account, destroy: [b.jmap_id], onDestroyRemoveContents: true },
        ])
        .catch((err) => this.log.warn(`book not removed: ${(err as Error).message}`));
  }

  /** Writes a contact in Stalwart. Never throws: an address book server that is down must not lose the contact. */
  async push(contactId: string): Promise<void> {
    try {
      const c = (await this.db.query<ContactRow>('SELECT * FROM contacts WHERE id = $1', [contactId]))
        .rows[0];
      if (!c) return;
      const b = (
        await this.db.query<BookRow>('SELECT * FROM address_books WHERE id = $1', [c.address_book_id])
      ).rows[0];
      const target = await this.ensureBook(b);
      if (!target) return;
      const card = toCard(c, target.id);
      if (c.jmap_id && c.jmap_account === target.account) {
        await this.sw.one(['ContactCard/set', { accountId: target.account, update: { [c.jmap_id]: card } }]);
      } else {
        const r = await this.sw.one<{ created: { c: { id: string } } }>([
          'ContactCard/set',
          { accountId: target.account, create: { c: card } },
        ]);
        await this.db.query('UPDATE contacts SET jmap_account = $2, jmap_id = $3 WHERE id = $1', [
          contactId,
          target.account,
          r.created.c.id,
        ]);
      }
    } catch (err) {
      this.log.warn(`contact ${contactId} not written to the address book server: ${(err as Error).message}`);
    }
  }

  async remove(c: { jmap_account: string | null; jmap_id: string | null }): Promise<void> {
    if (c.jmap_id && c.jmap_account)
      await this.sw
        .one(['ContactCard/set', { accountId: c.jmap_account, destroy: [c.jmap_id] }])
        .catch((err) => this.log.warn(`contact not removed: ${(err as Error).message}`));
  }

  async pullFor(userIds: string[]): Promise<void> {
    const accounts = new Set<string>();
    for (const u of userIds) {
      const a = await this.home.accountOf(u);
      if (a) accounts.add(a);
    }
    accounts.add(await this.home.serviceAccount().catch(() => ''));
    for (const a of accounts)
      if (a) await this.pull(a).catch((err) => this.log.warn(`pull ${a}: ${(err as Error).message}`));
  }

  /** The people's books of an account: what was added, changed or deleted in Stalwart is taken in. Directory and CRM books are Mail's own. */
  async pull(account: string): Promise<void> {
    if (Date.now() - (this.pulled.get(account) ?? 0) < 2000) return;
    this.pulled.set(account, Date.now());
    const books = (
      await this.db.query<BookRow>(
        "SELECT * FROM address_books WHERE jmap_account = $1 AND jmap_id IS NOT NULL AND kind IN ('personal', 'shared')",
        [account],
      )
    ).rows;
    if (books.length === 0) return;
    const byJmap = new Map(books.map((b) => [b.jmap_id as string, b]));
    const r = await this.sw.call([
      ['ContactCard/query', { accountId: account }, 'q'],
      [
        'ContactCard/get',
        { accountId: account, '#ids': { resultOf: 'q', name: 'ContactCard/query', path: '/ids' } },
        'g',
      ],
    ]);
    const cards = r[1][1].list as JsCard[];
    const seen = new Set<string>();
    for (const card of cards) {
      seen.add(card.id);
      const book = Object.keys(card.addressBookIds ?? {})
        .map((k) => byJmap.get(k))
        .find(Boolean);
      if (!book) continue;
      const f = fromCard(card);
      const known = (
        await this.db.query<ContactRow>('SELECT * FROM contacts WHERE jmap_account = $1 AND jmap_id = $2', [
          account,
          card.id,
        ])
      ).rows[0];
      if (!known) {
        await this.db.query(
          'INSERT INTO contacts (id, address_book_id, name, emails, phones, organization, job_title, notes, jmap_account, jmap_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
          [
            randomUUID(),
            book.id,
            f.name,
            JSON.stringify(f.emails),
            JSON.stringify(f.phones),
            f.organization,
            f.jobTitle,
            f.notes,
            account,
            card.id,
          ],
        );
      } else if (
        JSON.stringify([
          known.name,
          known.emails,
          known.phones,
          known.organization,
          known.job_title,
          known.notes,
        ]) !== JSON.stringify([f.name, f.emails, f.phones, f.organization, f.jobTitle, f.notes])
      ) {
        await this.db.query(
          'UPDATE contacts SET name = $2, emails = $3, phones = $4, organization = $5, job_title = $6, notes = $7, updated_at = now() WHERE id = $1',
          [
            known.id,
            f.name,
            JSON.stringify(f.emails),
            JSON.stringify(f.phones),
            f.organization,
            f.jobTitle,
            f.notes,
          ],
        );
      }
    }
    const gone = (
      await this.db.query<{ id: string; jmap_id: string }>(
        "SELECT c.id, c.jmap_id FROM contacts c JOIN address_books b ON b.id = c.address_book_id WHERE c.jmap_account = $1 AND c.jmap_id IS NOT NULL AND b.kind IN ('personal', 'shared')",
        [account],
      )
    ).rows.filter((c) => !seen.has(c.jmap_id));
    for (const c of gone) await this.db.query('DELETE FROM contacts WHERE id = $1', [c.id]);
  }
}
