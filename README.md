<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/logo-dark.svg">
    <img alt="Tunako Mail" src=".github/assets/logo.svg" height="48">
  </picture>
</p>

**Mail, calendars, contacts and booking pages.** Tunako Mail is one of the sixteen apps of [Tunako](https://tunako-app.github.io/landing/), a suite of business apps with one account, one look, and links between the apps instead of copies, made by the team behind [Invoicerr](https://invoicerr.app).

> [!NOTE]
> Tunako Mail runs against the platform stack and a Stalwart mail server. Version `2026.12.0`. What works today, and what does not yet, is listed below.

It replaces Outlook and Bookings.

## What works now

- **Mailboxes** on the company domain (`prenom.nom@domain`, aliases, internal lists that follow a People team, shared mailboxes with managers and members, a size of 25 GB by default). A mailbox is made when `app.tunako.people.employee.joined` arrives and bound to the person when ID answers.
- **Mail**: "Partager dans Chat" (the thread's URN posted in a channel with the person's own token), conversations in threads or lists, folders, archive, trash kept 30 days, full-text search, read, reply, reply all, forward, rich-text compose with the signature of the address and the company signature imposed by the admin, drafts saved as you type, sorting rules (run by the mail server as Sieve), out-of-office reply (also switched on by an approved leave), app passwords for IMAP, SMTP, CalDAV and CardDAV clients.
- **Attachments are Drive links**: attach by Drive file, shared with the recipients at send (a right for a colleague, an external link for an outsider), a real copy per send, a large file becomes a link on its own, a received attachment is saved in Drive under `Mail / <sender>`.
- **Sending at human pace**: 0.5 s between two mails, 100 a minute, no daily limit; an account that goes over is suspended for sending, never for receiving, and the admins are told. The automatic mail of the other apps goes through a queue (`POST /api/transactional`).
- **Calendars**: personal, team and company calendars with shares, recurring events across time zones, invitations and answers as iMIP mail, free/busy and slot suggestions, a Chat call room in an event, linked documents, "Mes tâches" (task due dates, from Tasks events) and team "Absences" (approved leave, from People events).
- **Contacts**: personal and shared address books, groups, the company directory mirrored from People, the CRM book written by the CRM, recipient autocomplete.
- **Booking pages**: public pages with no sign-in, slots from the host's windows minus everything in their calendars, three confirm / cancel / move links, a unique index that holds the slot, `app.tunako.mail.booking.created` for the CRM.
- **Administration**: domains and the SPF, DKIM and DMARC records with a live check, mailboxes and their sizes, shared mailboxes, aliases and lists, send limits and the suspended accounts, the transactional queue, what the filter held back, allowed and blocked senders, departures (redirect to the manager 60 or 90 days, then archive in Drive or delete), Exchange Online migration with resume, mbox / iCalendar / vCard export to Drive, the journal.

### What is partial or missing

- Calendars and contacts live in Stalwart (JMAP, so CalDAV and CardDAV): a phone or Thunderbird sees them, and what is made there is taken in by Mail on its next read (at most every two seconds). Mail's tables hold the ids, the rights, the links to other apps and an index of what Stalwart holds. Stalwart writes the invitees of an event as JSCalendar participants, not as classic `ATTENDEE` lines. An invitee's own CalDAV calendar does not get a copy of an event somebody else organizes. "Mes tâches" is read only in Mail, not for a CalDAV client signed in as its owner.
- A change to one occurrence of a recurring event (`scope` `this` or `following`) answers 400; only `all` is done.
- An invitation answered by an outside person's own calendar (an iMIP reply) is not read back.
- The internal-only rule of a list (`acceptExternal` false) is stored but not enforced by the server.
- Migration copies mail, events and contacts; attachments stay inside the messages (they are saved to Drive when a message is opened), they are not replaced by Drive links during the copy. The secret is read from Vault through an endpoint that is not in a contract yet.
- Autocomplete does not yet list the people a Drive file is shared with.
- V2 rows of the spec (scheduled send, undo, labels, S/MIME, AI buttons, resources, delegation) are not started.

## Run it locally

You need Node 22.22+ or 24.15+, Docker, and the platform stack running (`npm run stack:services && npm run seed` in [tunako-app/platform](https://github.com/tunako-app/platform): PostgreSQL :5132, NATS :5122, OpenFGA :5180).

```sh
npm install                                   # the @tunako/* packages are linked from ../platform until they are on npm
npm run dev:env                               # .env.dev: a random password for the Stalwart administrator (gitignored)
docker compose --env-file .env.dev -f compose.dev.yaml up -d
npm run dev:stalwart                          # sets Stalwart up once, then restarts it
npm run build
set -a; . ./.env.dev; set +a
node dist/main.js                             # http://localhost:5105
npm test                                      # against the platform stack and Stalwart
```

`npm run dev:web` serves the web app with Vite on :5173 and proxies `/api` to :5105. The tests use throwaway databases, OpenFGA stores and mail domains, and small fakes of Drive, Chat and ID.

Stalwart listens on `127.0.0.1:5190` (JMAP and its management API) and `127.0.0.1:5125` (SMTP, used by the tests to deliver "outside" mail; it never relays to the Internet). It is never exposed: the Mail service signs in as its administrator and acts on any account.

## Environment variables

| Variable | Default | What it is |
| --- | --- | --- |
| `PORT`, `HOST` | `5105`, `127.0.0.1` | where Mail listens (`HOST=0.0.0.0` in the image) |
| `DATABASE_URL` | `postgres://postgres@127.0.0.1:5132/mail` | Mail's database |
| `TUNAKO_ORG`, `NATS_URL`, `OPENFGA_URL`, `OIDC_ISSUER`, `APP_URL_<APP>` | as in the platform | the shared services and the other apps' addresses |
| `STALWART_URL` | `http://127.0.0.1:5190` | the mail server's HTTP address |
| `STALWART_ADMIN_USER`, `STALWART_ADMIN_PASSWORD` | `admin`, none | the administrator Mail signs in as (an account or an API key of Stalwart) |
| `MAIL_SERVER_HOST` | `mail.<primary domain>` | the host name shown to third-party clients |
| `MAIL_SERVICE_TOKEN` | none | a token of an ID service account: lets Mail save attachments in Drive and archive a leaver's mailbox when nobody is signed in |
| `MAIL_JOBS` | on | `off` stops the timers (queue, trash, departures) |
| `GRAPH_URL`, `GRAPH_LOGIN_URL` | Microsoft's | only to point the Exchange migration at a test double |

## The mail server

Stalwart (AGPL-3.0, `stalwartlabs/stalwart`) provides SMTP, IMAP, JMAP, spam and virus filtering and DKIM signing; Mail provisions its domains, accounts, aliases and lists through its management API and reads and writes messages through JMAP. Mail never rewrites SMTP, IMAP or Sieve. In production run Stalwart behind Mail with its own volumes, publish the DNS records the admin screen shows, and give Mail the credentials of an administrator account or API key.

## Image

Pushing a tag `v*` (for example `git tag v2026.12.1 && git push origin v2026.12.1`) runs `.github/workflows/release.yml`,
which publishes `ghcr.io/tunako-app/mail:<version>` and `:latest` for `linux/amd64` and `linux/arm64`, with a provenance
attestation. The image listens on port 5105.

## How it fits in the suite

- One account for every app, through [Tunako ID](https://github.com/tunako-app/id).
- One look, from the [Tunako brand](https://github.com/tunako-app/brand): the same type, colours and components in every app.
- Links instead of copies: what Mail shares with another app is a link to the original, not a duplicate.

## The mark

<img src=".github/assets/mark.svg" width="64" height="64" alt="">

The envelope flap lifts. Every Tunako app cuts the same rounded plane along the same two faults, and the piece that says what the app does takes its family colour, here the Talk family. The logos come from the [brand repository](https://github.com/tunako-app/brand).

## The sixteen apps

| | App | What it is |
| --- | --- | --- |
| <img src="https://raw.githubusercontent.com/tunako-app/chat/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Chat](https://github.com/tunako-app/chat) | Team chat and video calls. |
| <img src="https://raw.githubusercontent.com/tunako-app/mail/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Mail](https://github.com/tunako-app/mail) | Mail, calendars, contacts and booking pages. |
| <img src="https://raw.githubusercontent.com/tunako-app/crm/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako CRM](https://github.com/tunako-app/crm) | Client accounts, contacts and the sales pipeline. |
| <img src="https://raw.githubusercontent.com/tunako-app/ai/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako AI](https://github.com/tunako-app/ai) | One AI chat for the whole company. |
| <img src="https://raw.githubusercontent.com/tunako-app/docs/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Docs](https://github.com/tunako-app/docs) | Documents, spreadsheets and presentations. |
| <img src="https://raw.githubusercontent.com/tunako-app/notes/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Notes](https://github.com/tunako-app/notes) | Collaborative pages, wiki and notes. |
| <img src="https://raw.githubusercontent.com/tunako-app/drive/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Drive](https://github.com/tunako-app/drive) | File storage, sharing and archiving. |
| <img src="https://raw.githubusercontent.com/tunako-app/tasks/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Tasks](https://github.com/tunako-app/tasks) | Tasks and projects. |
| <img src="https://raw.githubusercontent.com/tunako-app/forms/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Forms](https://github.com/tunako-app/forms) | Internal and public forms and surveys. |
| <img src="https://raw.githubusercontent.com/tunako-app/home/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Home](https://github.com/tunako-app/home) | The start page that links every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/expenses/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Expenses](https://github.com/tunako-app/expenses) | Expense reports. |
| <img src="https://raw.githubusercontent.com/tunako-app/people/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako People](https://github.com/tunako-app/people) | Simple HR. |
| <img src="https://raw.githubusercontent.com/tunako-app/vault/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Vault](https://github.com/tunako-app/vault) | A password manager for teams. |
| <img src="https://raw.githubusercontent.com/tunako-app/id/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako ID](https://github.com/tunako-app/id) | One account for every app. |
| <img src="https://raw.githubusercontent.com/tunako-app/devices/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Devices](https://github.com/tunako-app/devices) | Company computers, set up and signed in with Tunako ID. |
| <img src="https://raw.githubusercontent.com/tunako-app/sign/main/.github/assets/icon.svg" width="20" height="20" alt=""> | [Tunako Sign](https://github.com/tunako-app/sign) | Electronic signature of documents. |

## Licence

[AGPL-3.0](LICENSE). The Tunako name and logos are not licensed for reuse.
