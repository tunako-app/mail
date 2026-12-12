import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import { Access } from '../access';
import { InboundConsumers } from '../consumers';
import { Urns } from '../urns';
import { bad, cursorOf, forbidden, isEmail, offsetOf } from '../util';
import { ContactSync } from './contact-sync';

interface BookRow {
  id: string;
  name: string;
  kind: 'personal' | 'shared' | 'directory' | 'crm';
  owner_id: string | null;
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
  source_app: string | null;
  source_urn: string | null;
  photo_url: string | null;
}

type Role = 'owner' | 'editor' | 'reader';

const MATCH = `(s.subject_type = 'user' AND s.subject_id = $1)
  OR (s.subject_type = 'team' AND s.subject_id IN (SELECT team_id FROM team_members WHERE user_id = $1))
  OR s.subject_type = 'organization'`;
const ROLE_SQL = `CASE WHEN b.owner_id = $1 THEN 'owner'
  WHEN EXISTS (SELECT 1 FROM address_book_shares s WHERE s.address_book_id = b.id AND s.role = 'editor' AND (${MATCH})) THEN 'editor'
  WHEN EXISTS (SELECT 1 FROM address_book_shares s WHERE s.address_book_id = b.id AND s.role = 'reader' AND (${MATCH})) THEN 'reader' END`;

/**
 * Address books and contacts (MAIL-040 to 043): the personal one, shared ones, the company directory (read only, the
 * people People announced) and the CRM's (written by the CRM through `POST /api/contacts` with a `source`).
 */
@Injectable()
export class Contacts implements OnModuleInit {
  private readonly log = new Logger('Contacts');

