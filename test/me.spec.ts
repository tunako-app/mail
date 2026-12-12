import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMail, type TestMail, waitFor } from './helpers';

let t: TestMail;
let alice: any;
let bob: any;

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob', 'carol']);
  alice = await t.hire('alice', 'Alice Martin');
  bob = await t.hire('bob', 'Bob Durand');
});
afterAll(() => t.stop());

describe('identities and signatures', () => {
  it('lists the addresses I send from, and the signature gets the imposed company one under it', async () => {
    const list = await t.get('alice', '/api/identities');
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ address: alice.address, default: true, mailboxId: alice.id });
    await t.put('root', '/api/admin/settings', {
      defaultQuotaBytes: 25 * 1024 ** 3,
      quotaAlertPercent: 90,
      sendLimits: { minIntervalMs: 0, perMinute: 100 },
      maxAttachmentBytes: 1000,
      companySignatureHtml: '<p>Delcourt Atelier, 4 rue des Lilas</p>',
      departure: { redirectDays: 60, after: 'archive', autoReply: true },
    });
    const sig = await t.put('alice', `/api/identities/${list.body[0].id}/signature`, {
      html: '<p>Alice, conseillère</p>',
    });
    expect(sig.body).toMatchObject({
      signatureHtml: '<p>Alice, conseillère</p>',
      companySignatureHtml: '<p>Delcourt Atelier, 4 rue des Lilas</p>',
    });
    const draft = await t.post('alice', '/api/drafts', {});
    expect(draft.body.bodyHtml).toContain('Alice, conseillère');
    expect(draft.body.bodyHtml.indexOf('Alice, conseillère')).toBeLessThan(
      draft.body.bodyHtml.indexOf('Delcourt Atelier'),
    );
    expect((await t.put('bob', `/api/identities/${list.body[0].id}/signature`, { html: 'x' })).status).toBe(
      403,
    );
  });

  it('remembers my reading preferences', async () => {
    expect((await t.get('alice', '/api/me/settings')).body).toMatchObject({
      view: 'threads',
      externalImages: 'ask',
    });
    const id = (await t.get('alice', '/api/identities')).body[0].id;
    const r = await t.put('alice', '/api/me/settings', {
      view: 'list',
      externalImages: 'never',
      defaultIdentityId: id,
      language: 'fr',
    });
    expect(r.body).toMatchObject({
      view: 'list',
      externalImages: 'never',
      defaultIdentityId: id,
      language: 'fr',
    });
    expect((await t.put('alice', '/api/me/settings', { view: 'grid' })).status).toBe(400);
  });
});

