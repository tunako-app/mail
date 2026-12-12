import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { EventData } from '@tunako/contracts';
import { Db, Fga, Outbox } from '@tunako/nest';
import { Access } from '../access';
import { InboundConsumers } from '../consumers';
import { Directory } from '../directory.service';
import { Drive } from '../drive';
import { Mailboxes, type MailboxRow } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { Settings } from '../settings';
import { Stalwart } from '../stalwart/stalwart';
import { Urns } from '../urns';
import { addDays } from '../util';
import { buildMbox } from './exports.service';

interface DepartureRow {
  user_id: string;
  mailbox_id: string;
  departed_on: string;
  redirect_to: string;
  redirect_until: string;
  then_do: 'archive' | 'delete';
  applied: boolean;
  state: 'redirecting' | 'archived' | 'deleted';
  archive_file_urn: string | null;
}

/**
 * A departure (MAIL-061): from the last day the mailbox redirects to the manager (or the successor People named) for
 * 60 or 90 days with an auto-reply, then it is archived to Drive as an mbox, or deleted, as the admin chose.
 */
@Injectable()
export class Departures implements OnModuleInit {
  private readonly log = new Logger('Departures');

  constructor(
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly boxes: Mailboxes,
    private readonly settings: Settings,
    private readonly directory: Directory,
    private readonly drive: Drive,
    private readonly outbox: Outbox,
    private readonly access: Access,
    private readonly fga: Fga,
    private readonly urns: Urns,
    private readonly consumers: InboundConsumers,
  ) {}

  onModuleInit(): void {
    this.consumers.followers.push({ departed: (userId, d) => this.start(userId, d) });
  }

  async list() {
    const { rows } = await this.db.query<DepartureRow>(
      "SELECT * FROM departures ORDER BY (state = 'redirecting') DESC, redirect_until",
    );
    return rows.map((r) => ({
      userId: r.user_id,
      mailboxId: r.mailbox_id,
      departedOn: r.departed_on,
      redirectTo: r.redirect_to,
      redirectUntil: r.redirect_until,
      // biome-ignore lint/suspicious/noThenProperty: `then` is the name of this field in the contract
      then: r.then_do,
      state: r.state,
      archiveFileUrn: r.archive_file_urn,
    }));
  }

  /** Who takes the mail: the successor People named for Mail, else the leaver's manager. */
  private async successor(
    userId: string,
    d: EventData<'app.tunako.people.employee.left'>,
  ): Promise<string | null> {
    if (d.successors?.mail) return d.successors.mail;
    const { rows } = await this.db.query<{ user_id: string | null }>(
      'SELECT m.user_id FROM directory e JOIN directory m ON m.employee_id = e.manager_id WHERE e.user_id = $1',
      [userId],
    );
    return rows[0]?.user_id ?? null;
  }

  async start(userId: string, d: EventData<'app.tunako.people.employee.left'>): Promise<void> {
    const box = await this.boxes.byUser(userId);
    if (!box) return;
    const s = (await this.settings.admin()).departure;
    const to = (await this.successor(userId, d)) ?? userId;
    const until = addDays(d.endDate, s.redirectDays);
    await this.db.query(
      `INSERT INTO departures (user_id, mailbox_id, departed_on, redirect_to, redirect_until, then_do) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id) DO UPDATE SET departed_on = $3, redirect_to = $4, redirect_until = $5, then_do = $6, applied = false, state = 'redirecting'`,
      [userId, box.id, d.endDate, to, until, s.after],
    );
    await this.db.tx((c) =>
      this.outbox.add(c, 'app.tunako.mail.lifecycle.reported', d.employeeUrn, {
        employeeUrn: d.employeeUrn,
        phase: 'departure',
        status: 'done',
        reason: null,
        urns: { mailbox: this.urns.mailbox(box.id) },
        refs: [],
      }),
    );
    if (d.immediate || d.endDate <= new Date().toISOString().slice(0, 10)) await this.apply(userId);
  }

