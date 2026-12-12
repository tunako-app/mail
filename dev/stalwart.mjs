// `npm run dev:stalwart`: sets a fresh development Stalwart up once (hostname, default domain, the internal
// directory) through its bootstrap API, then restarts the container so it serves mail. A server that is
// already set up is left alone, so running it twice changes nothing.
import { execFileSync } from 'node:child_process';
import { ensureDevEnv } from './env.mjs';

const url = process.env.STALWART_URL ?? `http://127.0.0.1:${process.env.STALWART_HTTP_PORT ?? 5190}`;
const domain = process.env.MAIL_PRIMARY_DOMAIN ?? 'tunako.test';
const password = ensureDevEnv().STALWART_ADMIN_PASSWORD;
const auth = `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;

async function jmap(methodCalls) {
  const res = await fetch(`${url}/jmap/`, {
    method: 'POST',
    headers: { Authorization: auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'], methodCalls }),
  });
  return res.json();
}

async function waitUp() {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${url}/healthz/live`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Stalwart does not answer on ${url}`);
}

// The tests deliver mail from made-up senders over a plain SMTP session. With the spam filter on and its rules
// downloaded (a machine with Internet, a CI runner) such mail fails SPF and DKIM and lands in Junk; a machine
// with no Internet has no rules and so no verdict, which is why this only showed up in CI. A development server
// has no use for the filter, and the blocked-sender lists Mail manages are Sieve, not the filter.
async function noSpamFilter() {
  const [[, r]] = (await jmap([['x:SpamSettings/set', { update: { singleton: { enable: false } } }, 'a']]))
    .methodResponses;
  if (!r.updated) throw new Error(`could not switch the spam filter off: ${JSON.stringify(r)}`);
  // The filter reads its settings once: without this the running server keeps filtering until its next start.
  const [[, reload]] = (await jmap([['x:Action/set', { create: { a: { '@type': 'ReloadSettings' } } }, 'a']]))
    .methodResponses;
  if (!reload.created) throw new Error(`could not reload the settings: ${JSON.stringify(reload)}`);
}

await waitUp();
const account = await (await fetch(`${url}/api/account`, { headers: { Authorization: auth } })).json();
if (!account.permissions?.includes('sysBootstrapUpdate')) {
  await noSpamFilter();
  console.log('Stalwart is already set up');
  process.exit(0);
}
const [[, result]] = (
  await jmap([
    [
      'x:Bootstrap/set',
      {
        update: {
          singleton: {
            defaultHostname: `mail.${domain}`,
            defaultDomain: domain,
            requestTlsCertificate: false,
          },
        },
      },
      'a',
    ],
  ])
).methodResponses;
if (!result.updated) throw new Error(`bootstrap refused: ${JSON.stringify(result)}`);
// The server only reads its new configuration at the next start.
execFileSync(
  'docker',
  ['compose', '--env-file', '.env.dev', '-f', 'compose.dev.yaml', 'restart', 'stalwart'],
  {
    stdio: 'inherit',
  },
);
await waitUp();
await noSpamFilter();
console.log(`Stalwart is set up for ${domain}`);
