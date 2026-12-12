import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMail, type TestMail, waitFor } from './helpers';

let t: TestMail;
let alice: any;
let _bob: any;

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob', 'carol']);
  alice = await t.hire('alice', 'Alice Martin', { jobTitle: 'Conseillère' });
  _bob = await t.hire('bob', 'Bob Durand');
});
afterAll(() => t.stop());

const books = async (u: string) => (await t.get(u, '/api/addressbooks')).body as any[];

describe('address books', () => {
  it('gives each person a personal book and everybody the company directory, mirrored from People', async () => {
    const list = await books('alice');
    expect(list.map((b) => b.kind)).toEqual(['personal', 'directory']);
    expect(list[1]).toMatchObject({ role: 'reader', name: "Annuaire de l'entreprise" });
    const dir = await t.get('carol', `/api/contacts?addressBookId=${list[1].id}`);
    expect(dir.body.items.map((c: any) => c.name)).toEqual(['Alice Martin', 'Bob Durand']);
    expect(dir.body.items[0]).toMatchObject({
      jobTitle: 'Conseillère',
      emails: [{ address: alice.address }],
    });
    // read only
    expect(
      (await t.post('alice', '/api/contacts', { addressBookId: list[1].id, name: 'Intrus' })).status,
    ).toBe(403);
    expect((await t.del('alice', `/api/addressbooks/${list[1].id}`)).status).toBe(400);
  });

  it('follows People: a person who leaves is out of the directory', async () => {
    await t.publish('app.tunako.people.employee.left', 'urn:tunako:acme:people:employee:e-bob', {
      employeeUrn: 'urn:tunako:acme:people:employee:e-bob',
      userId: 'bob',
      endDate: '2026-12-31',
      refs: [],
    });
    await t.drained();
    const dir = (await books('alice'))[1];
    expect(
      (await t.get('alice', `/api/contacts?addressBookId=${dir.id}`)).body.items.map((c: any) => c.name),
    ).toEqual(['Alice Martin']);
  });

  it('keeps external contacts in the personal book, with search and paging', async () => {
    const personal = (await books('alice'))[0];
    for (const [name, email] of [
      ['Camille Roux', 'camille@client.example'],
      ['Antoine Bel', 'antoine@client.example'],
      ['Zoé Leroy', 'zoe@autre.example'],
    ])
      expect(
        (
          await t.post('alice', '/api/contacts', {
            addressBookId: personal.id,
            name,
            emails: [{ address: email }],
            organization: 'Client SA',
          })
        ).status,
      ).toBe(201);
    expect(
      (
        await t.post('alice', '/api/contacts', {
          addressBookId: personal.id,
          name: 'X',
          emails: [{ address: 'pas-un-mail' }],
        })
      ).status,
    ).toBe(400);
    const page = await t.get('alice', `/api/contacts?addressBookId=${personal.id}&limit=2`);
    expect(page.body.items.map((c: any) => c.name)).toEqual(['Antoine Bel', 'Camille Roux']);
    expect(page.body.nextCursor).toBeTruthy();
    expect(
      (
        await t.get(
          'alice',
          `/api/contacts?addressBookId=${personal.id}&limit=2&cursor=${page.body.nextCursor}`,
        )
      ).body.items.map((c: any) => c.name),
    ).toEqual(['Zoé Leroy']);
    expect(
      (await t.get('alice', '/api/contacts?q=autre.example')).body.items.map((c: any) => c.name),
    ).toEqual(['Zoé Leroy']);
    // Another person sees none of it.
    expect((await t.get('carol', '/api/contacts?q=Camille')).body.items).toHaveLength(0);
    const c = page.body.items[1];
    expect((await t.get('carol', `/api/contacts/${c.id}`)).status).toBe(403);
    expect((await t.patch('alice', `/api/contacts/${c.id}`, { jobTitle: 'Directrice' })).body.jobTitle).toBe(
      'Directrice',
    );
    expect((await t.del('alice', `/api/contacts/${c.id}`)).status).toBe(204);
  });

  it('shares a book with a team or a user: reader reads, editor writes', async () => {
    const shared = await t.post('root', '/api/addressbooks', { name: 'Clients du support' });
    expect(shared.status).toBe(201);
    expect((await t.post('alice', '/api/addressbooks', { name: 'x' })).status).toBe(403);
    await t.post('root', '/api/contacts', {
      addressBookId: shared.body.id,
      name: 'Client Commun',
      emails: [{ address: 'commun@client.example' }],
    });
    expect(
      (
        await t.put('root', `/api/addressbooks/${shared.body.id}/shares`, [
          { subjectType: 'user', subjectId: 'alice', role: 'reader' },
          { subjectType: 'user', subjectId: 'carol', role: 'editor' },
        ])
      ).status,
    ).toBe(200);
    await waitFor(async () => (await books('alice')).some((b) => b.id === shared.body.id));
    expect((await t.get('alice', `/api/contacts?addressBookId=${shared.body.id}`)).body.items).toHaveLength(
      1,
    );
    expect(
      (await t.post('alice', '/api/contacts', { addressBookId: shared.body.id, name: 'Non' })).status,
    ).toBe(403);
    expect(
      (
        await t.post('carol', '/api/contacts', {
          addressBookId: shared.body.id,
          name: 'Oui',
          emails: [{ address: 'oui@client.example' }],
        })
      ).status,
    ).toBe(201);
    expect((await t.put('alice', `/api/addressbooks/${shared.body.id}/shares`, [])).status).toBe(403);
  });

  it('makes groups that expand in the recipient field', async () => {
    const personal = (await books('alice'))[0];
    const contacts = (await t.get('alice', `/api/contacts?addressBookId=${personal.id}`)).body.items;
    const g = await t.post('alice', `/api/addressbooks/${personal.id}/groups`, {
      name: 'Équipe client',
      contactIds: contacts.map((c: any) => c.id),
    });
    expect(g.status).toBe(201);
    expect(g.body.contactIds).toHaveLength(contacts.length);
    expect((await t.get('alice', `/api/contacts?groupId=${g.body.id}`)).body.items).toHaveLength(
      contacts.length,
    );
    const s = await t.get('alice', '/api/contact-suggestions?q=client');
    expect(s.body.find((x: any) => x.origin === 'group')).toMatchObject({ name: 'Équipe client' });
    expect(
      (await t.put('alice', `/api/contact-groups/${g.body.id}`, { name: 'Équipe', contactIds: [] })).body,
    ).toMatchObject({ name: 'Équipe', contactIds: [] });
    expect((await t.post('carol', `/api/addressbooks/${personal.id}/groups`, { name: 'x' })).status).toBe(
      403,
    );
    expect((await t.del('alice', `/api/contact-groups/${g.body.id}`)).status).toBe(204);
  });
});

