import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Transactional } from '../src/sending/transactional.service';
import { sleep, startMail, type TestMail, waitFor } from './helpers';

let t: TestMail;
let alice: any;
let bob: any;

beforeAll(async () => {
  t = await startMail();
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob']);
  alice = await t.hire('alice', 'Alice Martin');
  bob = await t.hire('bob', 'Bob Durand');
  t.drive.add('f1', 'devis.pdf', 1000, 'acme');
  t.drive.add('big', 'film.mov', 30 * 1024 * 1024, 'acme');
  t.drive.forbid.add('secret');
  t.drive.add('secret', 'secret.pdf', 10, 'acme');
  await setLimits({ minIntervalMs: 0, perMinute: 1000 });
});
afterAll(() => t.stop());

const setLimits = async (sendLimits: { minIntervalMs: number; perMinute: number }) => {
  const r = await t.put('root', '/api/admin/settings', {
    defaultQuotaBytes: 25 * 1024 ** 3,
    quotaAlertPercent: 90,
    sendLimits,
    maxAttachmentBytes: 25 * 1024 * 1024,
    departure: { redirectDays: 60, after: 'archive', autoReply: true },
  });
  expect(r.status).toBe(200);
};

async function draftTo(user: string, to: string[], subject: string, body = '<p>Bonjour</p>') {
  const d = await t.post(user, '/api/drafts', {});
  expect(d.status).toBe(201);
  await t.put(user, `/api/drafts/${d.body.id}`, {
    to: to.map((address) => ({ address })),
    subject,
    bodyHtml: body,
  });
  return d.body.id as string;
}

