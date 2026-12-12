import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMail, type TestMail } from './helpers';

// What a phone or Thunderbird sees: Stalwart's own CalDAV and CardDAV, signed in with an app password made by Mail.
let t: TestMail;
let alice: any;
let password: string;

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob']);
  const teamUrn = 'urn:tunako:acme:people:team:dav';
  await t.publish('app.tunako.people.team.created', teamUrn, {
    teamUrn,
    name: 'Équipe DAV',
    parentUrn: null,
    leadId: null,
    refs: [],
  });
  alice = await t.hire('alice', 'Alice Martin', { teamUrn, teamUrns: [teamUrn] });
  await t.hire('bob', 'Bob Durand', { teamUrn, teamUrns: [teamUrn] });
  password = (await t.post('alice', '/api/me/app-passwords', { name: 'Thunderbird' })).body.value;
});
afterAll(() => t.stop());

const dav = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) => {
  const res = await fetch(`${t.sw.url}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${alice.address}:${password}`).toString('base64')}`,
      ...headers,
    },
    body,
  });
  return { status: res.status, text: await res.text() };
};
const calendarQuery =
  '<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"/></c:filter></c:calendar-query>';
const cardQuery =
  '<c:addressbook-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:prop><c:address-data/></d:prop></c:addressbook-query>';
const ics = (path: string) =>
  dav('REPORT', path, calendarQuery, { Depth: '1', 'Content-Type': 'application/xml' });
const unfold = (s: string) => s.replace(/\r?\n[ \t]/g, '');
const home = () => `/dav/cal/${encodeURIComponent(alice.address)}`;
const book = () => `/dav/card/${encodeURIComponent(alice.address)}/default/`;

describe('CalDAV', () => {
  let event: any;

  it('shows an event made through Mail, with its recurrence, place and invitees', async () => {
    const cal = (await t.get('alice', '/api/calendars')).body.find((c: any) => c.kind === 'personal');
    event = (
      await t.post('alice', '/api/events', {
        calendarId: cal.id,
        title: 'Point hebdo',
        location: 'Salle 3',
        description: 'Ordre du jour',
        start: '2026-12-14T09:00:00Z',
        end: '2026-12-14T10:00:00Z',
        timezone: 'Europe/Paris',
        recurrence: { freq: 'weekly', count: 4 },
        attendees: [{ userId: 'bob' }],
        sendInvites: false,
      })
    ).body;
    const r = await ics(`${home()}/default/`);
    expect(r.status).toBe(207);
    const text = unfold(r.text);
    expect(text).toContain('SUMMARY:Point hebdo');
    expect(text).toContain('RRULE:FREQ=WEEKLY;COUNT=4');
    expect(text).toMatch(/LOCATION[^:]*:Salle 3/);
    expect(text).toContain('DTSTART;TZID=Europe/Paris:20261214T100000'); // 09:00 UTC is 10:00 in Paris
    expect(text).toMatch(/bob\.durand@/);
  });

  it('follows a change and a deletion made through Mail', async () => {
    await t.patch('alice', `/api/events/${event.id}`, {
      title: 'Point hebdo (déplacé)',
      start: '2026-12-15T09:00:00Z',
      end: '2026-12-15T10:00:00Z',
    });
    expect(unfold((await ics(`${home()}/default/`)).text)).toContain('SUMMARY:Point hebdo (déplacé)');
    expect((await t.del('alice', `/api/events/${event.id}`)).status).toBe(204);
    expect(unfold((await ics(`${home()}/default/`)).text)).not.toContain('Point hebdo');
  });

  it('takes in an event made on the phone: Mail lists it, changes it follow, deletion too', async () => {
    const vevent = (title: string) =>
      `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Phone//EN\r\nBEGIN:VEVENT\r\nUID:phone-1@phone.example\r\nDTSTAMP:20261201T000000Z\r\nDTSTART:20261216T140000Z\r\nDTEND:20261216T153000Z\r\nSUMMARY:${title}\r\nLOCATION:Café\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
    expect(
      (
        await dav('PUT', `${home()}/default/phone-1.ics`, vevent('Déjeuner client'), {
          'Content-Type': 'text/calendar',
        })
      ).status,
    ).toBeLessThan(300);
    const range = '/api/events?from=2026-12-16T00:00:00Z&to=2026-12-17T00:00:00Z';
    const seen = (await t.get('alice', range)).body.find((e: any) => e.title === 'Déjeuner client');
    expect(seen).toMatchObject({
      kind: 'event',
      start: '2026-12-16T14:00:00.000Z',
      end: '2026-12-16T15:30:00.000Z',
      location: 'Café',
      organizerId: 'alice',
    });
    expect((await t.outbox('app.tunako.mail.event.created')).map((e) => e.data.title)).toContain(
      'Déjeuner client',
    );
    await new Promise((r) => setTimeout(r, 2200)); // the read of Stalwart is not repeated within two seconds
    await dav(
      'PUT',
      `${home()}/default/phone-1.ics`,
      vevent('Déjeuner annulé puis refait').replace('DTSTAMP:20261201T000000Z', 'DTSTAMP:20261202T000000Z'),
      { 'Content-Type': 'text/calendar' },
    );
    expect(
      (await t.get('alice', range)).body.some((e: any) => e.title === 'Déjeuner annulé puis refait'),
    ).toBe(true);
    await new Promise((r) => setTimeout(r, 2200));
    await dav('DELETE', `${home()}/default/phone-1.ics`);
    expect((await t.get('alice', range)).body.filter((e: any) => e.kind === 'event')).toHaveLength(0);
  });

  it('shows the due date of a task ("Mes tâches") and the absences of the team', async () => {
    const taskUrn = 'urn:tunako:acme:tasks:task:t7';
    await t.publish('app.tunako.tasks.task.created', taskUrn, {
      taskUrn,
      title: 'Envoyer le devis',
      createdBy: 'alice',
      assigneeId: 'alice',
      dueOn: '2026-12-18',
      refs: [],
    });
    const leaveUrn = 'urn:tunako:acme:people:leave:l7';
    await t.publish('app.tunako.people.leave.approved', leaveUrn, {
      leaveUrn,
      employeeUrn: 'urn:tunako:acme:people:employee:e-bob',
      userId: 'bob',
      startDate: '2026-12-21',
      endDate: '2026-12-23',
      days: 3,
      refs: [],
    });
    await t.drained();
    const collections = unfold((await dav('PROPFIND', `${home()}/`, undefined, { Depth: '1' })).text);
    const names = [...collections.matchAll(/<D:displayname>([^<]*)<\/D:displayname>/g)].map((m) => m[1]);
    expect(names).toContain('Mes tâches');
    const tasks = (await dav('REPORT', `${home()}/`, undefined)).status; // not a calendar: only checks the server answers
    expect(tasks).toBeLessThan(500);
    const hrefs = [...collections.matchAll(/<D:href>([^<]*)<\/D:href>/g)]
      .map((m) => m[1])
      .filter((h) => h !== `${home()}/` && h.endsWith('/'));
    const all = (await Promise.all(hrefs.map((h) => ics(h)))).map((r) => unfold(r.text)).join('\n');
    expect(all).toContain('SUMMARY:Envoyer le devis');
    expect(all).toContain('SUMMARY:Bob Durand · absent(e)');
    expect(names.some((n) => n.startsWith('Absences'))).toBe(true);
  });
});

