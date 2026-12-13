import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMail, type TestMail, waitFor } from './helpers';

let t: TestMail;
let alice: any;
let bob: any;
const team = 'team-support';

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob', 'carol']);
  const teamUrn = `urn:tunako:acme:people:team:${team}`;
  await t.publish('app.tunako.people.team.created', teamUrn, {
    teamUrn,
    name: 'Support',
    parentUrn: null,
    leadId: null,
    refs: [],
  });
  alice = await t.hire('alice', 'Alice Martin', { teamUrn, teamUrns: [teamUrn] });
  bob = await t.hire('bob', 'Bob Durand', { teamUrn, teamUrns: [teamUrn] });
  await t.hire('carol', 'Carol Petit');
});
afterAll(() => t.stop());

const cals = async (u: string) => (await t.get(u, '/api/calendars')).body as any[];

describe('calendars', () => {
  it('gives a person their calendar, "Mes tâches" and the absences of their team', async () => {
    const list = await cals('alice');
    expect(list.map((c) => c.kind)).toEqual(['personal', 'tasks', 'absences']);
    expect(list[0]).toMatchObject({ role: 'owner', readOnly: false });
    expect(list[1]).toMatchObject({ name: 'Mes tâches', readOnly: true });
    expect(list[2]).toMatchObject({ role: 'reader', name: 'Absences · Support' });
    expect((await cals('carol')).map((c) => c.kind)).toEqual(['personal', 'tasks']);
  });

  it('shares a team calendar: editor for the group, nothing for others; system calendars stay', async () => {
    const made = await t.post('root', '/api/calendars', {
      name: 'Réunions équipe',
      kind: 'team',
      teamId: team,
    });
    expect(made.status).toBe(201);
    expect((await t.post('alice', '/api/calendars', { name: 'x', kind: 'company' })).status).toBe(403);
    await waitFor(async () => (await cals('bob')).some((c) => c.id === made.body.id));
    expect((await cals('bob')).find((c) => c.id === made.body.id)?.role).toBe('editor');
    expect((await cals('carol')).some((c) => c.id === made.body.id)).toBe(false);
    const personal = (await cals('alice')).find((c) => c.kind === 'personal');
    expect((await t.del('alice', `/api/calendars/${personal.id}`)).status).toBe(400);
    expect(
      (
        await t.put('alice', `/api/calendars/${personal.id}/shares`, [
          { subjectType: 'user', subjectId: 'carol', role: 'reader' },
        ])
      ).status,
    ).toBe(200);
    expect((await cals('carol')).some((c) => c.id === personal.id)).toBe(true);
  });
});

