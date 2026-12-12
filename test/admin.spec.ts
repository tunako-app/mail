import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DnsLookup } from '../src/domains.service';
import { Departures } from '../src/jobs/departures.service';
import { Jobs } from '../src/jobs/jobs';
import { Messages } from '../src/messages/messages.service';
import { sleep, startMail, type TestMail, waitFor } from './helpers';

let t: TestMail;
let alice: any;
let bob: any;
let carol: any;
let dave: any;
const team = 'team-ventes';

beforeAll(async () => {
  t = await startMail({ domains: ['pending.example'] });
  await t.enableDomain();
  await t.seedOrg(['alice', 'bob', 'carol', 'dave']);
  const teamUrn = `urn:tunako:acme:people:team:${team}`;
  await t.publish('app.tunako.people.team.created', teamUrn, {
    teamUrn,
    name: 'Ventes',
    parentUrn: null,
    leadId: null,
    refs: [],
  });
  alice = await t.hire('alice', 'Alice Martin', { teamUrn, teamUrns: [teamUrn] });
  bob = await t.hire('bob', 'Bob Durand', { teamUrn, teamUrns: [teamUrn], managerId: 'e-alice' });
  carol = await t.hire('carol', 'Carol Petit');
  dave = await t.hire('dave', 'Dave Roux');
});
afterAll(() => t.stop());

const _mail = async (from: string, to: string, subject: string) => {
  const d = await t.post(from, '/api/drafts', {});
  await t.put(from, `/api/drafts/${d.body.id}`, { to: [{ address: to }], subject, bodyHtml: '<p>x</p>' });
  expect((await t.post(from, `/api/drafts/${d.body.id}/send`)).status).toBe(200);
};

describe('only an admin', () => {
  it('reaches the admin screens', async () => {
    for (const path of [
      'settings',
      'domains',
      'mailboxes',
      'aliases',
      'send-suspensions',
      'queue',
      'quarantine',
      'sender-rules',
      'departures',
      'migrations',
      'audit',
    ])
      expect((await t.get('alice', `/api/admin/${path}`)).status, path).toBe(403);
    expect((await t.post('alice', '/api/admin/shared-mailboxes', {})).status).toBe(403);
  });
});

describe('domains and DNS', () => {
  it('turns mail on only for a domain ID has verified, and gives the records to publish', async () => {
    const list = (await t.get('root', '/api/admin/domains')).body;
    expect(list.find((d: any) => d.name === t.domain)).toMatchObject({
      mailEnabled: true,
      primary: true,
      mailboxCount: 4,
    });
    expect(list.find((d: any) => d.name === 'pending.example')).toMatchObject({
      mailEnabled: false,
      verified: true,
    });
    expect((await t.put('root', '/api/admin/domains/unknown.example', { mailEnabled: true })).status).toBe(
      400,
    );
    const dns = (await t.get('root', `/api/admin/domains/${t.domain}/dns`)).body;
    expect(dns.map((r: any) => r.kind).sort()).toEqual(['dkim', 'dkim', 'dmarc', 'spf']);
    expect(dns.find((r: any) => r.kind === 'spf').value).toContain('v=spf1');
    expect(dns.find((r: any) => r.kind === 'dkim').value).toContain('v=DKIM1');
    expect((await t.put('root', `/api/admin/domains/${t.domain}`, { mailEnabled: false })).status).toBe(409);
  });

  it('checks the records in DNS: valid, missing, weak, invalid', async () => {
    const records = (await t.get('root', `/api/admin/domains/${t.domain}/dns`)).body;
    const dns = t.app.get(DnsLookup);
    const spf = records.find((r: any) => r.kind === 'spf');
    const dmarc = records.find((r: any) => r.kind === 'dmarc');
    const dkim = records.find((r: any) => r.kind === 'dkim');
    dns.txt = async (name: string) =>
      name === spf.name
        ? [spf.value]
        : name === dmarc.name
          ? ['v=DMARC1; p=none']
          : name === dkim.name
            ? ['v=DKIM1; k=rsa; p=AAAA']
            : [];
    const checked = (await t.post('root', `/api/admin/domains/${t.domain}/dns`)).body;
    const state = (kind: string, name?: string) =>
      checked.find((r: any) => r.kind === kind && (!name || r.name === name));
    expect(state('spf').state).toBe('valid');
    expect(state('dmarc')).toMatchObject({
      state: 'weak',
      hint: 'la politique est none',
      found: 'v=DMARC1; p=none',
    });
    expect(state('dkim', dkim.name)).toMatchObject({ state: 'invalid' });
    expect(checked.filter((r: any) => r.kind === 'dkim' && r.name !== dkim.name)[0].state).toBe('missing');
    expect(checked.every((r: any) => r.checkedAt)).toBe(true);
  });
});