  /** From the last day: every message goes to the successor, and the sender is told. */
  private async apply(userId: string): Promise<void> {
    const dep = (await this.db.query<DepartureRow>('SELECT * FROM departures WHERE user_id = $1', [userId]))
      .rows[0];
    const box = dep ? await this.boxes.byId(dep.mailbox_id) : undefined;
    if (!dep || !box) return;
    const s = (await this.settings.admin()).departure;
    const target = dep.redirect_to === userId ? null : await this.directory.addressOf(dep.redirect_to);
    if (target)
      await this.publishScript(
        box,
        `require ["include"];\ninclude :personal :optional "managed";\nredirect ${JSON.stringify(target)};\n`,
      );
    if (s.autoReply) {
      const who = target
        ? ` Votre message a été transmis à ${await this.directory.name(dep.redirect_to)}.`
        : '';
      await this.sw.one([
        'VacationResponse/set',
        {
          accountId: box.stalwart_id,
          update: {
            singleton: {
              isEnabled: true,
              fromDate: null,
              toDate: null,
              subject: "Cette adresse n'est plus utilisée",
              textBody: `${box.name} a quitté l'entreprise.${who}`,
            },
          },
        },
      ]);
    }
    await this.db.query("UPDATE mailboxes SET state = 'departed' WHERE id = $1", [box.id]);
    await this.db.query('UPDATE departures SET applied = true WHERE user_id = $1', [userId]);
    if (target)
      await this.boxes.journal(this.db, 'redirect.departure', 'system', this.urns.mailbox(box.id), {
        to: target,
      });
  }

  private async publishScript(box: MailboxRow, script: string): Promise<void> {
    const blobId = await this.store.uploadBlob(box.stalwart_id, Buffer.from(script), 'application/sieve');
    const existing = await this.sw.one<{ list: Array<{ id: string; name: string }> }>([
      'SieveScript/get',
      { accountId: box.stalwart_id },
    ]);
    const mine = existing.list.find((x) => x.name === 'tunako-departure');
    if (mine)
      await this.sw.call([
        [
          'SieveScript/set',
          { accountId: box.stalwart_id, update: { [mine.id]: { blobId } }, onSuccessActivateScript: mine.id },
        ],
      ]);
    else
      await this.sw.call([
        [
          'SieveScript/set',
          {
            accountId: box.stalwart_id,
            create: { s: { name: 'tunako-departure', blobId } },
            onSuccessActivateScript: '#s',
          },
        ],
      ]);
  }

  /** Once a day (and at every start): redirects begin, redirects end. Idempotent. */
  async tick(today: string): Promise<void> {
    const { rows } = await this.db.query<DepartureRow>(
      "SELECT * FROM departures WHERE state = 'redirecting'",
    );
    for (const r of rows) {
      try {
        if (!r.applied && r.departed_on <= today) await this.apply(r.user_id);
        if (r.redirect_until <= today && (r.applied || r.departed_on <= today)) await this.finish(r);
      } catch (err) {
        this.log.warn(`departure of ${r.user_id}: ${(err as Error).message}`);
      }
    }
  }

  /** The redirect period is over: archive the mailbox in Drive (needs the service token) or delete it. */
  private async finish(r: DepartureRow): Promise<void> {
    const box = await this.boxes.byId(r.mailbox_id);
    if (!box) return;
    let archiveUrn: string | null = null;
    if (r.then_do === 'archive') {
      const auth = this.drive.serviceAuth;
      if (!auth) {
        await this.boxes.journal(this.db, 'departure.archive.blocked', 'system', this.urns.mailbox(box.id), {
          reason: 'MAIL_SERVICE_TOKEN is not set',
        });
        return;
      }
      const bytes = await buildMbox(this.store, box);
      const space = await this.drive.personalSpace(auth);
      const folder = await this.drive.ensureFolder(auth, space.id, 'Archives de départ');
      archiveUrn = (
        await this.drive.upload(auth, folder.id, `${box.address}.mbox`, 'application/mbox', bytes)
      ).urn;
    }
    const members = await this.boxes.members(box.id);
    await this.db.tx(async (c) => {
      await c.query('UPDATE departures SET state = $2, archive_file_urn = $3 WHERE user_id = $1', [
        r.user_id,
        r.then_do === 'archive' ? 'archived' : 'deleted',
        archiveUrn,
      ]);
      await c.query('DELETE FROM mailboxes WHERE id = $1', [box.id]);
      await this.outbox.addDeleted(c, this.urns.mailbox(box.id));
      await this.boxes.journal(
        c,
        `departure.${r.then_do === 'archive' ? 'archived' : 'deleted'}`,
        'system',
        this.urns.mailbox(box.id),
        { address: box.address },
      );
    });
    await this.access.remove(this.access.mailboxTuples(box, members));
    await this.sw.deleteAccount(box.stalwart_id).catch(() => undefined);
    void this.fga;
  }
}