describe('events', () => {
  let event: any;
  const cal = async (u: string) => (await cals(u)).find((c) => c.kind === 'personal');

  it('creates an event, invites, and the invitee gets an iMIP mail and sees it without ticking the calendar', async () => {
    const mine = await cal('alice');
    const r = await t.post('alice', '/api/events', {
      calendarId: mine.id,
      title: 'Point hebdo',
      start: '2026-12-14T09:00:00Z',
      end: '2026-12-14T10:00:00Z',
      timezone: 'Europe/Paris',
      attendees: [{ userId: 'bob' }, { email: 'client@outside.example', name: 'Client' }],
      reminders: [10],
    });
    expect(r.status).toBe(201);
    event = r.body;
    expect(event).toMatchObject({
      title: 'Point hebdo',
      organizerId: 'alice',
      kind: 'event',
      myResponse: 'accepted',
    });
    expect(event.attendees.map((a: any) => a.email).sort()).toEqual(
      [alice.address, bob.address, 'client@outside.example'].sort(),
    );
    expect((await t.outbox('app.tunako.mail.event.created'))[0].data).toMatchObject({
      attendeeUserIds: ['bob'],
      externalAttendees: 1,
      organizerId: 'alice',
    });

    await t.waitForMail(bob, 'Invitation : Point hebdo');
    const bobMail = (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items[0];
    expect(bobMail.subject).toBe('Invitation : Point hebdo');

    const seen = await t.get('bob', '/api/events?from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z');
    expect(seen.body.map((e: any) => e.id)).toContain(event.id);
    expect(seen.body.find((e: any) => e.id === event.id).myResponse).toBe('needs-action');
  });

  it('keeps events private: no view for a stranger, 403 whether or not it exists', async () => {
    expect((await t.get('dave', `/api/events/${event.id}`)).status).toBe(403);
    expect((await t.get('dave', '/api/events/00000000-0000-0000-0000-000000000000')).status).toBe(403);
    // Carol was given read on alice's calendar earlier: she sees the event itself.
    expect((await t.get('carol', `/api/events/${event.id}`)).status).toBe(200);
  });

  it('filters the events by attendee, from the calendars the caller may view only', async () => {
    const range = 'from=2026-12-14T00:00:00Z&to=2026-12-15T00:00:00Z';
    const ids = (r: { body: any }) => r.body.map((e: any) => e.id);
    // An outsider invited by address, whatever the case of the query; the organizer counts as an attendee.
    expect(ids(await t.get('alice', `/api/events?${range}&attendee=Client@Outside.example`))).toEqual([
      event.id,
    ]);
    expect(ids(await t.get('alice', `/api/events?${range}&attendee=${alice.address}`))).toContain(event.id);
    // Nobody else is invited: an empty list, not an error.
    expect(ids(await t.get('alice', `/api/events?${range}&attendee=nobody@outside.example`))).toEqual([]);
    // The limit applies after the filter.
    expect(ids(await t.get('alice', `/api/events?${range}&attendee=client@outside.example&limit=1`))).toEqual(
      [event.id],
    );
    // A person who may view alice's calendar sees the meeting with a contact, which is the CRM's timeline.
    expect(
      ids(await t.get('carol', `/api/events?${range}&userId=alice&attendee=client@outside.example`)),
    ).toEqual([event.id]);
    // A person with no right on it only gets busy blocks, and a busy block never tells who is invited.
    await t.seedOrg(['erin']);
    await t.hire('erin', 'Erin Roux');
    const busy = await t.get('erin', `/api/events?${range}&userId=alice`);
    expect(busy.body.some((e: any) => e.busy)).toBe(true);
    expect(
      await t.get('erin', `/api/events?${range}&userId=alice&attendee=client@outside.example`),
    ).toMatchObject({
      status: 200,
      body: [],
    });
    expect((await t.get('alice', `/api/events?${range}&attendee=not-an-address`)).status).toBe(400);
    // The CRM asks for the 2 years before and the year after today: wide for an attendee, never for a plain view.
    const wide = `from=${new Date(Date.now() - 2 * 365 * 86_400_000).toISOString()}&to=${new Date(Date.now() + 365 * 86_400_000).toISOString()}`;
    expect((await t.get('alice', `/api/events?${wide}&attendee=client@outside.example`)).status).toBe(200);
    expect((await t.get('alice', `/api/events?${wide}`)).status).toBe(400);
  });

  it('answers an invitation, mails the organizer, and refuses a person who is not invited', async () => {
    expect((await t.post('carol', `/api/events/${event.id}/rsvp`, { response: 'accepted' })).status).toBe(
      403,
    ); // not invited
    const r = await t.post('bob', `/api/events/${event.id}/rsvp`, {
      response: 'tentative',
      comment: 'Peut-être en retard',
    });
    expect(r.status).toBe(200);
    expect(r.body.myResponse).toBe('tentative');
    await t.waitForMail(alice, 'Peut-être : Point hebdo');
    expect(
      (await t.get('alice', `/api/events/${event.id}`)).body.attendees.find((a: any) => a.userId === 'bob')
        .response,
    ).toBe('tentative');
  });

  it('rejects an end before the start and a bad recurrence', async () => {
    const mine = await cal('alice');
    expect(
      (
        await t.post('alice', '/api/events', {
          calendarId: mine.id,
          title: 'x',
          start: '2026-12-14T10:00:00Z',
          end: '2026-12-14T09:00:00Z',
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await t.post('alice', '/api/events', {
          calendarId: mine.id,
          title: 'x',
          start: '2026-12-14T09:00:00Z',
          end: '2026-12-14T10:00:00Z',
          recurrence: { freq: 'hourly' },
        })
      ).status,
    ).toBe(400);
  });

  it('expands a weekly series and mails an update when the time changes', async () => {
    const mine = await cal('alice');
    const s = await t.post('alice', '/api/events', {
      calendarId: mine.id,
      title: 'Atelier',
      start: '2026-12-15T13:00:00Z',
      end: '2026-12-15T14:00:00Z',
      timezone: 'Europe/Paris',
      recurrence: { freq: 'weekly', count: 3 },
      attendees: [{ userId: 'bob' }],
      sendInvites: false,
    });
    const occ = await t.get('alice', '/api/events?from=2026-12-01T00:00:00Z&to=2027-01-31T00:00:00Z');
    const series = occ.body.filter((e: any) => e.title === 'Atelier');
    expect(series.map((e: any) => e.occurrenceStart)).toEqual([
      '2026-12-15T13:00:00.000Z',
      '2026-12-22T13:00:00.000Z',
      '2026-12-29T13:00:00.000Z',
    ]);
    const upd = await t.patch('alice', `/api/events/${s.body.id}`, {
      start: '2026-12-15T14:00:00Z',
      end: '2026-12-15T15:00:00Z',
    });
    expect(upd.status).toBe(200);
    expect((await t.outbox('app.tunako.mail.event.updated')).pop()?.data.changed).toEqual(['time']);
    await t.waitForMail(bob, 'Mis à jour : Atelier');
    expect((await t.patch('alice', `/api/events/${s.body.id}?scope=this`, { title: 'y' })).status).toBe(400);
    expect((await t.patch('bob', `/api/events/${s.body.id}`, { title: 'y' })).status).toBe(403);
  });

  it('adds and removes a Chat call room, idempotently, and puts the link in the description', async () => {
    const r = await t.post('alice', `/api/events/${event.id}/call`);
    expect(r.status).toBe(200);
    expect(r.body.call.url).toContain('/call/tok-');
    expect(t.chat.calls[0].eventUrn).toBe(event.urn);
    expect(r.body.description).toContain('Rejoindre');
    await t.post('alice', `/api/events/${event.id}/call`);
    expect(t.chat.calls).toHaveLength(1);
    expect((await t.post('carol', `/api/events/${event.id}/call`)).status).toBe(403);
    expect((await t.del('alice', `/api/events/${event.id}/call`)).body.call).toBeNull();
  });

  it('links a document and lists the invitees who cannot open it', async () => {
    await t.grant([{ user: 'user:alice', relation: 'owner', object: 'file:f1' }]);
    const urn = 'urn:tunako:acme:drive:file:f1';
    const r = await t.post('alice', `/api/events/${event.id}/links`, { urn });
    expect(r.status).toBe(201);
    expect(r.body.missingAccessUserIds).toEqual(['bob']);
    expect((await t.post('alice', `/api/events/${event.id}/links`, { urn })).status).toBe(409);
    expect(
      (await t.post('bob', `/api/events/${event.id}/links`, { urn: 'urn:tunako:acme:notes:page:p1' })).status,
    ).toBe(403);
    expect((await t.del('alice', `/api/events/${event.id}/links/${r.body.id}`)).status).toBe(204);
  });

  it('cancels: the organizer deletes it for everybody, an invitee only declines', async () => {
    const mine = await cal('alice');
    const e = (
      await t.post('alice', '/api/events', {
        calendarId: mine.id,
        title: 'À annuler',
        start: '2026-12-16T09:00:00Z',
        end: '2026-12-16T10:00:00Z',
        attendees: [{ userId: 'bob' }],
      })
    ).body;
    expect((await t.del('bob', `/api/events/${e.id}`)).status).toBe(204);
    expect(
      (await t.get('alice', `/api/events/${e.id}`)).body.attendees.find((a: any) => a.userId === 'bob')
        .response,
    ).toBe('declined');
    expect((await t.del('alice', `/api/events/${e.id}`)).status).toBe(204);
    expect((await t.get('alice', `/api/events/${e.id}`)).status).toBe(403);
    const cancelled = await t.outbox('app.tunako.mail.event.cancelled');
    expect(cancelled.map((x) => x.subject)).toContain(e.urn);
    expect((await t.outbox('app.tunako.mail.event.deleted')).map((x) => x.subject)).toContain(e.urn);
    await t.waitForMail(bob, 'Annulé : À annuler');
  });
});

describe('what the other apps write', () => {
  it('puts the due date of a task in "Mes tâches", moves it, completes it, removes it', async () => {
    const taskUrn = 'urn:tunako:acme:tasks:task:t1';
    await t.publish('app.tunako.tasks.task.created', taskUrn, {
      taskUrn,
      title: 'Envoyer le devis',
      createdBy: 'alice',
      assigneeId: 'bob',
      dueOn: '2026-12-18',
      refs: [],
    });
    await t.drained();
    const range = '/api/events?from=2026-12-01T00:00:00Z&to=2027-01-01T00:00:00Z';
    const find = async () => (await t.get('bob', range)).body.filter((e: any) => e.kind === 'task-due');
    expect(await find()).toHaveLength(1);
    expect((await find())[0]).toMatchObject({
      title: 'Envoyer le devis',
      start: '2026-12-18',
      end: '2026-12-19',
      allDay: true,
      readOnly: true,
      sourceUrn: taskUrn,
    });
    await t.publish('app.tunako.tasks.task.due.changed', taskUrn, {
      taskUrn,
      title: 'Envoyer le devis',
      assigneeId: 'bob',
      previousDueOn: '2026-12-18',
      dueOn: '2026-12-22',
      changedBy: 'alice',
      refs: [],
    });
    await t.drained();
    expect((await find())[0].start).toBe('2026-12-22');
    await t.publish('app.tunako.tasks.task.assigned', taskUrn, {
      taskUrn,
      title: 'Envoyer le devis',
      assigneeId: 'carol',
      previousAssigneeId: 'bob',
      assignedBy: 'alice',
      reason: 'manual',
      dueOn: '2026-12-22',
      refs: [],
    });
    await t.drained();
    expect(await find()).toHaveLength(0);
    expect((await t.get('carol', range)).body.filter((e: any) => e.kind === 'task-due')).toHaveLength(1);
    const ev = (await t.get('carol', range)).body.find((e: any) => e.kind === 'task-due');
    expect((await t.patch('carol', `/api/events/${ev.id}`, { title: 'x' })).status).toBe(403);
    await t.publish('app.tunako.tasks.task.due.changed', taskUrn, {
      taskUrn,
      title: 'Envoyer le devis',
      assigneeId: 'carol',
      previousDueOn: '2026-12-22',
      dueOn: null,
      changedBy: 'alice',
      refs: [],
    });
    await t.drained();
    expect((await t.get('carol', range)).body.filter((e: any) => e.kind === 'task-due')).toHaveLength(0);
    // Not published: Mail makes these from other apps' events, and publishing them would loop.
    expect((await t.outbox()).filter((e) => e.subject.includes(':task:'))).toHaveLength(0);
  });

  it('shows an approved leave as an absence in the calendar of the team, and removes it when cancelled', async () => {
    const leaveUrn = 'urn:tunako:acme:people:leave:l1';
    const data = {
      leaveUrn,
      employeeUrn: 'urn:tunako:acme:people:employee:e-bob',
      userId: 'bob',
      startDate: '2026-12-21',
      endDate: '2026-12-24',
      days: 4,
      refs: [],
    };
    await t.publish('app.tunako.people.leave.approved', leaveUrn, data);
    await t.drained();
    const range = '/api/events?from=2026-12-01T00:00:00Z&to=2027-01-15T00:00:00Z';
    const abs = (await t.get('alice', range)).body.filter((e: any) => e.kind === 'absence');
    expect(abs).toHaveLength(1);
    expect(abs[0]).toMatchObject({ title: 'Bob Durand · absent(e)', start: '2026-12-21', end: '2026-12-25' });
    expect((await t.get('carol', range)).body.filter((e: any) => e.kind === 'absence')).toHaveLength(0);
    await t.publish('app.tunako.people.leave.cancelled', leaveUrn, data);
    await t.drained();
    expect((await t.get('alice', range)).body.filter((e: any) => e.kind === 'absence')).toHaveLength(0);
  });
});

describe('availability', () => {
  it('shows busy blocks of known people, unknown for outsiders, and absences as away', async () => {
    const leaveUrn = 'urn:tunako:acme:people:leave:l2';
    await t.publish('app.tunako.people.leave.approved', leaveUrn, {
      leaveUrn,
      employeeUrn: 'urn:tunako:acme:people:employee:e-bob',
      userId: 'bob',
      startDate: '2026-12-17',
      endDate: '2026-12-17',
      days: 1,
      refs: [],
    });
    await t.drained();
    const r = await t.post('carol', '/api/availability', {
      attendees: [{ userId: 'alice' }, { userId: 'bob' }, { email: 'x@outside.example' }],
      from: '2026-12-14T00:00:00Z',
      to: '2026-12-18T00:00:00Z',
    });
    expect(r.status).toBe(200);
    const [a, b, x] = r.body;
    expect(a.status).toBe('known');
    expect(a.blocks.some((bl: any) => bl.start === '2026-12-14T09:00:00.000Z' && bl.state === 'busy')).toBe(
      true,
    );
    expect(a.blocks[0]).not.toHaveProperty('title');
    expect(b.blocks.some((bl: any) => bl.state === 'away')).toBe(true);
    expect(x).toMatchObject({ status: 'unknown', blocks: [] });
    expect(
      (
        await t.post('carol', '/api/availability', {
          attendees: [{ userId: 'alice' }],
          from: '2026-12-01T00:00:00Z',
          to: '2027-02-01T00:00:00Z',
        })
      ).status,
    ).toBe(400);
  });

  it('suggests slots where everybody is free, outside the busy hours, ignoring outsiders', async () => {
    const r = await t.post('carol', '/api/availability/suggestions', {
      attendees: [{ userId: 'alice' }, { userId: 'bob' }, { email: 'x@outside.example' }],
      from: '2026-12-14T00:00:00Z',
      to: '2026-12-15T00:00:00Z',
      durationMinutes: 60,
      count: 3,
    });
    expect(r.status).toBe(200);
    expect(r.body.slots).toHaveLength(3);
    // 09:00 to 10:00 UTC is taken by "Point hebdo" (alice): no slot overlaps it, and the first one is before it.
    expect(r.body.slots[0].start).toBe('2026-12-14T08:00:00.000Z');
    expect(
      r.body.slots.every(
        (s: any) => s.end <= '2026-12-14T09:00:00.000Z' || s.start >= '2026-12-14T10:00:00.000Z',
      ),
    ).toBe(true);
    expect(r.body.slots.every((s: any) => s.everyoneFree)).toBe(true);
    expect(r.body.ignored).toEqual([{ email: 'x@outside.example' }]);
  });
});
