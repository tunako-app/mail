import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';

export interface Person {
  user_id: string;
  name: string;
  email: string | null;
}

/** Who is who: the people People announced, found by address or id. Names for cards and attendees. */
@Injectable()
export class Directory {
  constructor(private readonly db: Db) {}

  /** The user behind each address (a personal mailbox, one of its aliases, or the address People knows). */
  async userIdsByEmail(emails: string[]): Promise<Map<string, string>> {
    const lower = [...new Set(emails.map((e) => e.toLowerCase()))];
    if (lower.length === 0) return new Map();
    const { rows } = await this.db.query<{ address: string; user_id: string }>(
      `SELECT lower(m.address) AS address, m.user_id FROM mailboxes m WHERE m.user_id IS NOT NULL AND lower(m.address) = ANY($1)
       UNION SELECT lower(i.address), m.user_id FROM identities i JOIN mailboxes m ON m.id = i.mailbox_id WHERE m.user_id IS NOT NULL AND lower(i.address) = ANY($1)
       UNION SELECT lower(email), user_id FROM directory WHERE user_id IS NOT NULL AND email IS NOT NULL AND lower(email) = ANY($1)`,
      [lower],
    );
    return new Map(rows.map((r) => [r.address, r.user_id]));
  }

  async people(userIds: string[]): Promise<Map<string, Person>> {
    if (userIds.length === 0) return new Map();
    const { rows } = await this.db.query<Person>(
      `SELECT d.user_id, d.name, coalesce(m.address, d.email) AS email FROM directory d
       LEFT JOIN mailboxes m ON m.user_id = d.user_id WHERE d.user_id = ANY($1)`,
      [userIds],
    );
    return new Map(rows.map((p) => [p.user_id, p]));
  }

  async name(userId: string): Promise<string> {
    return (await this.people([userId])).get(userId)?.name ?? userId;
  }

  /** The address mail to this user goes to. */
  async addressOf(userId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ address: string }>(
      'SELECT address FROM mailboxes WHERE user_id = $1',
      [userId],
    );
    return rows[0]?.address ?? (await this.people([userId])).get(userId)?.email ?? null;
  }

  async isExternal(email: string): Promise<boolean> {
    const { rows } = await this.db.query(
      "SELECT 1 FROM domains WHERE mail_enabled AND name = lower(split_part($1, '@', 2))",
      [email],
    );
    return rows.length === 0;
  }
}