describe('reading', () => {
  it('blocks remote images until allowed, and strips scripts, so a tracking pixel never reports', async () => {
    await t.deliver(alice.address, {
      subject: 'Newsletter',
      from: 'news@shop.example',
      html: '<p>Hello</p><img src="https://track.example/p.gif"><script>alert(1)</script><a href="javascript:evil()">x</a>',
    });
    await waitFor(
      async () =>
        (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Newsletter`)).body.items.length > 0,
    );
    const id = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Newsletter`)).body.items[0].id;
    const msg = (await t.get('alice', `/api/threads/${id}`)).body.messages[0];
    expect(msg.externalImagesBlocked).toBe(true);
    expect(msg.bodyHtml).not.toContain('track.example');
    expect(msg.bodyHtml).not.toContain('script');
    expect(msg.bodyHtml).not.toContain('javascript');
    const shown = await t.get('alice', `/api/messages/${msg.id}?showImages=true`);
    expect(shown.body.bodyHtml).toContain('track.example');
    expect(shown.body.externalImagesBlocked).toBe(false);
  });

  it('does not tell the sender it was read, and sends no tracking pixel of its own', async () => {
    const d = await t.post('alice', '/api/drafts', {});
    await t.put('alice', `/api/drafts/${d.body.id}`, {
      to: [{ address: bob.address }],
      subject: 'Sans espion',
      bodyHtml: '<p>Salut</p>',
    });
    await t.post('alice', `/api/drafts/${d.body.id}/send`);
    await t.waitForMail(bob, 'Sans espion');
    const id = (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items.find(
      (i: any) => i.subject === 'Sans espion',
    ).id;
    const msg = (await t.get('bob', `/api/threads/${id}`)).body.messages[0];
    expect(msg.bodyHtml).not.toMatch(/<img/i);
  });
});

describe('sorting rules, run by the mail server', () => {
  it('moves a matching message to a folder when it arrives, and a redirect outside is journaled', async () => {
    const folder = (await t.post('alice', `/api/mailboxes/${alice.id}/folders`, { name: 'Fournisseurs' }))
      .body;
    const rule = await t.post('alice', '/api/me/rules', {
      name: 'Factures',
      conditions: [{ field: 'subject', op: 'contains', value: 'Facture' }],
      actions: { moveToFolderId: folder.id, markRead: true },
    });
    expect(rule.status).toBe(201);
    await t.deliver(alice.address, { subject: 'Facture 42', from: 'x@fournisseur.example' });
    await waitFor(
      async () =>
        (await t.get('alice', `/api/mailboxes/${alice.id}/threads?folderId=${folder.id}`)).body.items.length >
        0,
    );
    const item = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?folderId=${folder.id}`)).body
      .items[0];
    expect(item).toMatchObject({ subject: 'Facture 42', unread: false });

    const ext = await t.post('alice', '/api/me/rules', {
      name: 'Copie perso',
      conditions: [{ field: 'from', op: 'contains', value: 'boss' }],
      actions: { redirectTo: 'perso@gmail.example' },
    });
    expect(ext.body.externalRedirect).toBe(true);
    expect(
      (await t.get('root', '/api/admin/audit?type=redirect.external')).body.items[0].detail,
    ).toMatchObject({ to: 'perso@gmail.example' });
    const inside = await t.post('alice', '/api/me/rules', {
      name: 'Vers Bob',
      conditions: [{ field: 'from', op: 'equals', value: 'z@z.example' }],
      actions: { redirectTo: bob.address },
    });
    expect(inside.body.externalRedirect).toBe(false);
  });

  it('orders, updates, disables and deletes rules; forbids an external redirect when the admin says so', async () => {
    const rules = (await t.get('alice', '/api/me/rules')).body;
    expect(rules.map((r: any) => r.order)).toEqual([0, 1, 2]);
    const ids = rules.map((r: any) => r.id).reverse();
    expect((await t.put('alice', '/api/me/rules-order', { ids })).body.map((r: any) => r.id)).toEqual(ids);
    expect((await t.put('alice', '/api/me/rules-order', { ids: ids.slice(1) })).status).toBe(400);
    expect(
      (
        await t.put('bob', `/api/me/rules/${rules[0].id}`, {
          name: 'x',
          conditions: [{ field: 'from', op: 'equals', value: 'a' }],
          actions: { markRead: true },
        })
      ).status,
    ).toBe(403);
    const off = await t.put('alice', `/api/me/rules/${rules[0].id}`, {
      name: rules[0].name,
      enabled: false,
      conditions: rules[0].conditions,
      actions: rules[0].actions,
    });
    expect(off.body.enabled).toBe(false);
    expect(
      (await t.post('alice', '/api/me/rules', { name: 'vide', conditions: [], actions: { markRead: true } }))
        .status,
    ).toBe(400);
    const settings = (await t.get('root', '/api/admin/settings')).body;
    await t.put('root', '/api/admin/settings', { ...settings, forbidExternalRedirect: true });
    expect(
      (
        await t.post('alice', '/api/me/rules', {
          name: 'dehors',
          conditions: [{ field: 'from', op: 'contains', value: 'q' }],
          actions: { redirectTo: 'a@elsewhere.example' },
        })
      ).status,
    ).toBe(403);
    expect((await t.del('alice', `/api/me/rules/${rules[2].id}`)).status).toBe(204);
  });
});

describe('the out-of-office reply', () => {
  it('answers a sender while it is on', async () => {
    const set = await t.put('alice', '/api/me/auto-reply', {
      enabled: true,
      subject: 'Absente',
      body: 'Je reviens lundi.',
      followLeave: true,
    });
    expect(set.body).toMatchObject({ enabled: true, source: 'manual' });
    expect(
      (
        await t.put('alice', '/api/me/auto-reply', {
          enabled: true,
          subject: 's',
          body: 'b',
          from: '2026-12-20T00:00:00Z',
          until: '2026-12-19T00:00:00Z',
        })
      ).status,
    ).toBe(400);
    const d = await t.post('bob', '/api/drafts', {});
    await t.put('bob', `/api/drafts/${d.body.id}`, {
      to: [{ address: alice.address }],
      subject: 'Tu es là ?',
      bodyHtml: '<p>?</p>',
    });
    await t.post('bob', `/api/drafts/${d.body.id}/send`);
    await t.waitForMail(bob, 'Absente', 15_000);
    await t.put('alice', '/api/me/auto-reply', {
      enabled: false,
      subject: 'Absente',
      body: 'x',
      followLeave: true,
    });
  });

  it('is switched on by an approved leave for its dates, unless the person turned following off; cancelled switches it off', async () => {
    const leaveUrn = 'urn:tunako:acme:people:leave:l9';
    const data = {
      leaveUrn,
      employeeUrn: 'urn:tunako:acme:people:employee:e-alice',
      userId: 'alice',
      startDate: '2026-12-21',
      endDate: '2026-12-24',
      days: 4,
      refs: [],
    };
    await t.publish('app.tunako.people.leave.approved', leaveUrn, data);
    await t.drained();
    const r = (await t.get('alice', '/api/me/auto-reply')).body;
    expect(r).toMatchObject({
      enabled: true,
      source: 'leave',
      from: '2026-12-21T00:00:00Z',
      until: '2026-12-24T23:59:59Z',
      followLeave: true,
    });
    await t.publish('app.tunako.people.leave.cancelled', leaveUrn, data);
    await t.drained();
    expect((await t.get('alice', '/api/me/auto-reply')).body.enabled).toBe(false);
    await t.put('alice', '/api/me/auto-reply', {
      enabled: false,
      subject: 'x',
      body: 'y',
      followLeave: false,
    });
    await t.publish('app.tunako.people.leave.approved', `${leaveUrn}b`, {
      ...data,
      leaveUrn: `${leaveUrn}b`,
    });
    await t.drained();
    expect((await t.get('alice', '/api/me/auto-reply')).body.enabled).toBe(false);
  });
});

describe('third-party clients', () => {
  it('makes an app password shown once, that works on the server, and revokes it', async () => {
    const made = await t.post('alice', '/api/me/app-passwords', {
      name: 'Thunderbird, ordinateur de bureau',
    });
    expect(made.status).toBe(201);
    expect(made.body.value).toMatch(/^app_/);
    const listed = (await t.get('alice', '/api/me/app-passwords')).body;
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('value');
    const ok = await fetch(`${t.sw.url}/jmap/session`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${alice.address}:${made.body.value}`).toString('base64')}`,
      },
    });
    expect(ok.status).toBe(200);
    expect((await t.del('bob', `/api/me/app-passwords/${made.body.id}`)).status).toBe(404);
    expect((await t.del('alice', `/api/me/app-passwords/${made.body.id}`)).status).toBe(204);
    const gone = await fetch(`${t.sw.url}/jmap/session`, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${alice.address}:${made.body.value}`).toString('base64')}`,
      },
    });
    expect(gone.status).toBe(401);
  });

  it('tells the client settings', async () => {
    const c = (await t.get('alice', '/api/config')).body;
    expect(c.clientAccess.map((x: any) => x.protocol)).toEqual(['imap', 'smtp', 'caldav', 'carddav']);
    expect(c.primaryDomain).toBe(t.domain);
  });
});

describe('cards, search, to do', () => {
  it('describes a mailbox, makes a thread citable once, and shows a restricted card to others', async () => {
    const threads = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Newsletter`)).body.items;
    const ref = await t.post('alice', `/api/threads/${threads[0].id}/reference`);
    expect(ref.status).toBe(200);
    expect(ref.body.urn).toMatch(/^urn:tunako:acme:mail:mailthread:/);
    expect((await t.post('alice', `/api/threads/${threads[0].id}/reference`)).body.urn).toBe(ref.body.urn);
    const card = await t.get('alice', `/api/refs/describe?urn=${encodeURIComponent(ref.body.urn)}`);
    expect(card.body).toMatchObject({ app: 'mail', type: 'mailthread', title: 'Newsletter' });
    const other = await t.get('bob', `/api/refs/describe?urn=${encodeURIComponent(ref.body.urn)}`);
    expect(other.status).toBe(403);
    expect(other.body).toEqual({ urn: ref.body.urn, restricted: true });
    expect((await t.post('bob', `/api/threads/${threads[0].id}/reference`)).status).toBe(403);
    const mailbox = await t.get(
      'alice',
      `/api/refs/describe?urn=${encodeURIComponent(`urn:tunako:acme:mail:mailbox:${alice.id}`)}`,
    );
    expect(mailbox.body).toMatchObject({ title: 'Alice Martin', subtitle: alice.address });
    expect((await t.get('alice', '/api/search?q=Newsletter')).body[0]).toMatchObject({
      type: 'mail',
      title: 'Newsletter',
      urn: ref.body.urn,
    });
  });

  it('lists invitations to answer, with the unread count as the badge', async () => {
    const mine = (await t.get('alice', '/api/calendars')).body.find((c: any) => c.kind === 'personal');
    const e = await t.post('alice', '/api/events', {
      calendarId: mine.id,
      title: 'Revue',
      start: '2027-01-12T09:00:00Z',
      end: '2027-01-12T10:00:00Z',
      attendees: [{ userId: 'bob' }],
    });
    const todo = (await t.get('bob', '/api/todo')).body;
    expect(todo.items).toHaveLength(1);
    expect(todo.items[0]).toMatchObject({
      urn: e.body.urn,
      title: expect.stringContaining('Revue'),
      actions: [
        {
          id: 'accept',
          method: 'POST',
          path: `/api/events/${e.body.id}/rsvp`,
          body: { response: 'accepted' },
        },
        { id: 'decline' },
      ],
    });
    expect(todo.count).toBeGreaterThanOrEqual(1);
    expect((await t.get('alice', '/api/search?q=Revue&types=event')).body[0]).toMatchObject({
      type: 'event',
      title: 'Revue',
    });
    await t.post('bob', `/api/events/${e.body.id}/rsvp`, { response: 'accepted' });
    expect((await t.get('bob', '/api/todo')).body.items).toHaveLength(0);
  });
});
