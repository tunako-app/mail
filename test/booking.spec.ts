import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMail, type TestMail } from './helpers';

let t: TestMail;
let alice: any;
let page: any;

// The windows are every day of the week, all day: whatever the weekday of the test, there are slots.
const WINDOWS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => ({
  day,
  start: '08:00',
  end: '12:00',
}));
const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob']);
  alice = await t.hire('alice', 'Alice Martin');
  await t.hire('bob', 'Bob Durand');
  const r = await t.post('alice', '/api/booking-pages', {
    name: 'Premier rendez-vous',
    slug: 'premier-rdv',
    durationMinutes: 30,
    bufferMinutes: 10,
    windows: WINDOWS,
    minNoticeHours: 1,
    timezone: 'Europe/Paris',
    published: true,
    createCrmContact: true,
  });
  expect(r.status).toBe(201);
  page = r.body;
});
afterAll(() => t.stop());

const pub = (method: string, path: string, body?: unknown) =>
  fetch(`${t.url}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

describe('the host', () => {
  it('has a page with its public URL, and nobody else may touch it', async () => {
    expect(page).toMatchObject({
      slug: 'premier-rdv',
      hostId: 'alice',
      published: true,
      publicUrl: expect.stringContaining('/rdv/premier-rdv'),
      bookingsThisMonth: 0,
    });
    expect((await t.get('alice', '/api/booking-pages')).body).toHaveLength(1);
    expect((await t.get('bob', `/api/booking-pages/${page.id}`)).status).toBe(403);
    expect((await t.patch('bob', `/api/booking-pages/${page.id}`, { name: 'x' })).status).toBe(403);
    expect((await t.post('bob', '/api/booking-pages', { name: 'Autre', slug: 'premier-rdv' })).status).toBe(
      409,
    );
  });

  it('refuses a window that ends before it starts and a duration that is not allowed', async () => {
    expect(
      (
        await t.post('alice', '/api/booking-pages', {
          name: 'x',
          windows: [{ day: 'mon', start: '12:00', end: '09:00' }],
        })
      ).status,
    ).toBe(400);
    expect((await t.post('alice', '/api/booking-pages', { name: 'x', durationMinutes: 20 })).status).toBe(
      400,
    );
  });
});

describe('a client with no account', () => {
  let slots: any[];
  let booked: any;

  it('sees the page and its slots, and no other data of the organization', async () => {
    const p = await pub('GET', '/api/public/booking-pages/premier-rdv');
    expect(p.body).toMatchObject({
      name: 'Premier rendez-vous',
      hostName: 'Alice Martin',
      durationMinutes: 30,
      timezone: 'Europe/Paris',
    });
    expect(Object.keys(p.body)).not.toContain('hostId');
    const r = await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(2)}&to=${day(3)}`);
    expect(r.status).toBe(200);
    slots = r.body;
    // 08:00 to 12:00 Paris, 30 minutes plus a 10 minute buffer: 6 a day.
    expect(slots.length).toBe(12);
    expect(slots[1].start > slots[0].start).toBe(true);
    expect(
      (await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(1)}&to=${day(60)}`)).status,
    ).toBe(400);
    expect((await pub('GET', '/api/public/booking-pages/unknown')).status).toBe(404);
  });

  it('books a slot: an event in the host calendar, a confirmation mail, and the event for the CRM', async () => {
    const r = await pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
      start: slots[0].start,
      name: 'Lucie Fabre',
      email: 'lucie@prospect.example',
      note: 'Je voudrais un devis',
    });
    expect(r.status).toBe(201);
    booked = r.body;
    expect(booked).toMatchObject({
      status: 'booked',
      start: slots[0].start,
      hostName: 'Alice Martin',
      canChange: true,
      token: expect.any(String),
    });
    const ev = (
      await t.get('alice', `/api/events?from=${day(2)}T00:00:00Z&to=${day(4)}T00:00:00Z`)
    ).body.find((e: any) => e.kind === 'booking');
    expect(ev).toMatchObject({ title: 'Premier rendez-vous · Lucie Fabre', start: slots[0].start });
    expect(ev.attendees.map((a: any) => a.email)).toContain('lucie@prospect.example');
    const created = (await t.outbox('app.tunako.mail.booking.created'))[0];
    expect(created.data).toMatchObject({
      bookingPageId: page.id,
      bookingPageName: 'Premier rendez-vous',
      hostId: 'alice',
      guestName: 'Lucie Fabre',
      guestEmail: 'lucie@prospect.example',
      createCrmContact: true,
      timezone: 'Europe/Paris',
    });
    expect(created.subject).toBe(ev.urn);
    const sentFolder = (await t.get('alice', `/api/mailboxes/${alice.id}/folders`)).body.find(
      (f: any) => f.role === 'sent',
    );
    const sent = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?folderId=${sentFolder.id}`)).body
      .items[0];
    expect(sent.subject).toBe('Confirmation : Premier rendez-vous');
    const body = (await t.get('alice', `/api/threads/${sent.id}`)).body.messages[0].bodyHtml;
    expect(body).toContain(`/rdv/b/${booked.token}/cancel`);
    expect(body).toContain(`/rdv/b/${booked.token}/reschedule`);
  });

  it('does not offer the slot again, and the second client to want it gets 409 slot-taken', async () => {
    const left = await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(2)}&to=${day(3)}`);
    expect(left.body.find((s: any) => s.start === slots[0].start)).toBeUndefined();
    expect(left.body).toHaveLength(slots.length - 1);
    const r = await pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
      start: slots[0].start,
      name: 'Autre',
      email: 'autre@x.example',
    });
    expect(r.status).toBe(400); // no longer one the page offers
    // The race itself: one of the two is booked. The loser gets 409 from the unique index when both passed the
    // check, or 400 when the winner had already committed and the slot was no longer offered: which one depends
    // on how the two requests interleave, so the test accepts both and only insists on a single winner.
    const [a, b] = await Promise.all(
      [slots[2], slots[2]].map((s, i) =>
        pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
          start: s.start,
          name: `Course ${i}`,
          email: `c${i}@x.example`,
        }),
      ),
    );
    const [won, lost] = [a.status, b.status].sort();
    expect(won).toBe(201);
    expect([400, 409]).toContain(lost);
  });

  it('stops a bot (hidden field), a bad address, and more than three upcoming bookings by one address', async () => {
    expect(
      (
        await pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
          start: slots[3].start,
          name: 'Bot',
          email: 'bot@x.example',
          website: 'http://spam',
        })
      ).body,
    ).toEqual({});
    expect(
      (await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(2)}&to=${day(3)}`)).body.some(
        (s: any) => s.start === slots[3].start,
      ),
    ).toBe(true);
    expect(
      (
        await pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
          start: slots[3].start,
          name: 'Mal',
          email: 'pas-un-mail',
        })
      ).status,
    ).toBe(400);
    for (const s of [slots[3], slots[4], slots[5]]) {
      const r = await pub('POST', '/api/public/booking-pages/premier-rdv/bookings', {
        start: s.start,
        name: 'Lucie Fabre',
        email: 'lucie@prospect.example',
      });
      if (s === slots[5]) expect(r.status).toBe(409);
      else expect(r.status).toBe(201);
    }
  });

  it('cancels from the link, frees the slot, removes the event, and moves to another slot', async () => {
    const got = await pub('GET', `/api/public/bookings/${booked.token}`);
    expect(got.body).toMatchObject({ status: 'booked', pageName: 'Premier rendez-vous' });
    const free = (await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(2)}&to=${day(3)}`))
      .body;
    const target = free[free.length - 1];
    const moved = await pub('POST', `/api/public/bookings/${booked.token}/reschedule`, {
      start: target.start,
    });
    expect(moved.status).toBe(200);
    expect(moved.body).toMatchObject({ token: booked.token, start: target.start, status: 'moved' });
    const after = (
      await pub('GET', `/api/public/booking-pages/premier-rdv/slots?from=${day(2)}&to=${day(3)}`)
    ).body;
    expect(after.some((s: any) => s.start === slots[0].start)).toBe(true); // the old slot is free
    expect(after.some((s: any) => s.start === target.start)).toBe(false);
    const cancelled = await pub('POST', `/api/public/bookings/${booked.token}/cancel`);
    expect(cancelled.body.status).toBe('cancelled');
    expect(
      (await t.get('alice', `/api/events?from=${day(2)}T00:00:00Z&to=${day(4)}T00:00:00Z`)).body.filter(
        (e: any) => e.title.endsWith('Lucie Fabre'),
      ).length,
    ).toBe(2);
    expect((await t.outbox('app.tunako.mail.event.cancelled')).length).toBe(1);
    expect((await pub('GET', '/api/public/bookings/unknown')).status).toBe(404);
    const list = await t.get('alice', `/api/booking-pages/${page.id}/bookings?status=cancelled`);
    expect(list.body.items).toHaveLength(1);
  });

  it('refuses to cancel inside the delay, and closing the page makes the public URL 404', async () => {
    const soon = await t.post('alice', '/api/booking-pages', {
      name: 'Urgent',
      slug: 'urgent',
      windows: WINDOWS,
      minNoticeHours: 0,
      cancelUntilHours: 24 * 365,
      published: true,
    });
    const s = (await pub('GET', `/api/public/booking-pages/urgent/slots?from=${day(0)}&to=${day(1)}`)).body;
    const b = await pub('POST', '/api/public/booking-pages/urgent/bookings', {
      start: s[0].start,
      name: 'Pressé',
      email: 'presse@x.example',
    });
    expect(b.status).toBe(201);
    expect(b.body.canChange).toBe(false);
    const late = await pub('POST', `/api/public/bookings/${b.body.token}/cancel`);
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('too-late');
    await t.patch('alice', `/api/booking-pages/${soon.body.id}`, { published: false });
    expect((await pub('GET', '/api/public/booking-pages/urgent')).status).toBe(404);
    expect((await pub('GET', `/api/public/bookings/${b.body.token}`)).status).toBe(200); // the links of the mail keep working
  });

  it('deleting a page cancels its future bookings', async () => {
    expect((await t.del('alice', `/api/booking-pages/${page.id}`)).status).toBe(204);
    expect(
      (await t.get('alice', `/api/events?from=${day(2)}T00:00:00Z&to=${day(4)}T00:00:00Z`)).body.filter(
        (e: any) => e.kind === 'booking',
      ),
    ).toHaveLength(0);
  });
});
