import { randomUUID } from 'node:crypto';
import { ForbiddenException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { Clock } from '../clock';
import { Settings } from '../settings';

/**
 * Human-pace sending (MAIL-067): not two messages within `minIntervalMs`, not more than `perMinute` a minute, and
 * no daily limit at all. A burst that is too quick is answered 429 with `Retry-After` and costs nothing. An
 * account that goes over the minute budget is suspended for SENDING only (it still receives and reads), the
 * admins see it in the journal and in `/api/admin/send-suspensions`.
 */
@Injectable()
export class Limits {
  constructor(
    private readonly db: Db,
    private readonly settings: Settings,
    private readonly clock: Clock,
  ) {}

  async suspended(userId: string) {
    return (
      await this.db.query<{ since: Date; reason: string }>(
        'SELECT since, reason FROM send_suspensions WHERE user_id = $1',
        [userId],
      )
    ).rows[0];
  }

  /** Lets one message through and records it, or refuses with the right status. */
  async admit(userId: string): Promise<void> {
    if (await this.suspended(userId))
      throw new ForbiddenException({
        statusCode: 403,
        error: 'send-suspended',
        message: 'sending is suspended for this account',
      });
    const { sendLimits } = await this.settings.admin();
    const now = this.clock.now();
    const { rows } = await this.db.query<{ n: string; last: Date | null }>(
      `SELECT count(*) AS n, max(at) AS last FROM sent_log WHERE user_id = $1 AND at > $2`,
      [userId, new Date(now.getTime() - 60_000)],
    );
    const count = Number(rows[0].n);
    if (count >= sendLimits.perMinute) {
      const reason = `${count + 1} messages in 60 seconds, limit ${sendLimits.perMinute}`;
      await this.db.tx(async (c) => {
        await c.query(
          'INSERT INTO send_suspensions (user_id, since, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
          [userId, now, reason],
        );
        await c.query(
          "INSERT INTO audit (id, type, actor_id, subject, detail) VALUES ($1, 'send.suspended', $2, NULL, $3)",
          [randomUUID(), userId, JSON.stringify({ reason })],
        );
      });
      throw new ForbiddenException({ statusCode: 403, error: 'send-suspended', message: reason });
    }
    const last = rows[0].last ? rows[0].last.getTime() : 0;
    const wait = last + sendLimits.minIntervalMs - now.getTime();
    if (wait > 0) {
      throw new HttpException(
        { statusCode: 429, error: 'too-fast', message: 'wait a moment before sending again' },
        HttpStatus.TOO_MANY_REQUESTS,
        {
          // `Retry-After` is in whole seconds: the shortest honest answer is 1.
          cause: { retryAfter: Math.max(1, Math.ceil(wait / 1000)) },
        },
      );
    }
    await this.db.query('INSERT INTO sent_log (user_id, at) VALUES ($1, $2)', [userId, now]);
  }

  async restore(userId: string, actor: string): Promise<boolean> {
    const { rowCount } = await this.db.query('DELETE FROM send_suspensions WHERE user_id = $1', [userId]);
    if (rowCount) {
      // The window is emptied too, or the next message would suspend the account again.
      await this.db.query('DELETE FROM sent_log WHERE user_id = $1', [userId]);
      await this.db.query(
        "INSERT INTO audit (id, type, actor_id, subject, detail) VALUES ($1, 'send.restored', $2, $3, '{}')",
        [randomUUID(), actor, userId],
      );
    }
    return (rowCount ?? 0) > 0;
  }

  /** The log does not grow forever: what is older than a minute is of no use. */
  async trim(): Promise<void> {
    await this.db.query("DELETE FROM sent_log WHERE at < now() - interval '2 minutes'");
  }
}