describe('recipient autocomplete', () => {
  it('finds contacts and colleagues by name or address, with the user id of a colleague', async () => {
    const s = await t.get('carol', '/api/contact-suggestions?q=ali');
    expect(s.body).toEqual([
      { name: 'Alice Martin', address: alice.address, userId: 'alice', origin: 'directory' },
    ]);
    const mine = await t.get('alice', '/api/contact-suggestions?q=antoine');
    expect(mine.body).toEqual([
      { name: 'Antoine Bel', address: 'antoine@client.example', userId: null, origin: 'contact' },
    ]);
    expect((await t.get('alice', '/api/contact-suggestions')).status).toBe(400);
  });
});

describe('the CRM mirror', () => {
  it('is written by a service account with a source, idempotent per source, read only for people', async () => {
    const svc = await t.token('crm', { kind: 'service' });
    const post = (body: unknown) =>
      fetch(`${t.url}/api/contacts`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${svc}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const body = {
      name: 'Lucie Fabre',
      emails: [{ address: 'lucie@prospect.example' }],
      source: { app: 'crm', urn: 'urn:tunako:acme:crm:contact:c1' },
    };
    const first = await post(body);
    expect(first.status).toBe(201);
    const again = await post({ ...body, emails: [{ address: 'lucie@nouveau.example' }] });
    expect(again.status).toBe(200);
    const crm = (await books('alice')).find((b) => b.kind === 'crm');
    expect(crm).toMatchObject({ role: 'reader' });
    const list = (await t.get('alice', `/api/contacts?addressBookId=${crm.id}`)).body.items;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      emails: [{ address: 'lucie@nouveau.example' }],
      source: { app: 'crm', urn: 'urn:tunako:acme:crm:contact:c1' },
    });
    expect((await t.post('alice', '/api/contacts', body)).status).toBe(403);
    expect((await t.patch('alice', `/api/contacts/${list[0].id}`, { name: 'x' })).status).toBe(403);
  });
});
