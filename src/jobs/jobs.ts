import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Access } from '../access';
import { Protection } from '../admin/protection.service';
import { Clock } from '../clock';
import { type MailboxRow } from '../mailboxes.service';
import { MailStore } from '../messages/mail-store';
import { Messages } from '../messages/messages.service';
import { Limits } from '../sending/limits';
import { Transactional } from '../sending/transactional.service';
import { Settings } from '../settings';
import { Stalwart } from '../stalwart/stalwart';
import { Departures } from './departures.service';

/**
 * What the passing of time does: the queue of automatic mail sends one message at the pace of the settings, the log of
 * sends is trimmed, the trash and the junk folders are emptied after 30 days, departures advance, a mailbox near its
 * size is told. No cron library and no lock: every step is idempotent, so two instances at once do no harm.
 * `MAIL_JOBS=off` stops the timers (the tests call the steps themselves).
 */
@Injectable()
export class Jobs implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Jobs');
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly queue: Transactional,
    private readonly limits: Limits,
    private readonly messages: Messages,
    private readonly protection: Protection,
    private readonly departures: Departures,
    private readonly access: Access,
    private readonly clock: Clock,
    private readonly db: Db,
    private readonly sw: Stalwart,
    private readonly store: MailStore,
    private readonly settings: Settings,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.MAIL_JOBS === 'off') return;
    void this.access.reconcile().catch((err) => this.log.error(`tuples: ${(err as Error).message}`));
    this.every(500, () => this.queue.drainOnce());
    this.every(60_000, () => this.limits.trim());
    this.every(3_600_000, () => this.hourly());
  }

  onModuleDestroy(): void {
    for (const t of this.timers) clearInterval(t);
  }

  private every(ms: number, fn: () => Promise<unknown>): void {
    const t = setInterval(
      () => void fn().catch((err) => this.log.error(`job failed: ${(err as Error).message}`)),
      ms,
    );
    t.unref();
    this.timers.push(t);
  }

  async hourly(): Promise<void> {
    await this.messages.purgeTrash(this.clock.now());
    await this.protection.purge(this.clock.now());
    await this.departures.tick(this.clock.today());
    await this.quotaAlerts();
  }

  /** At the alert level (90 % by default) the owner gets a mail from the system, once a week at most. */
  async quotaAlerts(): Promise<number> {
    const s = await this.settings.admin();
    const usage = await this.sw.usages();
    const { rows } = await this.db.query<MailboxRow & { quota_alerted_at: Date | null }>(
      "SELECT * FROM mailboxes WHERE kind = 'personal' AND state = 'ok'",
    );
    let n = 0;
    for (const box of rows) {
      const quota = box.quota_bytes !== null ? Number(box.quota_bytes) : s.defaultQuotaBytes;
      const used = usage.get(box.stalwart_id) ?? 0;
      const recently =
        box.quota_alerted_at && this.clock.now().getTime() - box.quota_alerted_at.getTime() < 7 * 86_400_000;
      if (used < (quota * s.quotaAlertPercent) / 100 || recently) continue;
      const inbox = await this.store.folderByRole(box.stalwart_id, 'inbox');
      const pct = Math.round((used / quota) * 100);
      // A box that is already full cannot even take the warning: the admin sees it `full` and decides.
      const warned = await this.store
        .importRaw(
          box.stalwart_id,
          inbox,
          Buffer.from(
            `From: Tunako Mail <noreply@${box.domain}>\r\nTo: ${box.address}\r\nSubject: Votre boîte est pleine à ${pct} %\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <quota-${Date.now()}@${box.domain}>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nVotre boîte mail utilise ${pct} % de sa taille. Supprimez ou archivez des messages : une boîte pleine ne reçoit plus de nouveaux mails.\r\n`,
          ),
        )
        .then(
          () => true,
          () => false,
        );
      if (!warned) continue;
      await this.db.query('UPDATE mailboxes SET quota_alerted_at = $2 WHERE id = $1', [
        box.id,
        this.clock.now(),
      ]);
      n++;
    }
    return n;
  }
}
