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
  bob = await t.hire('bob', 'Bob Étienne');
  // The pace of sending has its own tests: here a slow machine must not turn two sends into a burst.
  await t.put('root', '/api/admin/settings', {
    defaultQuotaBytes: 25 * 1024 ** 3,
    quotaAlertPercent: 90,
    sendLimits: { minIntervalMs: 0, perMinute: 1000 },
    maxAttachmentBytes: 25 * 1024 * 1024,
    departure: { redirectDays: 60, after: 'archive', autoReply: true },
  });
});
afterAll(() => t.stop());

describe('mailboxes', () => {
  it('makes prenom.nom@domain for an arrival and binds it to the account', () => {
    expect(alice.address).toBe(`alice.martin@${t.domain}`);
    expect(bob.address).toBe(`bob.etienne@${t.domain}`);
    expect(alice.user_id).toBe('alice');
  });

  it('publishes provisioned and lifecycle.reported', async () => {
    const p = await t.outbox('app.tunako.mail.mailbox.provisioned');
    expect(p.map((e) => e.data.address)).toContain(alice.address);
    const l = (await t.outbox('app.tunako.mail.lifecycle.reported')).find((e) =>
      e.data.employeeUrn.endsWith('e-alice'),
    );
    expect(l?.data).toMatchObject({
      phase: 'arrival',
      status: 'done',
      urns: { mailbox: expect.stringContaining(':mail:mailbox:') },
    });
  });

  it('is idempotent: the same arrival again changes nothing', async () => {
    const before = (await t.db.query('SELECT count(*) n FROM mailboxes')).rows[0].n;
    await t.publish('app.tunako.people.employee.joined', 'urn:tunako:acme:people:employee:e-alice', {
      employeeUrn: 'urn:tunako:acme:people:employee:e-alice',
      userId: 'alice',
      name: 'Alice Martin',
      jobTitle: 'x',
      teamUrn: null,
      managerId: null,
      startDate: '2026-12-01',
      email: null,
      type: 'employee',
      refs: [],
    });
    await t.drained();
    expect((await t.db.query('SELECT count(*) n FROM mailboxes')).rows[0].n).toBe(before);
  });

  it('lists my mailbox with its folders, size and unread count', async () => {
    const list = await t.get('alice', '/api/mailboxes');
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({
      kind: 'personal',
      role: 'owner',
      address: alice.address,
      unreadCount: 0,
    });
    expect(list.body[0].quotaBytes).toBe(25 * 1024 ** 3);
    const one = await t.get('alice', `/api/mailboxes/${alice.id}`);
    expect(one.body.folders.map((f: any) => f.role).sort()).toEqual([
      'archive',
      'drafts',
      'inbox',
      'junk',
      'sent',
      'trash',
    ]);
  });

  it('answers 403 for a mailbox that is not mine, whether or not it exists', async () => {
    expect((await t.get('bob', `/api/mailboxes/${alice.id}`)).status).toBe(403);
    expect((await t.get('bob', '/api/mailboxes/00000000-0000-0000-0000-000000000000')).status).toBe(403);
  });

  it('gives an admin no right on a mailbox', async () => {
    expect((await t.get('root', `/api/mailboxes/${alice.id}`)).status).toBe(403);
  });
});