describe('mailboxes', () => {
  it('lists sizes and states with no content, sets a size of one box, falls back to the default', async () => {
    const list = (await t.get('root', '/api/admin/mailboxes')).body.items;
    expect(list).toHaveLength(4);
    expect(list[0]).toMatchObject({
      kind: 'personal',
      quotaBytes: 25 * 1024 ** 3,
      customQuota: false,
      state: 'ok',
    });
    expect(Object.keys(list[0])).not.toContain('subject');
    const small = await t.patch('root', `/api/admin/mailboxes/${bob.id}`, { quotaBytes: 5_000_000 });
    expect(small.body).toMatchObject({ quotaBytes: 5_000_000, customQuota: true });
    expect((await t.get('bob', '/api/mailboxes')).body[0].quotaBytes).toBe(5_000_000);
    expect(
      (await t.patch('root', `/api/admin/mailboxes/${bob.id}`, { quotaBytes: null })).body,
    ).toMatchObject({ customQuota: false, quotaBytes: 25 * 1024 ** 3 });
    expect((await t.patch('root', `/api/admin/mailboxes/${bob.id}`, { quotaBytes: -3 })).status).toBe(400);
  });

  it('changing the default size follows every box without one of its own', async () => {
    const s = (await t.get('root', '/api/admin/settings')).body;
    await t.patch('root', `/api/admin/mailboxes/${alice.id}`, { quotaBytes: 40 * 1024 ** 3 });
    await t.put('root', '/api/admin/settings', { ...s, defaultQuotaBytes: 30 * 1024 ** 3 });
    const list = (await t.get('root', '/api/admin/mailboxes')).body.items;
    expect(list.find((m: any) => m.userId === 'bob').quotaBytes).toBe(30 * 1024 ** 3);
    expect(list.find((m: any) => m.userId === 'alice').quotaBytes).toBe(40 * 1024 ** 3);
    expect(
      await t.sw
        .one<any>(['x:Account/get', { ids: [bob.stalwart_id], properties: ['quotas'] }])
        .then((r) => r.list[0].quotas.maxDiskQuota),
    ).toBe(30 * 1024 ** 3);
    expect((await t.get('root', '/api/admin/audit?type=settings.changed')).body.items.length).toBeGreaterThan(
      0,
    );
  });

  it('tells a box that nears its limit, once, and never deletes anything', async () => {
    await t.patch('root', `/api/admin/mailboxes/${dave.id}`, { quotaBytes: 20_000 });
    await t.put('root', '/api/admin/settings', {
      ...(await t.get('root', '/api/admin/settings')).body,
      quotaAlertPercent: 50,
    });
    await t.deliver(dave.address, { subject: 'Un message', text: 'x'.repeat(9500) });
    await t.waitForMail(dave, 'Un message');
    const near = (await t.get('root', '/api/admin/mailboxes?nearFull=true')).body.items;
    expect(near.map((m: any) => m.userId)).toContain('dave');
    const jobs = t.app.get(Jobs);
    expect(await jobs.quotaAlerts()).toBe(1);
    expect(await jobs.quotaAlerts()).toBe(0);
    const inbox = (await t.get('dave', `/api/mailboxes/${dave.id}/threads?q=pleine`)).body.items;
    expect(
      inbox.length +
        (await t.get('dave', `/api/mailboxes/${dave.id}/threads`)).body.items.filter((i: any) =>
          i.subject.includes('pleine'),
        ).length,
    ).toBeGreaterThan(0);
    await t.patch('root', `/api/admin/mailboxes/${dave.id}`, { quotaBytes: null });
  });

  it('makes a mailbox by hand (idempotent per user) and republishes provisioned', async () => {
    const before = (await t.outbox('app.tunako.mail.mailbox.provisioned')).length;
    const again = await t.post('root', '/api/admin/mailboxes', { userId: 'carol' });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(carol.id);
    expect((await t.outbox('app.tunako.mail.mailbox.provisioned')).length).toBe(before + 1);
    expect(
      (await t.post('root', '/api/admin/mailboxes', { userId: 'frank', localPart: 'frank.nouveau' })).body
        .address,
    ).toBe(`frank.nouveau@${t.domain}`);
    expect(
      (await t.post('root', '/api/admin/mailboxes', { userId: 'erin', localPart: 'frank.nouveau' })).status,
    ).toBe(409);
    expect(
      (await t.post('root', '/api/admin/mailboxes', { userId: 'erin', domain: 'pending.example' })).status,
    ).toBe(400);
    expect((await t.post('root', '/api/admin/mailboxes', {})).status).toBe(400);
  });
});

