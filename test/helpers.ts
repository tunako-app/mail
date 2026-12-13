import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import type { AppId } from '@tunako/contracts';
import {
  buildEvent,
  Db,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { MailCards } from '../src/cards';
import { Clock } from '../src/clock';
import { INBOUND_DURABLE } from '../src/consumers';
import { MailModule } from '../src/mail.module';
import { Stalwart } from '../src/stalwart/stalwart';

// Real PostgreSQL, NATS JetStream, OpenFGA (the platform stack) and a real Stalwart (`compose.dev.yaml`,
// then `npm run dev:stalwart`). A test owns what it creates: a database, a stream, an OpenFGA store, and a mail
// domain of its own with its accounts, all thrown away at the end. Drive and ID are small fakes in this file.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = [
  process.env.PLATFORM_DIR,
  join(__dirname, '../../platform'),
  join(__dirname, '../platform'),
].find((d): d is string => !!d && existsSync(join(d, 'stack/openfga/model.json')));
if (!PLATFORM)
  throw new Error('the platform checkout (stack/openfga/model.json) was not found: set PLATFORM_DIR');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

// The development Stalwart's administrator: from the environment, or from the .env.dev `npm run dev:env` made.
if (!process.env.STALWART_ADMIN_PASSWORD) {
  const file = join(__dirname, '..', '.env.dev');
  if (existsSync(file))
    process.env.STALWART_ADMIN_PASSWORD = /STALWART_ADMIN_PASSWORD=(.*)/.exec(
      readFileSync(file, 'utf8'),
    )?.[1];
}

export const ALL_APPS: AppId[] = [
  'id',
  'home',
  'people',
  'drive',
  'mail',
  'chat',
  'notes',
  'tasks',
  'expenses',
  'crm',
  'sign',
  'vault',
  'devices',
];

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type TestMail = Awaited<ReturnType<typeof startMail>>;
export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

/** A Drive that knows a few files and records what Mail asked of it. */
export class FakeDrive {
  files = new Map<
    string,
    { id: string; urn: string; name: string; size: number; mimeType: string; bytes: Buffer }
  >();
  shares: Array<{ file: string; userId: string }> = [];
  links: string[] = [];
  uploads: Array<{ name: string; folderId: string; size: number }> = [];
  folders = new Map<string, { id: string; urn: string; name: string; parentId: string }>();
  /** The `X-Tunako-Act-As` of each read of a file (undefined when the call carried none). */
  readActAs: Array<string | undefined> = [];
  /** Files this fake refuses to a caller (403). */
  forbid = new Set<string>();
  refuseLinks = false;
  /** Drops every connection: Drive is down. */
  offline = false;
  readonly server: Server;
  url = '';

  constructor(org: string) {
    this.server = createServer(async (req, res) => {
      if (this.offline) return void req.socket.destroy();
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url ?? '/', 'http://x');
      const send = (code: number, body?: unknown) => {
        res.statusCode = code;
        if (body !== undefined) {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(body));
        } else res.end();
      };
      const m = (re: RegExp) => re.exec(u.pathname);
      let x: RegExpExecArray | null;
      if ((x = m(/^\/api\/files\/([^/]+)$/)) && req.method === 'GET') {
        const f = this.files.get(x[1]);
        this.readActAs.push(req.headers['x-tunako-act-as'] as string | undefined);
        if (this.forbid.has(x[1])) return send(403);
        return f ? send(200, { ...f, bytes: undefined }) : send(404);
      }
      if ((x = m(/^\/api\/files\/([^/]+)\/download$/)))
        return this.files.get(x[1]) ? res.end(this.files.get(x[1])?.bytes) : send(404);
      if ((x = m(/^\/api\/files\/([^/]+)\/shares$/)) && req.method === 'POST') {
        this.shares.push({ file: x[1], userId: JSON.parse(raw.toString()).userId });
        return send(204);
      }
      if ((x = m(/^\/api\/files\/([^/]+)\/links$/)) && req.method === 'POST') {
        if (this.refuseLinks) return send(403);
        const url = `${this.url}/public/${x[1]}-${randomBytes(4).toString('hex')}`;
        this.links.push(url);
        return send(201, { id: 'l1', url });
      }
      if (u.pathname === '/api/spaces')
        return send(200, [
          { id: 'space1', urn: `urn:tunako:${org}:drive:folder:space1`, spaceKind: 'personal' },
        ]);
      if (u.pathname === '/api/folders' && req.method === 'GET') {
        const parent = u.searchParams.get('parentId');
        return send(
          200,
          [...this.folders.values()].filter((f) => f.parentId === parent),
        );
      }
      if (u.pathname === '/api/folders' && req.method === 'POST') {
        const b = JSON.parse(raw.toString());
        const id = `fo${this.folders.size + 1}`;
        const f = { id, urn: `urn:tunako:${org}:drive:folder:${id}`, name: b.name, parentId: b.parentId };
        this.folders.set(id, f);
        return send(201, f);
      }
      if (u.pathname === '/api/files/upload' && req.method === 'POST') {
        const text = raw.toString('latin1');
        const name = /filename="([^"]*)"/.exec(text)?.[1] ?? 'file';
        const folderId = /name="folderId"\r\n\r\n([^\r]*)/.exec(text)?.[1] ?? '';
        const body = text.slice(text.indexOf('\r\n\r\n') + 4);
        const id = `up${this.uploads.length + 1}`;
        this.uploads.push({ name, folderId, size: body.length });
        const f = {
          id,
          urn: `urn:tunako:${org}:drive:file:${id}`,
          name,
          size: body.length,
          mimeType: 'application/octet-stream',
          bytes: Buffer.from(''),
        };
        this.files.set(id, f);
        return send(201, { ...f, bytes: undefined });
      }
      return send(404);
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  add(id: string, name: string, size: number, org: string) {
    const f = {
      id,
      urn: `urn:tunako:${org}:drive:file:${id}`,
      name,
      size,
      mimeType: 'application/pdf',
      bytes: Buffer.alloc(Math.min(size, 2000), 'x'),
    };
    this.files.set(id, f);
    return f;
  }
}