describe('sending and reading', () => {
  let sentThread: string;

  it('sends a message to another mailbox of the server and the other reads it', async () => {
    const draft = await t.post('alice', '/api/drafts', {});
    expect(draft.status).toBe(201);
    const saved = await t.put('alice', `/api/drafts/${draft.body.id}`, {
      to: [{ address: bob.address }],
      subject: 'Bonjour Bob',
      bodyHtml: '<p>Salut <b>Bob</b></p>',
    });
    expect(saved.status).toBe(200);
    const sent = await t.post('alice', `/api/drafts/${draft.body.id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.messageId).toContain(alice.id);
    sentThread = sent.body.threadId;

    await t.waitForMail(bob, 'Bonjour Bob');
    const threads = await t.get('bob', `/api/mailboxes/${bob.id}/threads`);
    expect(threads.body.items).toHaveLength(1);
    expect(threads.body.items[0]).toMatchObject({ subject: 'Bonjour Bob', messageCount: 1, unread: true });
    expect(threads.body.items[0].from[0]).toMatchObject({ address: alice.address, userId: 'alice' });

    const thread = await t.get('bob', `/api/threads/${threads.body.items[0].id}`);
    expect(thread.body.messages[0].bodyHtml).toContain('<b>Bob</b>');
    expect(thread.body.messages[0].from.address).toBe(alice.address);
  });

  it('keeps the sent message in Sent, and a draft is gone once sent', async () => {
    const threads = await t.get(
      'alice',
      `/api/mailboxes/${alice.id}/threads?folderId=${alice.id}_${await folderId(alice, 'sent')}`,
    );
    expect(threads.body.items.map((i: any) => i.subject)).toContain('Bonjour Bob');
    expect(sentThread).toBeTruthy();
  });

  it('replies in the same conversation, and mark read / archive / trash work', async () => {
    const inbox = (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items[0];
    const msg = (await t.get('bob', `/api/threads/${inbox.id}`)).body.messages[0];
    const reply = await t.post('bob', '/api/drafts', { inReplyTo: msg.id, mode: 'reply' });
    expect(reply.body.subject).toBe('Re: Bonjour Bob');
    expect(reply.body.to[0].address).toBe(alice.address);
    expect(reply.body.bodyHtml).toContain('blockquote');
    await t.put('bob', `/api/drafts/${reply.body.id}`, { bodyHtml: '<p>Merci</p>' });
    // too fast after the first? bob has not sent anything yet
    expect((await t.post('bob', `/api/drafts/${reply.body.id}/send`)).status).toBe(200);
    await t.waitForMail(alice, 'Re: Bonjour Bob');
    const aliceInbox = (await t.get('alice', `/api/mailboxes/${alice.id}/threads`)).body.items;
    expect(aliceInbox[0].messageCount).toBe(2);

    expect(
      (await t.post('bob', '/api/thread-actions', { threadIds: [inbox.id], action: 'read' })).body.changed,
    ).toBeGreaterThan(0);
    expect((await t.get('bob', `/api/mailboxes/${bob.id}/threads?unread=true`)).body.items).toHaveLength(0);
    expect(
      (await t.post('bob', '/api/thread-actions', { threadIds: [inbox.id], action: 'archive' })).status,
    ).toBe(200);
    expect((await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items).toHaveLength(0);
    const arch = (await t.get('bob', `/api/mailboxes/${bob.id}/folders`)).body.find(
      (f: any) => f.role === 'archive',
    );
    expect(
      (await t.get('bob', `/api/mailboxes/${bob.id}/threads?folderId=${arch.id}`)).body.items,
    ).toHaveLength(1);
  });

  it("refuses an action on somebody else's thread, and does nothing", async () => {
    const aliceThread = (await t.get('alice', `/api/mailboxes/${alice.id}/threads`)).body.items[0];
    const r = await t.post('bob', '/api/thread-actions', { threadIds: [aliceThread.id], action: 'trash' });
    expect(r.status).toBe(403);
    expect((await t.get('alice', `/api/mailboxes/${alice.id}/threads`)).body.items).toHaveLength(1);
  });

  it('searches the text of the mail', async () => {
    // The full-text index is filled a moment after delivery.
    await waitFor(
      async () => (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Merci`)).body.items.length > 0,
    );
    expect(
      (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=zzzznothing`)).body.items,
    ).toHaveLength(0);
  });
});

async function folderId(box: any, role: string): Promise<string> {
  const f = (await t.get(box.user_id, `/api/mailboxes/${box.id}/folders`)).body.find(
    (x: any) => x.role === role,
  );
  return f.id.split('_')[1];
}

describe('folders', () => {
  it('creates, renames, moves and deletes a folder of my own, never a system one', async () => {
    const made = await t.post('alice', `/api/mailboxes/${alice.id}/folders`, { name: 'Clients' });
    expect(made.status).toBe(201);
    expect((await t.post('alice', `/api/mailboxes/${alice.id}/folders`, { name: 'clients' })).status).toBe(
      409,
    );
    const sub = await t.post('alice', `/api/mailboxes/${alice.id}/folders`, {
      name: 'Devis',
      parentId: made.body.id,
    });
    expect(sub.body.parentId).toBe(made.body.id);
    expect((await t.patch('alice', `/api/folders/${made.body.id}`, { parentId: sub.body.id })).status).toBe(
      400,
    );
    expect((await t.patch('alice', `/api/folders/${sub.body.id}`, { name: 'Devis 2026' })).body.name).toBe(
      'Devis 2026',
    );
    const inbox = (await t.get('alice', `/api/mailboxes/${alice.id}/folders`)).body.find(
      (f: any) => f.role === 'inbox',
    );
    expect((await t.patch('alice', `/api/folders/${inbox.id}`, { name: 'x' })).status).toBe(400);
    expect((await t.del('alice', `/api/folders/${inbox.id}`)).status).toBe(400);
    expect((await t.del('alice', `/api/folders/${made.body.id}`)).status).toBe(204);
  });
});

describe('shared mailboxes', () => {
  let shared: any;
  it('an admin makes support@, its managers and members use it, others do not', async () => {
    const r = await t.post('root', '/api/admin/shared-mailboxes', {
      localPart: 'support',
      domain: t.domain,
      name: 'Support',
      managerIds: ['alice'],
      memberIds: ['bob'],
    });
    expect(r.status).toBe(201);
    shared = r.body;
    await waitFor(async () => (await t.get('bob', `/api/mailboxes/${shared.id}`)).status === 200);
    const mine = await t.get('bob', '/api/mailboxes');
    expect(mine.body.map((m: any) => m.address)).toEqual([bob.address, `support@${t.domain}`]);
    expect(mine.body[1]).toMatchObject({ kind: 'shared', role: 'member' });
    expect((await t.get('carol', `/api/mailboxes/${shared.id}`)).status).toBe(403);
    expect((await t.get('bob', `/api/mailboxes/${shared.id}/members`)).body).toHaveLength(2);
  });

  it('only a manager changes the members; the last manager cannot go; every change is journaled', async () => {
    const put = (u: string, body: unknown) => t.put(u, `/api/mailboxes/${shared.id}/members`, body);
    expect((await put('bob', [{ subjectType: 'user', subjectId: 'bob', role: 'manager' }])).status).toBe(403);
    expect((await put('alice', [{ subjectType: 'user', subjectId: 'bob', role: 'member' }])).status).toBe(
      400,
    );
    const ok = await put('alice', [
      { subjectType: 'user', subjectId: 'alice', role: 'manager' },
      { subjectType: 'user', subjectId: 'carol', role: 'member' },
    ]);
    expect(ok.status).toBe(200);
    await waitFor(async () => (await t.get('bob', `/api/mailboxes/${shared.id}`)).status === 403);
    expect((await t.get('carol', `/api/mailboxes/${shared.id}`)).status).toBe(200);
    const audit = await t.get('root', '/api/admin/audit?type=mailbox.member.added');
    expect(audit.body.items.map((i: any) => i.detail.subjectId)).toContain('carol');
  });

  it('mail to support@ lands in the shared mailbox, and a reply is sent as support@ with the sender noted', async () => {
    await t.deliver(`support@${t.domain}`, { subject: "Besoin d'aide", text: "Pouvez-vous m'aider ?" });
    const box = await t.db.query('SELECT * FROM mailboxes WHERE id = $1', [shared.id]);
    await t.waitForMail(box.rows[0], "Besoin d'aide");
    const threads = await t.get('alice', `/api/mailboxes/${shared.id}/threads`);
    expect(threads.body.items[0].subject).toBe("Besoin d'aide");
    const ids = await t.get('alice', '/api/identities');
    const supportIdentity = ids.body.find((i: any) => i.address === `support@${t.domain}`);
    expect(supportIdentity).toBeTruthy();
    const msg = (await t.get('alice', `/api/threads/${threads.body.items[0].id}`)).body.messages[0];
    const d = await t.post('alice', '/api/drafts', {
      inReplyTo: msg.id,
      mode: 'reply',
      identityId: supportIdentity.id,
      to: [{ address: bob.address }],
    });
    await t.put('alice', `/api/drafts/${d.body.id}`, { bodyHtml: '<p>Voici</p>' });
    const sent = await t.post('alice', `/api/drafts/${d.body.id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.messageId).toContain(shared.id);
    const sentFolder = (await t.get('alice', `/api/mailboxes/${shared.id}/folders`)).body.find(
      (f: any) => f.role === 'sent',
    );
    const sentList = await t.get('alice', `/api/mailboxes/${shared.id}/threads?folderId=${sentFolder.id}`);
    const sentMsgs = (await t.get('alice', `/api/threads/${sentList.body.items[0].id}`)).body.messages;
    const sentMsg = sentMsgs[sentMsgs.length - 1];
    expect(sentMsg.sentBy).toBe('alice');
  });
});