  constructor(
    private readonly db: Db,
    private readonly fga: Fga,
    private readonly access: Access,
    private readonly urns: Urns,
    private readonly consumers: InboundConsumers,
    private readonly cards: ContactSync,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  onModuleInit(): void {
    this.consumers.followers.push({
      userKnown: (userId, name) => this.ensurePersonal(userId, name),
      personChanged: (employeeUrn) => this.mirrorPerson(employeeUrn),
    });
  }

  // ---- books ----

  private tuples(
    b: BookRow,
    shares: Array<{ subject_type: string; subject_id: string; role: string }>,
  ): Tuple[] {
    const object = `addressbook:${b.id}`;
    const out: Tuple[] = b.owner_id ? [{ user: `user:${b.owner_id}`, relation: 'owner', object }] : [];
    for (const s of shares) {
      const user =
        s.subject_type === 'team'
          ? `team:${s.subject_id}#member`
          : s.subject_type === 'organization'
            ? `organization:${this.cfg.org}#member`
            : `user:${s.subject_id}`;
      out.push({ user, relation: s.role, object });
    }
    return out;
  }

  private async sharesOf(id: string) {
    return (
      await this.db.query<{ subject_type: string; subject_id: string; role: string }>(
        'SELECT subject_type, subject_id, role FROM address_book_shares WHERE address_book_id = $1',
        [id],
      )
    ).rows;
  }

  private async sync(b: BookRow, before: Tuple[] = []): Promise<void> {
    const now = this.tuples(b, await this.sharesOf(b.id));
    const key = (t: Tuple) => `${t.user}|${t.relation}|${t.object}`;
    const keep = new Set(now.map(key));
    await this.access.remove(before.filter((t) => !keep.has(key(t))));
    await this.access.write(now);
    // The book in the address book server, made once (with its shares).
    if (!(b as { jmap_id?: string | null }).jmap_id)
      await this.cards
        .ensureBook(b as never)
        .catch((err) => this.log.warn(`book not made in the server: ${(err as Error).message}`));
  }

  /** Before a read: the person's own book exists in the server, and what changed there is taken in. */
  private async fresh(userId: string): Promise<void> {
    const own = (
      await this.db.query<BookRow>(
        "SELECT * FROM address_books WHERE kind = 'personal' AND owner_id = $1 AND jmap_id IS NULL",
        [userId],
      )
    ).rows[0];
    if (own) await this.cards.ensureBook(own as never).catch(() => undefined);
    await this.cards.pullFor([userId]);
  }

  async ensurePersonal(userId: string, name: string): Promise<void> {
    const { rows } = await this.db.query<BookRow>(
      "INSERT INTO address_books (id, name, kind, owner_id) VALUES ($1, $2, 'personal', $3) ON CONFLICT (owner_id) WHERE kind = 'personal' DO NOTHING RETURNING *",
      [randomUUID(), `Contacts de ${name}`, userId],
    );
    if (rows[0]) await this.sync(rows[0]);
  }

  /** The directory and CRM books exist once, readable by the whole organization. */
  private async ensureSystem(kind: 'directory' | 'crm'): Promise<BookRow> {
    await this.db.query(
      'INSERT INTO address_books (id, name, kind) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [randomUUID(), kind === 'directory' ? "Annuaire de l'entreprise" : 'Contacts du CRM', kind],
    );
    const book = (await this.db.query<BookRow>('SELECT * FROM address_books WHERE kind = $1', [kind]))
      .rows[0];
    await this.db.query(
      "INSERT INTO address_book_shares VALUES ($1, 'organization', $2, 'reader') ON CONFLICT DO NOTHING",
      [book.id, this.cfg.org],
    );
    await this.sync(book);
    return book;
  }

  /** What People announced about a person is a contact of the company directory (updated on every change). */
  async mirrorPerson(employeeUrn: string): Promise<void> {
    const p = (
      await this.db.query<{
        name: string;
        email: string | null;
        job_title: string;
        active: boolean;
        user_id: string | null;
      }>(
        'SELECT d.name, coalesce(m.address, d.email) AS email, d.job_title, d.active, d.user_id FROM directory d LEFT JOIN mailboxes m ON m.employee_urn = d.employee_urn WHERE d.employee_urn = $1',
        [employeeUrn],
      )
    ).rows[0];
    if (!p) return;
    const book = await this.ensureSystem('directory');
    if (!p.active) {
      const gone = await this.db.query<{ jmap_account: string | null; jmap_id: string | null }>(
        'DELETE FROM contacts WHERE address_book_id = $1 AND source_urn = $2 RETURNING jmap_account, jmap_id',
        [book.id, employeeUrn],
      );
      for (const g of gone.rows) await this.cards.remove(g);
      return;
    }
    const saved = await this.db.query<{ id: string }>(
      `INSERT INTO contacts (id, address_book_id, name, emails, job_title, source_app, source_urn) VALUES ($1, $2, $3, $4, $5, 'people', $6)
       ON CONFLICT (address_book_id, source_urn) WHERE source_urn IS NOT NULL DO UPDATE SET name = $3, emails = $4, job_title = $5, updated_at = now() RETURNING id`,
      [
        randomUUID(),
        book.id,
        p.name,
        JSON.stringify(p.email ? [{ address: p.email, label: 'travail' }] : []),
        p.job_title,
        employeeUrn,
      ],
    );
    await this.cards.push(saved.rows[0].id);
  }

  private async roleOf(userId: string, bookId: string): Promise<Role | null> {
    const { rows } = await this.db.query<{ role: Role | null }>(
      `SELECT ${ROLE_SQL} AS role FROM address_books b WHERE b.id = $2`,
      [userId, bookId],
    );
    return rows[0]?.role ?? null;
  }

  private async book(id: string): Promise<BookRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<BookRow>('SELECT * FROM address_books WHERE id = $1', [id])).rows[0]
      : undefined;
    return row ?? forbidden();
  }

  /** May this caller write in the book: an editor, but not the directory (People's) and not the CRM's unless it is the CRM. */
  private async mayWrite(userId: string, kind: string, b: BookRow, service: boolean): Promise<boolean> {
    if (b.kind === 'directory') return false;
    if (b.kind === 'crm') return service;
    void kind;
    const role = await this.roleOf(userId, b.id);
    return role === 'owner' || role === 'editor';
  }

  private bookView(b: BookRow, role: Role, count: number) {
    return {
      id: b.id,
      urn: this.urns.addressBook(b.id),
      name: b.name,
      kind: b.kind,
      role: b.kind === 'directory' || b.kind === 'crm' ? 'reader' : role,
      contactCount: count,
    };
  }

  async books(userId: string) {
    await this.ensureSystem('directory');
    const { rows } = await this.db.query<BookRow & { role: Role | null; n: string }>(
      `SELECT b.*, ${ROLE_SQL} AS role, (SELECT count(*) FROM contacts c WHERE c.address_book_id = b.id) AS n FROM address_books b
       ORDER BY CASE b.kind WHEN 'personal' THEN 0 WHEN 'shared' THEN 1 WHEN 'directory' THEN 2 ELSE 3 END, b.name`,
      [userId],
    );
    return rows.filter((r) => r.role).map((r) => this.bookView(r, r.role as Role, Number(r.n)));
  }

  async createBook(userId: string, b: Record<string, any>) {
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 120)
      bad('name is required (120 characters at most)');
    if (!(await this.access.isAdmin(userId)))
      return forbidden('only an admin or a team lead makes a shared address book');
    const { rows } = await this.db.query<BookRow>(
      "INSERT INTO address_books (id, name, kind, owner_id) VALUES ($1, $2, 'shared', $3) RETURNING *",
      [randomUUID(), b.name.trim(), userId],
    );
    await this.sync(rows[0]);
    return this.bookView(rows[0], 'owner', 0);
  }

  async renameBook(userId: string, id: string, b: Record<string, any>) {
    const book = await this.book(id);
    if ((await this.roleOf(userId, id)) !== 'owner' || book.kind !== 'shared') return forbidden();
    if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 120)
      bad('name must be 1 to 120 characters');
    const { rows } = await this.db.query<BookRow>(
      'UPDATE address_books SET name = $2 WHERE id = $1 RETURNING *',
      [id, b.name.trim()],
    );
    await this.cards.renameBook(rows[0] as never).catch(() => undefined);
    return this.bookView(rows[0], 'owner', 0);
  }

  async deleteBook(userId: string, id: string): Promise<void> {
    const book = await this.book(id);
    const role = await this.roleOf(userId, id);
    if (!role) return forbidden();
    if (book.kind !== 'shared') bad('the personal book, the directory and the CRM book cannot be deleted');
    if (role !== 'owner') return forbidden();
    const before = this.tuples(book, await this.sharesOf(id));
    await this.db.query('DELETE FROM address_books WHERE id = $1', [id]);
    await this.access.remove(before);
    await this.cards.dropBook(book as never);
  }

  async setShares(userId: string, id: string, list: unknown) {
    const book = await this.book(id);
    if ((await this.roleOf(userId, id)) !== 'owner') return forbidden();
    if (book.kind !== 'shared' && book.kind !== 'personal') bad('this book cannot be shared');
    if (!Array.isArray(list)) bad('a list of shares is expected');
    for (const s of list as Array<Record<string, string>>)
      if (
        !['user', 'team', 'organization'].includes(s?.subjectType) ||
        !s.subjectId ||
        !['reader', 'editor'].includes(s.role)
      )
        bad('a share is not valid');
    const before = this.tuples(book, await this.sharesOf(id));
    await this.db.tx(async (tx) => {
      await tx.query('DELETE FROM address_book_shares WHERE address_book_id = $1', [id]);
      for (const s of list as Array<Record<string, string>>)
        await tx.query('INSERT INTO address_book_shares VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [
          id,
          s.subjectType,
          s.subjectId,
          s.role,
        ]);
    });
    await this.sync(book, before);
    await this.cards
      .syncShares(id)
      .catch((err) => this.log.warn(`shares not written to the server: ${(err as Error).message}`));
    return (await this.sharesOf(id)).map((s) => ({
      subjectType: s.subject_type,
      subjectId: s.subject_id,
      role: s.role,
    }));
  }

  // ---- groups ----

  private groupView(g: { id: string; address_book_id: string; name: string }, ids: string[]) {
    return { id: g.id, addressBookId: g.address_book_id, name: g.name, contactIds: ids };
  }

  private async groupMembers(id: string): Promise<string[]> {
    return (
      await this.db.query<{ contact_id: string }>(
        'SELECT contact_id FROM contact_group_members WHERE group_id = $1 ORDER BY contact_id',
        [id],
      )
    ).rows.map((r) => r.contact_id);
  }

  async groups(userId: string, bookId: string) {
    await this.book(bookId);
    if (!(await this.roleOf(userId, bookId))) return forbidden();
    const { rows } = await this.db.query<{ id: string; address_book_id: string; name: string }>(
      'SELECT * FROM contact_groups WHERE address_book_id = $1 ORDER BY name',
      [bookId],
    );
    return Promise.all(rows.map(async (g) => this.groupView(g, await this.groupMembers(g.id))));
  }

  private async setMembers(groupId: string, bookId: string, ids: unknown) {
    if (ids === undefined) return;
    if (!Array.isArray(ids) || ids.some((i) => typeof i !== 'string'))
      bad('contactIds must be a list of ids');
    const ok = (
      await this.db.query<{ id: string }>(
        'SELECT id FROM contacts WHERE address_book_id = $1 AND id = ANY($2::uuid[])',
        [bookId, (ids as string[]).filter((i) => /^[0-9a-f-]{36}$/.test(i))],
      )
    ).rows.map((r) => r.id);
    if (ok.length !== new Set(ids as string[]).size) bad('a contact is not in this address book');
    await this.db.query('DELETE FROM contact_group_members WHERE group_id = $1', [groupId]);
    for (const c of ok)
      await this.db.query('INSERT INTO contact_group_members VALUES ($1, $2)', [groupId, c]);
  }

  async createGroup(userId: string, bookId: string, b: Record<string, any>) {
    const book = await this.book(bookId);
    if (!(await this.mayWrite(userId, 'group', book, false))) return forbidden();
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    const id = randomUUID();
    await this.db.query('INSERT INTO contact_groups (id, address_book_id, name) VALUES ($1, $2, $3)', [
      id,
      bookId,
      b.name.trim(),
    ]);
    await this.setMembers(id, bookId, b.contactIds);
    return this.groupView({ id, address_book_id: bookId, name: b.name.trim() }, await this.groupMembers(id));
  }

  private async group(id: string) {
    const g = /^[0-9a-f-]{36}$/.test(id)
      ? (
          await this.db.query<{ id: string; address_book_id: string; name: string }>(
            'SELECT * FROM contact_groups WHERE id = $1',
            [id],
          )
        ).rows[0]
      : undefined;
    return g ?? forbidden();
  }

  async updateGroup(userId: string, id: string, b: Record<string, any>) {
    const g = await this.group(id);
    if (!(await this.mayWrite(userId, 'group', await this.book(g.address_book_id), false)))
      return forbidden();
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    await this.db.query('UPDATE contact_groups SET name = $2 WHERE id = $1', [id, b.name.trim()]);
    await this.setMembers(id, g.address_book_id, b.contactIds);
    return this.groupView({ ...g, name: b.name.trim() }, await this.groupMembers(id));
  }

  async deleteGroup(userId: string, id: string): Promise<void> {
    const g = await this.group(id);
    if (!(await this.mayWrite(userId, 'group', await this.book(g.address_book_id), false)))
      return forbidden();
    await this.db.query('DELETE FROM contact_groups WHERE id = $1', [id]);
  }

  // ---- contacts ----

  private view(c: ContactRow) {
    return {
      id: c.id,
      addressBookId: c.address_book_id,
      name: c.name,
      emails: c.emails,
      phones: c.phones,
      ...(c.organization ? { organization: c.organization } : {}),
      ...(c.job_title ? { jobTitle: c.job_title } : {}),
      ...(c.notes ? { notes: c.notes } : {}),
      ...(c.source_app && c.source_urn ? { source: { app: c.source_app, urn: c.source_urn } } : {}),
      photoUrl: c.photo_url,
    };
  }

  private clean(b: Record<string, any>, creating: boolean) {
    if (creating && (typeof b.name !== 'string' || !b.name.trim())) bad('name is required');
    if (b.name !== undefined && (typeof b.name !== 'string' || !b.name.trim())) bad('name must not be empty');
    const emails = b.emails ?? undefined;
    if (
      emails !== undefined &&
      (!Array.isArray(emails) || emails.some((e: { address: string }) => !isEmail(e?.address)))
    )
      bad('an email address is not valid');
    const phones = b.phones ?? undefined;
    if (
      phones !== undefined &&
      (!Array.isArray(phones) ||
        phones.some((p: { number: string }) => typeof p?.number !== 'string' || !p.number))
    )
      bad('a phone number is not valid');
    if (b.source !== undefined && (typeof b.source?.app !== 'string' || typeof b.source?.urn !== 'string'))
      bad('source needs app and urn');
    return { name: b.name?.trim(), emails, phones };
  }

  async create(
    userId: string,
    service: boolean,
    b: Record<string, any>,
  ): Promise<{ contact: ReturnType<Contacts['view']>; created: boolean }> {
    const c = this.clean(b, true);
    const book =
      b.source?.app === 'crm'
        ? await this.ensureSystem('crm')
        : b.addressBookId
          ? await this.book(b.addressBookId)
          : await this.personalBook(userId);
    if (!(await this.mayWrite(userId, 'contact', book, service)))
      return forbidden('you cannot write in this address book');
    const id = randomUUID();
    const { rows } = await this.db.query<ContactRow & { inserted: boolean }>(
      `INSERT INTO contacts (id, address_book_id, name, emails, phones, organization, job_title, notes, source_app, source_urn)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (address_book_id, source_urn) WHERE source_urn IS NOT NULL
         DO UPDATE SET name = $3, emails = $4, phones = $5, organization = $6, job_title = $7, notes = $8, updated_at = now()
       RETURNING *, (xmax = 0) AS inserted`,
      [
        id,
        book.id,
        c.name,
        JSON.stringify(c.emails ?? []),
        JSON.stringify(c.phones ?? []),
        b.organization ?? null,
        b.jobTitle ?? null,
        b.notes ?? null,
        b.source?.app ?? null,
        b.source?.urn ?? null,
      ],
    );
    await this.cards.push(rows[0].id);
    return { contact: this.view(rows[0]), created: rows[0].inserted };
  }

  private async personalBook(userId: string): Promise<BookRow> {
    const row = (
      await this.db.query<BookRow>("SELECT * FROM address_books WHERE kind = 'personal' AND owner_id = $1", [
        userId,
      ])
    ).rows[0];
    return row ?? forbidden('you have no address book yet');
  }

  private async contactRow(id: string): Promise<ContactRow> {
    const row = /^[0-9a-f-]{36}$/.test(id)
      ? (await this.db.query<ContactRow>('SELECT * FROM contacts WHERE id = $1', [id])).rows[0]
      : undefined;
    return row ?? forbidden();
  }

  async get(userId: string, id: string) {
    const c = await this.contactRow(id);
    if (!(await this.roleOf(userId, c.address_book_id))) return forbidden();
    return this.view(c);
  }

  async patch(userId: string, service: boolean, id: string, b: Record<string, any>) {
    const c = await this.contactRow(id);
    const book = await this.book(c.address_book_id);
    if (!(await this.mayWrite(userId, 'contact', book, service))) return forbidden();
    const x = this.clean(b, false);
    const { rows } = await this.db.query<ContactRow>(
      `UPDATE contacts SET name = coalesce($2, name), emails = coalesce($3, emails), phones = coalesce($4, phones),
         organization = CASE WHEN $5 THEN $6 ELSE organization END, job_title = CASE WHEN $7 THEN $8 ELSE job_title END,
         notes = CASE WHEN $9 THEN $10 ELSE notes END, updated_at = now() WHERE id = $1 RETURNING *`,
      [
        id,
        x.name ?? null,
        x.emails ? JSON.stringify(x.emails) : null,
        x.phones ? JSON.stringify(x.phones) : null,
        'organization' in b,
        b.organization ?? null,
        'jobTitle' in b,
        b.jobTitle ?? null,
        'notes' in b,
        b.notes ?? null,
      ],
    );
    await this.cards.push(id);
    return this.view(rows[0]);
  }

  async remove(userId: string, service: boolean, id: string): Promise<void> {
    const c = await this.contactRow(id);
    if (!(await this.mayWrite(userId, 'contact', await this.book(c.address_book_id), service)))
      return forbidden();
    await this.cards.remove(c as never);
    await this.db.query('DELETE FROM contacts WHERE id = $1', [id]);
  }

  async list(
    userId: string,
    q: { addressBookId?: string; groupId?: string; q?: string; limit?: string; cursor?: string },
  ) {
    await this.ensureSystem('directory');
    await this.fresh(userId);
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));
    const offset = offsetOf(q.cursor);
    const like = q.q ? `%${q.q.replace(/[%_]/g, '\\$&')}%` : null;
    const { rows } = await this.db.query<ContactRow>(
      `SELECT c.* FROM contacts c JOIN address_books b ON b.id = c.address_book_id
       WHERE ${ROLE_SQL} IS NOT NULL AND ($2::uuid IS NULL OR c.address_book_id = $2)
         AND ($3::uuid IS NULL OR c.id IN (SELECT contact_id FROM contact_group_members WHERE group_id = $3))
         AND ($4::text IS NULL OR c.name ILIKE $4 OR c.emails::text ILIKE $4 OR c.organization ILIKE $4)
       ORDER BY lower(c.name), c.id LIMIT $5 OFFSET $6`,
      [
        userId,
        /^[0-9a-f-]{36}$/.test(q.addressBookId ?? '') ? q.addressBookId : null,
        /^[0-9a-f-]{36}$/.test(q.groupId ?? '') ? q.groupId : null,
        like,
        limit + 1,
        offset,
      ],
    );
    return {
      items: rows.slice(0, limit).map((r) => this.view(r)),
      nextCursor: rows.length > limit ? cursorOf(offset + limit) : null,
    };
  }

  /** Recipients as the person types: contacts, the directory, then groups (a group name expands to its members). */
  async suggest(userId: string, q: string, limit: number) {
    await this.fresh(userId);
    const like = `%${q.replace(/[%_]/g, '\\$&')}%`;
    const { rows } = await this.db.query<ContactRow & { kind: string }>(
      `SELECT c.*, b.kind FROM contacts c JOIN address_books b ON b.id = c.address_book_id
       WHERE ${ROLE_SQL} IS NOT NULL AND (c.name ILIKE $2 OR c.emails::text ILIKE $2) ORDER BY (b.kind = 'directory'), lower(c.name) LIMIT 100`,
      [userId, like],
    );
    const people = new Map<string, string>();
    const emails = rows.flatMap((c) => c.emails.map((e) => e.address.toLowerCase()));
    if (emails.length)
      for (const r of (
        await this.db.query<{ address: string; user_id: string }>(
          'SELECT lower(address) AS address, user_id FROM mailboxes WHERE user_id IS NOT NULL AND lower(address) = ANY($1)',
          [emails],
        )
      ).rows)
        people.set(r.address, r.user_id);
    const out: Array<{
      name: string;
      address: string;
      userId: string | null;
      origin: 'contact' | 'directory' | 'drive-share' | 'group';
    }> = [];
    const seen = new Set<string>();
    for (const c of rows)
      for (const e of c.emails) {
        const key = e.address.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          name: c.name,
          address: e.address,
          userId: people.get(key) ?? null,
          origin: c.kind === 'directory' ? 'directory' : 'contact',
        });
      }
    const groups = await this.db.query<{ id: string; name: string }>(
      `SELECT g.id, g.name FROM contact_groups g JOIN address_books b ON b.id = g.address_book_id WHERE ${ROLE_SQL} IS NOT NULL AND g.name ILIKE $2 LIMIT 5`,
      [userId, like],
    );
    for (const g of groups.rows) {
      const members = (
        await this.db.query<{ emails: Array<{ address: string }> }>(
          'SELECT c.emails FROM contact_group_members m JOIN contacts c ON c.id = m.contact_id WHERE m.group_id = $1',
          [g.id],
        )
      ).rows;
      const address = members.flatMap((m) => m.emails.slice(0, 1).map((e) => e.address)).join(', ');
      if (address) out.push({ name: g.name, address, userId: null, origin: 'group' });
    }
    return out.slice(0, limit);
  }

  async search(userId: string, q: string, limit: number) {
    const found = await this.list(userId, { q, limit: String(limit) });
    return found.items.map((c) => ({
      id: c.id,
      urn: null,
      type: 'contact' as const,
      title: c.name,
      excerpt: c.emails
        .map((e) => e.address)
        .join(', ')
        .slice(0, 280),
      date: null,
    }));
  }

  fgaCheck = (userId: string, id: string) => this.fga.check(`user:${userId}`, 'viewer', `addressbook:${id}`);
}
