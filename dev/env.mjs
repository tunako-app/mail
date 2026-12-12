// `npm run dev:env`: creates .env.dev once with a random development password for the Stalwart administrator
// (nothing secret is committed). Idempotent.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const envFile = join(dirname(fileURLToPath(import.meta.url)), '..', '.env.dev');

export function ensureDevEnv() {
  if (!existsSync(envFile)) {
    writeFileSync(envFile, `STALWART_ADMIN_PASSWORD=${randomBytes(18).toString('hex')}\n`, { mode: 0o600 });
  }
  return Object.fromEntries(
    readFileSync(envFile, 'utf8')
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  ensureDevEnv();
  console.log('dev env ready: .env.dev');
}