/** A Chat that makes rooms: remembers the event each room is for. */
export class FakeChat {
  calls: Array<{ id: string; eventUrn: string; auth: string }> = [];
  readonly server: Server;
  url = '';

  constructor(org: string) {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const send = (code: number, body: unknown) => {
        res.statusCode = code;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/calls' && req.method === 'POST') {
        const b = JSON.parse(Buffer.concat(chunks).toString());
        const id = `call${this.calls.length + 1}`;
        this.calls.push({ id, eventUrn: b.eventUrn, auth: req.headers.authorization ?? '' });
        return send(201, { id, urn: `urn:tunako:${org}:chat:call:${id}` });
      }
      const m = /^\/api\/calls\/([^/]+)\/guest-link$/.exec(req.url ?? '');
      if (m && req.method === 'POST')
        return send(201, {
          url: `${this.url}/call/tok-${m[1]}`,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        });
      return send(404, {});
    });
  }

  async listen(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
}

export async function startMail(opts: { apps?: AppId[]; domains?: string[] } = {}) {
  const id = randomBytes(4).toString('hex');
  const dbName = `mail_test_${id}`;
  const storeName = `mail-test-${id}`;
  const domain = `m${id}.test`;
  process.env.MAIL_JOBS = 'off';

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const fgaAdmin = new OpenFgaClient({ apiUrl: FGA_URL });
  const storeId = (await fgaAdmin.createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  // Tunako ID stand-in: a JWKS endpoint, the domains it owns, and a key to sign tokens with.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alias: 'RS256', alg: 'RS256', use: 'sig' };
  const idDomains = [domain, ...(opts.domains ?? [])].map((name) => ({ id: name, name, status: 'verified' }));
  const idServer: Server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url?.startsWith('/api/domains') ? idDomains : { keys: [jwk] }));
  });
  await new Promise<void>((r) => idServer.listen(0, '127.0.0.1', r));
  const idUrl = `http://127.0.0.1:${(idServer.address() as AddressInfo).port}`;
  const drive = new FakeDrive('acme');
  await drive.listen();
  const chat = new FakeChat('acme');
  await chat.listen();
  process.env.APP_URL_CHAT = chat.url;
  process.env.APP_URL_ID = idUrl;
  process.env.APP_URL_DRIVE = drive.url;

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'mail',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: MailCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `${idUrl}/jwks`,
          oidcIssuer: idUrl,
          relay: false,
          enabledApps: opts.apps ?? ALL_APPS,
        },
      }),
      MailModule,
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: ['config.json'] });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const db = app.get(Db);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const clock = app.get(Clock);
  const sw = app.get(Stalwart);

  const token = (userId: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ name: userId, org: cfg.org, ...claims })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(cfg.oidcIssuer)
      .setAudience(cfg.oidcResource)
      .setSubject(userId)
      .setExpirationTime('10m')
      .sign(privateKey);

  async function call(
    user: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply> {
    const h: Record<string, string> = { ...headers };
    if (user) h.Authorization = `Bearer ${await token(user)}`;
    let payload: string | undefined;
    if (typeof body === 'string') payload = body;
    else if (body !== undefined) {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const text = await res.text();
    const isJson = (res.headers.get('content-type') ?? '').includes('json');
    return { status: res.status, body: isJson && text ? JSON.parse(text) : text, headers: res.headers };
  }

  const org = `organization:${cfg.org}`;
  const t = {
    app,
    url,
    cfg,
    db,
    nats,
    fga,
    clock,
    sw,
    token,
    call,
    org,
    domain,
    drive,
    chat,
    idUrl,
    get: (user: string | null, path: string) => call(user, 'GET', path),
    post: (user: string | null, path: string, body?: unknown) => call(user, 'POST', path, body ?? {}),
    patch: (user: string | null, path: string, body: unknown) => call(user, 'PATCH', path, body),
    put: (user: string | null, path: string, body: unknown) => call(user, 'PUT', path, body),
    del: (user: string | null, path: string) => call(user, 'DELETE', path),
    grant: (tuples: Tuple[]) => fga.write(tuples),
    /** Members of the organization, plus admins, as the shared stack would have them. */
    async seedOrg(members: string[], roles: { admin?: string[] } = {}) {
      const tuples: Tuple[] = members.map((u) => ({ user: `user:${u}`, relation: 'member', object: org }));
      for (const [role, users] of Object.entries(roles))
        for (const u of users ?? []) tuples.push({ user: `user:${u}`, relation: role, object: org });
      await fga.write(tuples);
    },
    /** The events this app stored in its outbox, oldest first. */
    async outbox(
      type?: string,
    ): Promise<Array<{ type: string; subject: string; data: any; actor: string; id: string }>> {
      const { rows } = await db.query<{ envelope: any }>('SELECT envelope FROM outbox ORDER BY seq');
      return rows
        .map((r) => ({
          type: r.envelope.type,
          subject: r.envelope.subject,
          data: r.envelope.data,
          actor: r.envelope.tunakoactor,
          id: r.envelope.id,
        }))
        .filter((e) => !type || e.type === type);
    },
    /** What another app publishes: straight into the stream, where the consumer reads it. */
    async publish(type: EventType, subject: string, data: unknown, actor = 'system') {
      const event = buildEvent({
        org: cfg.org,
        app: type.split('.')[2],
        type,
        subject,
        actor,
        data: data as never,
      });
      const { js } = await nats.ready();
      await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      return event;
    },
    async drained() {
      const { jsm } = await nats.ready();
      const last = (await jsm.streams.info(cfg.natsStream)).state.last_seq;
      await waitFor(async () => {
        const i = await jsm.consumers.info(cfg.natsStream, INBOUND_DURABLE);
        return i.num_pending === 0 && i.num_ack_pending === 0 && i.delivered.stream_seq >= last;
      });
    },
    /** Turns mail on for the test domain, as an admin would. */
    async enableDomain() {
      const r = await call('root', 'PUT', `/api/admin/domains/${domain}`, {
        mailEnabled: true,
        primary: true,
      });
      if (r.status !== 200) throw new Error(`enable domain: ${r.status} ${JSON.stringify(r.body)}`);
    },
    /** An arrival followed by the ID account, as People and ID do it. Returns the mailbox. */
    async hire(userId: string, name: string, extra: Record<string, unknown> = {}) {
      const employeeUrn = `urn:tunako:acme:people:employee:e-${userId}`;
      await t.publish('app.tunako.people.employee.joined', employeeUrn, {
        employeeUrn,
        userId: null,
        name,
        jobTitle: 'Conseiller',
        teamUrn: null,
        managerId: null,
        startDate: '2026-12-01',
        email: null,
        type: 'employee',
        refs: [],
        ...extra,
      });
      await t.publish('app.tunako.id.user.created', `urn:tunako:acme:id:user:${userId}`, {
        userUrn: `urn:tunako:acme:id:user:${userId}`,
        userId,
        name,
        email: `${userId}@example.com`,
        kind: 'person',
        status: 'active',
        employeeUrn,
        refs: [],
      });
      await t.drained();
      await waitFor(
        async () => (await db.query('SELECT 1 FROM mailboxes WHERE user_id = $1', [userId])).rowCount === 1,
      );
      const { rows } = await db.query<any>('SELECT * FROM mailboxes WHERE user_id = $1', [userId]);
      await waitFor(async () => fga.check(`user:${userId}`, 'viewer', `mailbox:${rows[0].id}`));
      return rows[0];
    },
    /** Mail arriving from outside: one SMTP conversation with Stalwart's own port. */
    deliver: (
      to: string,
      msg: {
        from?: string;
        subject: string;
        text?: string;
        html?: string;
        attachments?: Array<{ name: string; content: string; type?: string }>;
      },
    ) => smtp(to, msg),
    /**
     * Delivers again until the mailbox gets one: the mail server caches a list's recipients and a mailbox's Sieve
     * script for a few seconds, so mail that arrives right after a change may still be handled the old way.
     */
    async deliverUntil(to: string, box: { stalwart_id: string }, subject: string) {
      for (let i = 0; i < 6; i++) {
        await smtp(to, { subject: `${subject} ${i}` });
        if (
          await t.waitForMail(box, `${subject} ${i}`, 4000).then(
            () => true,
            () => false,
          )
        )
          return `${subject} ${i}`;
      }
      return null;
    },
    /** A message read back from a mailbox (by the account of the mail server). */
    async waitForMail(box: { stalwart_id: string }, subject: string, ms = 15_000) {
      // Reads the subjects themselves: the full-text index is filled a moment after delivery, and slower under load.
      let found: string[] = [];
      await waitFor(async () => {
        const r = await sw.call([
          ['Email/query', { accountId: box.stalwart_id }, 'q'],
          [
            'Email/get',
            {
              accountId: box.stalwart_id,
              '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
              properties: ['subject'],
            },
            'g',
          ],
        ]);
        found = (r[1][1].list as Array<{ id: string; subject: string }>)
          .filter((e) => e.subject === subject)
          .map((e) => e.id);
        return found.length > 0;
      }, ms);
      return found;
    },
    async stop() {
      const { rows } = await db
        .query<{ stalwart_id: string }>('SELECT stalwart_id FROM mailboxes')
        .catch(() => ({ rows: [] }));
      await app.close();
      for (const r of rows) await sw.deleteAccount(r.stalwart_id).catch(() => undefined);
      const lists = await sw
        .one<{ list: Array<{ id: string; domainId: string }> }>([
          'x:MailingList/get',
          { ids: null, properties: ['domainId'] },
        ])
        .catch(() => ({ list: [] as Array<{ id: string; domainId: string }> }));
      const dom = await sw.domain(domain);
      for (const l of lists.list.filter((x) => x.domainId === dom?.id))
        await sw.deleteList(l.id).catch(() => undefined);
      await sw.deleteDomain(domain).catch(() => undefined);
      await new Promise((r) => idServer.close(r));
      await new Promise((r) => drive.server.close(r));
      await new Promise((r) => chat.server.close(r));
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
  await t.seedOrg(['root'], { admin: ['root'] });
  return t;
}

/** One SMTP conversation with the development Stalwart (port 5125): how a message from outside arrives. */
function smtp(
  to: string,
  msg: {
    from?: string;
    subject: string;
    text?: string;
    html?: string;
    attachments?: Array<{ name: string; content: string; type?: string }>;
  },
): Promise<void> {
  const from = msg.from ?? 'outsider@elsewhere.example';
  const boundary = `b${randomBytes(6).toString('hex')}`;
  const alt = `a${randomBytes(6).toString('hex')}`;
  const parts: string[] = [];
  parts.push(
    `--${boundary}\r\nContent-Type: multipart/alternative; boundary="${alt}"\r\n\r\n--${alt}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${msg.text ?? 'Bonjour'}\r\n` +
      (msg.html ? `--${alt}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${msg.html}\r\n` : '') +
      `--${alt}--\r\n`,
  );
  for (const a of msg.attachments ?? [])
    parts.push(
      `--${boundary}\r\nContent-Type: ${a.type ?? 'application/pdf'}; name="${a.name}"\r\nContent-Disposition: attachment; filename="${a.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(a.content).toString('base64')}\r\n`,
    );
  const data = `From: <${from}>\r\nTo: <${to}>\r\nSubject: ${msg.subject}\r\nMessage-ID: <${randomBytes(8).toString('hex')}@elsewhere.example>\r\nDate: ${new Date().toUTCString()}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts.join('')}--${boundary}--\r\n`;
  const script = [
    `EHLO test.example`,
    `MAIL FROM:<${from}>`,
    `RCPT TO:<${to}>`,
    `DATA`,
    `${data}\r\n.`,
    `QUIT`,
  ];
  return new Promise((resolve, reject) => {
    const sock = createConnection({
      host: '127.0.0.1',
      port: Number(process.env.STALWART_SMTP_PORT ?? 5125),
    });
    let i = -1;
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      if (!buf.endsWith('\n')) return;
      const lines = buf.trim().split('\r\n');
      const last = lines[lines.length - 1];
      buf = '';
      if (/^\d{3}-/.test(last)) return; // a multi-line answer is not finished
      const code = Number(last.slice(0, 3));
      if (code >= 400) {
        sock.destroy();
        return reject(new Error(`SMTP refused: ${last}`));
      }
      i++;
      if (i < script.length) sock.write(`${script[i]}\r\n`);
      else sock.end();
    });
    sock.on('error', reject);
    sock.on('close', () => resolve());
  });
}