describe('attachments are Drive links', () => {
  it('attaches by Drive file URN, shares with the internal recipient at send, and the message carries a link', async () => {
    const id = await draftTo('alice', [bob.address], 'Le devis');
    const a = await t.post('alice', `/api/drafts/${id}/attachments`, {
      fileUrn: 'urn:tunako:acme:drive:file:f1',
    });
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ name: 'devis.pdf', mode: 'link', size: 1000 });
    expect(a.body.shareWarnings).toEqual([{ address: bob.address, userId: 'bob', reason: 'no-access' }]);
    expect(t.drive.shares).toHaveLength(0); // nothing is shared by a draft that is not sent
    const sent = await t.post('alice', `/api/drafts/${id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.shared).toEqual([
      { fileUrn: 'urn:tunako:acme:drive:file:f1', address: bob.address, how: 'internal-right' },
    ]);
    expect(t.drive.shares).toEqual([{ file: 'f1', userId: 'bob' }]);
    await t.waitForMail(bob, 'Le devis');
    const thread = (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items[0];
    const msg = (await t.get('bob', `/api/threads/${thread.id}`)).body.messages[0];
    expect(msg.bodyHtml).toContain('devis.pdf');
    expect(msg.bodyHtml).toContain('/r/urn:tunako:acme:drive:file:f1');
    expect(msg.attachments).toHaveLength(0); // a link, not a copy
  });

  it('gives an external recipient a Drive external link', async () => {
    const id = await draftTo('alice', ['client@outside.example'], 'Pour le client');
    await t.post('alice', `/api/drafts/${id}/attachments`, { fileUrn: 'urn:tunako:acme:drive:file:f1' });
    const sent = await t.post('alice', `/api/drafts/${id}/send`);
    expect(sent.body.shared).toEqual([
      { fileUrn: 'urn:tunako:acme:drive:file:f1', address: 'client@outside.example', how: 'external-link' },
    ]);
    expect(t.drive.links.length).toBeGreaterThan(0);
  });

  it('warns, and still sends, when Drive forbids the external link', async () => {
    t.drive.refuseLinks = true;
    const id = await draftTo('alice', ['client2@outside.example'], 'Sans lien');
    await t.post('alice', `/api/drafts/${id}/attachments`, { fileUrn: 'urn:tunako:acme:drive:file:f1' });
    const sent = await t.post('alice', `/api/drafts/${id}/send`);
    expect(sent.status).toBe(200);
    expect(sent.body.shareWarnings).toEqual([
      { address: 'client2@outside.example', reason: 'external-links-forbidden' },
    ]);
    t.drive.refuseLinks = false;
  });

  it('sends a real copy when asked (MAIL-020), and a large file becomes a link on its own (MAIL-019)', async () => {
    const id = await draftTo('alice', [bob.address], 'Copie jointe');
    const a = await t.post('alice', `/api/drafts/${id}/attachments`, {
      fileUrn: 'urn:tunako:acme:drive:file:f1',
      mode: 'copy',
    });
    expect(a.body.mode).toBe('copy');
    const big = await t.post('alice', `/api/drafts/${id}/attachments`, {
      fileUrn: 'urn:tunako:acme:drive:file:big',
      mode: 'copy',
    });
    expect(big.body).toMatchObject({ mode: 'link', autoLinked: true });
    const sent = await t.post('alice', `/api/drafts/${id}/send`);
    expect(sent.body.shared.filter((s: any) => s.how === 'copy')).toHaveLength(1);
    await t.waitForMail(bob, 'Copie jointe');
    const thread =
      (await t.get('bob', `/api/mailboxes/${bob.id}/threads?q=Copie`)).body.items[0] ??
      (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items.find(
        (i: any) => i.subject === 'Copie jointe',
      );
    expect(thread.hasAttachment).toBe(true);
  });

  it('refuses a file the caller cannot view, an unknown one, and a bad URN', async () => {
    const id = await draftTo('alice', [bob.address], 'x');
    expect(
      (
        await t.post('alice', `/api/drafts/${id}/attachments`, {
          fileUrn: 'urn:tunako:acme:drive:file:secret',
        })
      ).status,
    ).toBe(403);
    expect(
      (await t.post('alice', `/api/drafts/${id}/attachments`, { fileUrn: 'urn:tunako:acme:drive:file:nope' }))
        .status,
    ).toBe(404);
    expect(
      (await t.post('alice', `/api/drafts/${id}/attachments`, { fileUrn: 'urn:tunako:acme:notes:page:p1' }))
        .status,
    ).toBe(400);
    expect(
      (await t.post('bob', `/api/drafts/${id}/attachments`, { fileUrn: 'urn:tunako:acme:drive:file:f1' }))
        .status,
    ).toBe(403); // not the author
  });
});

describe('what arrives is saved in Drive', () => {
  it('stores each attachment under Mail / <sender> when the message is opened, and keeps the link', async () => {
    await t.deliver(alice.address, {
      subject: 'Facture',
      from: 'compta@fournisseur.example',
      attachments: [{ name: 'facture.pdf', content: 'PDF-1.4 contenu de la facture' }],
    });
    await t.waitForMail(alice, 'Facture');
    const threads = await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Facture`);
    await waitFor(
      async () =>
        (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Facture`)).body.items.length > 0,
    );
    const id = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Facture`)).body.items[0].id;
    expect(threads.status).toBe(200);
    const msg = (await t.get('alice', `/api/threads/${id}`)).body.messages[0];
    expect(msg.attachments[0]).toMatchObject({
      name: 'facture.pdf',
      status: 'saved',
      fileUrn: expect.stringContaining(':drive:file:'),
    });
    const mail = [...t.drive.folders.values()].find((f) => f.name === 'Mail');
    const sender = [...t.drive.folders.values()].find((f) => f.name === 'compta@fournisseur.example');
    expect(mail?.parentId).toBe('space1');
    expect(sender?.parentId).toBe(mail?.id);
    expect(t.drive.uploads).toContainEqual({
      name: 'facture.pdf',
      folderId: sender?.id,
      size: expect.any(Number),
    });
    // Opened twice: saved once.
    await t.get('alice', `/api/threads/${id}`);
    expect(t.drive.uploads.filter((u) => u.name === 'facture.pdf')).toHaveLength(1);
  });

  it('shows saving when nobody could save it yet, and retries when Drive was down', async () => {
    t.drive.offline = true;
    await t.deliver(alice.address, {
      subject: 'Contrat',
      from: 'x@partner.example',
      attachments: [{ name: 'contrat.pdf', content: 'abc' }],
    });
    await t.waitForMail(alice, 'Contrat');
    await waitFor(
      async () =>
        (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Contrat`)).body.items.length > 0,
    );
    const id = (await t.get('alice', `/api/mailboxes/${alice.id}/threads?q=Contrat`)).body.items[0].id;
    const down = (await t.get('alice', `/api/threads/${id}`)).body.messages[0].attachments[0];
    expect(down.status).toBe('failed');
    expect(down.fileUrn).toBeNull();
    t.drive.offline = false;
    const back = (await t.get('alice', `/api/threads/${id}`)).body.messages[0].attachments[0];
    expect(back).toMatchObject({ status: 'saved', fileUrn: expect.stringContaining(':drive:file:') });
  });
});

describe('human-pace sending', () => {
  it('answers 429 with Retry-After for a burst, and lets the next one through after the interval', async () => {
    await setLimits({ minIntervalMs: 1500, perMinute: 100 });
    const a = await draftTo('bob', [alice.address], 'rafale 1');
    const b = await draftTo('bob', [alice.address], 'rafale 2');
    expect((await t.post('bob', `/api/drafts/${a}/send`)).status).toBe(200);
    const fast = await t.post('bob', `/api/drafts/${b}/send`);
    expect(fast.status).toBe(429);
    expect(Number(fast.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    await sleep(1600);
    expect((await t.post('bob', `/api/drafts/${b}/send`)).status).toBe(200);
  });

  it('suspends sending (not receiving) past the minute budget, tells the admins, and restores', async () => {
    await setLimits({ minIntervalMs: 0, perMinute: 3 });
    await t.db.query("DELETE FROM sent_log WHERE user_id = 'alice'");
    for (let i = 0; i < 3; i++)
      expect(
        (await t.post('alice', `/api/drafts/${await draftTo('alice', [bob.address], `lot ${i}`)}/send`))
          .status,
      ).toBe(200);
    const over = await t.post('alice', `/api/drafts/${await draftTo('alice', [bob.address], 'lot 4')}/send`);
    expect(over.status).toBe(403);
    expect(over.body.error).toBe('send-suspended');
    const list = await t.get('root', '/api/admin/send-suspensions');
    expect(list.body).toEqual([
      { userId: 'alice', since: expect.any(String), reason: '4 messages in 60 seconds, limit 3' },
    ]);
    expect((await t.get('root', '/api/admin/audit?type=send.suspended')).body.items).toHaveLength(1);
    // Still receives and reads.
    await t.deliver(alice.address, { subject: 'Toujours là' });
    await t.waitForMail(alice, 'Toujours là');
    expect((await t.get('alice', `/api/mailboxes/${alice.id}/threads`)).status).toBe(200);
    expect((await t.get('root', '/api/admin/mailboxes?q=alice')).body.items[0].state).toBe('send-suspended');
    expect((await t.get('bob', '/api/admin/send-suspensions')).status).toBe(403);
    expect((await t.del('root', '/api/admin/send-suspensions/alice')).status).toBe(204);
    expect((await t.del('root', '/api/admin/send-suspensions/alice')).status).toBe(404);
    expect(
      (await t.post('alice', `/api/drafts/${await draftTo('alice', [bob.address], 'lot 5')}/send`)).status,
    ).toBe(200);
  });

  it('has no daily limit and refuses to add one', async () => {
    const r = await t.put('root', '/api/admin/settings', {
      defaultQuotaBytes: 1,
      quotaAlertPercent: 90,
      sendLimits: { minIntervalMs: 0, perMinute: 5, perDay: 500 },
      maxAttachmentBytes: 1,
      departure: { redirectDays: 60, after: 'archive', autoReply: true },
    });
    expect(r.status).toBe(400);
  });
});

describe('transactional mail', () => {
  const svc = (body: Record<string, unknown>) => ({
    from: alice.address,
    to: [{ address: bob.address }],
    subject: 'Facture 2026-001',
    html: '<p>Ci-joint</p>',
    idempotencyKey: 'inv-1',
    ...body,
  });
  const call = async (token: string, method: string, path: string, body?: unknown) =>
    fetch(`${t.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  it('queues for a service account with mail:sender, sends at the pace, once per idempotency key', async () => {
    await setLimits({ minIntervalMs: 0, perMinute: 1000 });
    const tok = await t.token('invoicerr', { kind: 'service', app_roles: ['mail:sender'] });
    const q = await call(
      tok,
      'POST',
      '/api/transactional',
      svc({
        attachments: [{ fileUrn: 'urn:tunako:acme:drive:file:f1' }],
        source: { app: 'invoicerr', urn: 'urn:tunako:acme:invoicerr:invoice:i1' },
      }),
    );
    expect(q.status).toBe(202);
    expect(q.body).toMatchObject({ status: 'queued' });
    const again = await call(tok, 'POST', '/api/transactional', svc({}));
    expect(again.status).toBe(409);
    expect(again.body.id ?? again.body.message?.id).toBe(q.body.id);
    expect(
      (
        await call(
          tok,
          'POST',
          '/api/transactional',
          svc({ idempotencyKey: 'inv-2', subject: 'Facture 2026-002' }),
        )
      ).status,
    ).toBe(202);
    expect((await t.get('root', '/api/admin/queue')).body).toMatchObject({ waiting: 2 });

    const queue = t.app.get(Transactional);
    expect(await queue.drainOnce()).toBe(true);
    await t.waitForMail(bob, 'Facture 2026-001');
    // The queue keeps its pace: the second one goes when the pace allows.
    await waitFor(() => queue.drainOnce());
    await t.waitForMail(bob, 'Facture 2026-002');
    expect(await queue.drainOnce()).toBe(false);
    const status = await call(tok, 'GET', `/api/transactional/${q.body.id}`);
    expect(status.body).toMatchObject({ status: 'sent' });
    const sentFolder = (await t.get('alice', `/api/mailboxes/${alice.id}/folders`)).body.find(
      (f: any) => f.role === 'sent',
    );
    expect(
      (await t.get('alice', `/api/mailboxes/${alice.id}/threads?folderId=${sentFolder.id}&q=Facture`)).body
        .items.length,
    ).toBeGreaterThan(0);
    expect((await call(await t.token('someone'), 'GET', `/api/transactional/${q.body.id}`)).status).toBe(403);
  });

  it('reads the attachments as the sender when the service account may act for users in Drive', async () => {
    await setLimits({ minIntervalMs: 0, perMinute: 1000 });
    t.drive.readActAs.length = 0;
    const plain = await t.token('invoicerr', { kind: 'service', app_roles: ['mail:sender'] });
    expect(
      (
        await call(
          plain,
          'POST',
          '/api/transactional',
          svc({ idempotencyKey: 'att-1', attachments: [{ fileUrn: 'urn:tunako:acme:drive:file:f1' }] }),
        )
      ).status,
    ).toBe(202);
    const signer = await t.token('sign', { kind: 'service', app_roles: ['mail:sender', 'drive:act-as'] });
    expect(
      (
        await call(
          signer,
          'POST',
          '/api/transactional',
          svc({ idempotencyKey: 'att-2', attachments: [{ fileUrn: 'urn:tunako:acme:drive:file:f1' }] }),
        )
      ).status,
    ).toBe(202);
    // Without the role the service reads as itself; with it, as the person the mail is from (alice).
    expect(t.drive.readActAs).toEqual([undefined, 'alice']);
  });

  it('refuses a person, a service without the role, and an address of nobody', async () => {
    expect((await t.post('alice', '/api/transactional', svc({ idempotencyKey: 'k9' }))).status).toBe(403);
    expect(
      (
        await call(
          await t.token('svc2', { kind: 'service' }),
          'POST',
          '/api/transactional',
          svc({ idempotencyKey: 'k9' }),
        )
      ).status,
    ).toBe(403);
    const tok = await t.token('invoicerr', { kind: 'service', app_roles: ['mail:sender'] });
    expect(
      (
        await call(
          tok,
          'POST',
          '/api/transactional',
          svc({ idempotencyKey: 'k10', from: 'nobody@elsewhere.example' }),
        )
      ).status,
    ).toBe(403);
    expect(
      (await call(tok, 'POST', '/api/transactional', svc({ idempotencyKey: 'k11', to: [] }))).status,
    ).toBe(400);
    expect(
      (await call(tok, 'POST', '/api/transactional', svc({ idempotencyKey: 'k12', html: undefined }))).status,
    ).toBe(400);
  });
});