describe('aliases and lists', () => {
  it('an alias delivers to a mailbox and the person can send from it; it is announced to ID', async () => {
    const r = await t.post('root', '/api/admin/aliases', {
      address: `contact@${t.domain}`,
      kind: 'alias',
      targetMailboxIds: [alice.id],
    });
    expect(r.status).toBe(201);
    expect(
      (
        await t.post('root', '/api/admin/aliases', {
          address: `contact@${t.domain}`,
          kind: 'alias',
          targetMailboxIds: [bob.id],
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await t.post('root', '/api/admin/aliases', {
          address: `alice.martin@${t.domain}`,
          kind: 'alias',
          targetMailboxIds: [bob.id],
        })
      ).status,
    ).toBe(409);
    expect(await t.deliverUntil(`contact@${t.domain}`, alice, "Par l'alias")).toBeTruthy();
    expect((await t.get('alice', '/api/identities')).body.map((i: any) => i.address)).toEqual([
      alice.address,
      `contact@${t.domain}`,
    ]);
    const last = (await t.outbox('app.tunako.mail.mailbox.provisioned')).pop();
    expect(last?.data).toMatchObject({ address: alice.address, aliases: [`contact@${t.domain}`] });
    expect((await t.del('root', `/api/admin/aliases/${r.body.id}`)).status).toBe(204);
    expect((await t.get('alice', '/api/identities')).body).toHaveLength(1);
  });

  it('a list follows its team: arrivals and departures change who receives', async () => {
    const list = await t.post('root', '/api/admin/aliases', {
      address: `ventes@${t.domain}`,
      kind: 'list',
      teamId: team,
    });
    expect(list.status).toBe(201);
    expect(list.body.memberCount).toBe(2);
    const subject = await t.deliverUntil(`ventes@${t.domain}`, alice, 'Pour toute la liste');
    expect(subject).toBeTruthy();
    await t.waitForMail(bob, subject as string);
    expect((await t.get('carol', `/api/mailboxes/${carol.id}/threads?q=liste`)).body.items).toHaveLength(0);
    const teamUrn = `urn:tunako:acme:people:team:${team}`;
    await t.publish('app.tunako.people.employee.team.changed', 'urn:tunako:acme:people:employee:e-carol', {
      employeeUrn: 'urn:tunako:acme:people:employee:e-carol',
      userId: 'carol',
      teamUrns: [teamUrn],
      previousTeamUrns: [],
      jobTitle: 'Conseillère',
      refs: [],
    });
    await t.drained();
    expect(
      (await t.get('root', '/api/admin/aliases')).body.find((a: any) => a.address === `ventes@${t.domain}`)
        .memberCount,
    ).toBe(3);
    expect(await t.deliverUntil(`ventes@${t.domain}`, carol, 'Seconde annonce')).toBeTruthy();
    expect(
      (
        await t.put('root', `/api/admin/aliases/${list.body.id}`, {
          address: `ventes@${t.domain}`,
          kind: 'list',
          memberUserIds: ['alice'],
        })
      ).body.memberCount,
    ).toBe(1);
  });
});

describe('what the filter holds back', () => {
  it('shows the junk of every mailbox to an admin without the body, releases or deletes, refuses a virus', async () => {
    const junk = await t.sw
      .one<any>(['Mailbox/get', { accountId: bob.stalwart_id, properties: ['role'] }])
      .then((r) => r.list.find((m: any) => m.role === 'junk').id);
    const store = (await import('../src/messages/mail-store')).MailStore;
    const s = t.app.get(store);
    const ham = await s.importRaw(
      bob.stalwart_id,
      junk,
      Buffer.from(
        `From: phish@evil.example\r\nTo: ${bob.address}\r\nSubject: Votre compte est bloqué\r\nMessage-ID: <q1@evil.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\ncliquez ici\r\n`,
      ),
      { $junk: true },
    );
    const vir = await s.importRaw(
      bob.stalwart_id,
      junk,
      Buffer.from(
        `From: v@evil.example\r\nTo: ${bob.address}\r\nSubject: Facture.exe\r\nMessage-ID: <q2@evil.example>\r\nDate: ${new Date().toUTCString()}\r\n\r\nx\r\n`,
      ),
      { $junk: true, $virus: true },
    );
    expect(ham && vir).toBeTruthy();
    const q = (await t.get('root', '/api/admin/quarantine')).body.items;
    const phish = q.find((i: any) => i.subject === 'Votre compte est bloqué');
    expect(phish).toMatchObject({ sender: 'phish@evil.example', recipient: bob.address, reason: 'spam' });
    expect(JSON.stringify(q)).not.toContain('cliquez');
    const virus = q.find((i: any) => i.subject === 'Facture.exe');
    expect(virus.reason).toBe('virus');
    expect((await t.post('root', `/api/admin/quarantine/${virus.id}/release`)).status).toBe(409);
    expect((await t.post('root', `/api/admin/quarantine/${phish.id}/release`)).status).toBe(204);
    expect(
      (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items.map((i: any) => i.subject),
    ).toContain('Votre compte est bloqué');
    expect((await t.del('root', `/api/admin/quarantine/${virus.id}`)).status).toBe(204);
    expect((await t.get('root', '/api/admin/audit?type=quarantine.released')).body.items).toHaveLength(1);
  });

  it('keeps allowed and blocked senders, and the server sends a blocked sender to Junk', async () => {
    const r = await t.put('root', '/api/admin/sender-rules', {
      allow: ['ami@partenaire.example'],
      block: ['spam@pourri.example'],
    });
    expect(r.body).toEqual({ allow: ['ami@partenaire.example'], block: ['spam@pourri.example'] });
    expect((await t.get('root', '/api/admin/sender-rules')).body.block).toEqual(['spam@pourri.example']);
    expect((await t.put('root', '/api/admin/sender-rules', { allow: 'x', block: [] })).status).toBe(400);
    const junk = (await t.get('alice', `/api/mailboxes/${alice.id}/folders`)).body.find(
      (f: any) => f.role === 'junk',
    );
    let inJunk = false;
    for (let i = 0; i < 6 && !inJunk; i++) {
      await t.deliver(alice.address, { subject: `Offre incroyable ${i}`, from: 'spam@pourri.example' });
      await t.waitForMail(alice, `Offre incroyable ${i}`, 4000).catch(() => undefined);
      inJunk = (
        await t.get('alice', `/api/mailboxes/${alice.id}/threads?folderId=${junk.id}`)
      ).body.items.some((x: any) => x.subject.startsWith('Offre incroyable'));
      if (!inJunk) await sleep(1500);
    }
    expect(inJunk).toBe(true);
    await t.put('root', '/api/admin/sender-rules', { allow: [], block: [] });
  });

  it('empties the trash after 30 days and the junk folder too', async () => {
    const d = await t.post('alice', '/api/drafts', {});
    await t.put('alice', `/api/drafts/${d.body.id}`, {
      to: [{ address: bob.address }],
      subject: 'À jeter',
      bodyHtml: '<p>x</p>',
    });
    await t.post('alice', `/api/drafts/${d.body.id}/send`);
    await t.waitForMail(bob, 'À jeter');
    const item = (await t.get('bob', `/api/mailboxes/${bob.id}/threads`)).body.items.find(
      (i: any) => i.subject === 'À jeter',
    );
    await t.post('bob', '/api/thread-actions', { threadIds: [item.id], action: 'trash' });
    const messages = t.app.get(Messages);
    expect(await messages.purgeTrash(new Date())).toBe(0);
    expect(await messages.purgeTrash(new Date(Date.now() + 31 * 86_400_000))).toBeGreaterThan(0);
    expect(
      (await t.post('bob', '/api/thread-actions', { threadIds: [item.id], action: 'delete' })).body.changed,
    ).toBe(0);
  });
});

describe('departures', () => {
  it('redirects to the manager with an auto-reply, then archives the mailbox in Drive and removes it', async () => {
    const s = (await t.get('root', '/api/admin/settings')).body;
    await t.put('root', '/api/admin/settings', {
      ...s,
      departure: { redirectDays: 60, after: 'archive', autoReply: true },
    });
    process.env.MAIL_SERVICE_TOKEN = 'svc-token';
    const urn = 'urn:tunako:acme:people:employee:e-bob';
    await t.publish('app.tunako.people.employee.left', urn, {
      employeeUrn: urn,
      userId: 'bob',
      endDate: '2026-12-10',
      immediate: false,
      successors: {},
      refs: [],
    });
    await t.drained();
    const dep = (await t.get('root', '/api/admin/departures')).body;
    expect(dep).toEqual([
      {
        userId: 'bob',
        mailboxId: bob.id,
        departedOn: '2026-12-10',
        redirectTo: 'alice',
        redirectUntil: '2027-02-08',
        then: 'archive',
        state: 'redirecting',
        archiveFileUrn: null,
      },
    ]);
    expect(
      (await t.outbox('app.tunako.mail.lifecycle.reported')).find((e) => e.data.phase === 'departure')?.data
        .urns.mailbox,
    ).toContain(bob.id);
    const departures = t.app.get(Departures);
    await departures.tick('2026-12-12');
    expect(await t.deliverUntil(bob.address, alice, 'Pour Bob')).toBeTruthy();
    expect((await t.get('root', '/api/admin/mailboxes?q=bob')).body.items[0].state).toBe('departed');
    await departures.tick('2027-02-09');
    const done = (await t.get('root', '/api/admin/departures')).body[0];
    expect(done).toMatchObject({
      state: 'archived',
      archiveFileUrn: expect.stringContaining(':drive:file:'),
    });
    expect(t.drive.uploads.some((u) => u.name === `${bob.address}.mbox`)).toBe(true);
    expect((await t.get('root', '/api/admin/mailboxes?q=bob')).body.items).toHaveLength(0);
    expect((await t.outbox('app.tunako.mail.mailbox.deleted')).map((e) => e.subject)).toContain(
      `urn:tunako:acme:mail:mailbox:${bob.id}`,
    );
    delete process.env.MAIL_SERVICE_TOKEN;
  });
});

describe('exports', () => {
  it("writes one mbox, ics or vcf file to the admin's Drive with a 7 day link, and journals it", async () => {
    const run = async (body: unknown) => {
      const r = await t.post('root', '/api/admin/exports', body);
      expect(r.status).toBe(202);
      await waitFor(
        async () => (await t.get('root', `/api/admin/exports/${r.body.id}`)).body.status !== 'running',
      );
      return (await t.get('root', `/api/admin/exports/${r.body.id}`)).body;
    };
    const mbox = await run({ format: 'mbox', scope: { mailboxId: alice.id } });
    expect(mbox).toMatchObject({
      format: 'mbox',
      status: 'done',
      fileUrn: expect.stringContaining(':drive:file:'),
    });
    expect(new Date(mbox.linkExpiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 86_400_000);
    expect(t.drive.uploads.some((u) => u.name.endsWith('.mbox') && u.size > 100)).toBe(true);
    expect((await run({ format: 'ics', scope: { all: true } })).status).toBe('done');
    expect((await run({ format: 'vcf', scope: { userId: 'alice' } })).status).toBe('done');
    expect((await t.post('root', '/api/admin/exports', { format: 'mbox', scope: {} })).status).toBe(400);
    expect(
      (await t.post('root', '/api/admin/exports', { format: 'mbox', scope: { all: true, userId: 'a' } }))
        .status,
    ).toBe(400);
    expect((await t.post('root', '/api/admin/exports', { format: 'zip', scope: { all: true } })).status).toBe(
      400,
    );
    const audit = (await t.get('root', '/api/admin/audit?type=export.started')).body.items;
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({ actorId: 'root', detail: { scope: expect.anything() } });
    expect((await t.get('root', '/api/admin/exports/00000000-0000-0000-0000-000000000000')).status).toBe(404);
  });
});