describe('CardDAV', () => {
  it('shows a contact made through Mail, and follows a change and a deletion', async () => {
    const personal = (await t.get('alice', '/api/addressbooks')).body.find((b: any) => b.kind === 'personal');
    const c = (
      await t.post('alice', '/api/contacts', {
        addressBookId: personal.id,
        name: 'Camille Roux',
        emails: [{ address: 'camille@client.example' }],
        phones: [{ number: '+33 4 72 00 00 00' }],
        organization: 'Client SA',
        jobTitle: 'Directrice',
      })
    ).body;
    const r = await dav('REPORT', book(), cardQuery, { Depth: '1', 'Content-Type': 'application/xml' });
    expect(r.status).toBe(207);
    const text = unfold(r.text);
    expect(text).toContain('FN:Camille Roux');
    expect(text).toContain('camille@client.example');
    expect(text).toContain('Client SA');
    await t.patch('alice', `/api/contacts/${c.id}`, { name: 'Camille Roux-Martin' });
    expect(
      unfold(
        (await dav('REPORT', book(), cardQuery, { Depth: '1', 'Content-Type': 'application/xml' })).text,
      ),
    ).toContain('FN:Camille Roux-Martin');
    await t.del('alice', `/api/contacts/${c.id}`);
    expect(
      unfold(
        (await dav('REPORT', book(), cardQuery, { Depth: '1', 'Content-Type': 'application/xml' })).text,
      ),
    ).not.toContain('Camille Roux');
  });

  it('takes in a contact made on the phone, and its deletion', async () => {
    const vcard =
      'BEGIN:VCARD\r\nVERSION:3.0\r\nUID:phone-card-1\r\nFN:Léa Fontaine\r\nN:Fontaine;Léa;;;\r\nEMAIL;TYPE=WORK:lea@client.example\r\nTEL;TYPE=CELL:+33 6 00 00 00 00\r\nORG:Showroom\r\nEND:VCARD\r\n';
    expect(
      (await dav('PUT', `${book()}phone-card-1.vcf`, vcard, { 'Content-Type': 'text/vcard' })).status,
    ).toBeLessThan(300);
    const personal = (await t.get('alice', '/api/addressbooks')).body.find((b: any) => b.kind === 'personal');
    const list = (await t.get('alice', `/api/contacts?addressBookId=${personal.id}`)).body.items;
    expect(list.find((x: any) => x.name === 'Léa Fontaine')).toMatchObject({
      emails: [{ address: 'lea@client.example' }],
      phones: [{ number: '+33 6 00 00 00 00' }],
      organization: 'Showroom',
    });
    await new Promise((r) => setTimeout(r, 2200));
    await dav('DELETE', `${book()}phone-card-1.vcf`);
    expect(
      (await t.get('alice', `/api/contacts?addressBookId=${personal.id}`)).body.items.some(
        (x: any) => x.name === 'Léa Fontaine',
      ),
    ).toBe(false);
  });
});
