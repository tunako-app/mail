import { Inject, Injectable, Logger } from '@nestjs/common';
import { Db, Fga, TUNAKO_CONFIG, type TunakoConfig, type Tuple } from '@tunako/nest';
import { forbidden } from './util';

/**
 * Who may do what, answered by OpenFGA (`organization` roles, `mailbox`, `calendar`, `addressbook`). An admin
 * gets no right on a mailbox: the admin screens work on sizes and addresses only.
 */
@Injectable()
export class Access {
  private readonly log = new Logger('Access');
  readonly org: string;

  constructor(
    private readonly fga: Fga,
    private readonly db: Db,
    @Inject(TUNAKO_CONFIG) cfg: TunakoConfig,
  ) {
    this.org = `organization:${cfg.org}`;
  }

  private role = (userId: string, relation: string) => this.fga.check(`user:${userId}`, relation, this.org);

  isMember = (userId: string) => this.role(userId, 'member');
  isAdmin = (userId: string) => this.role(userId, 'admin');

  async requireAdmin(userId: string): Promise<void> {
    if (!(await this.isAdmin(userId))) forbidden('administrators only');
  }

  /** May this user open the mailbox (its owner, or a manager or member of a shared one)? */
  mayView = (userId: string, mailboxId: string) =>
    this.fga.check(`user:${userId}`, 'viewer', `mailbox:${mailboxId}`);
  mayManage = (userId: string, mailboxId: string) =>
    this.fga.check(`user:${userId}`, 'can_manage', `mailbox:${mailboxId}`);
  sharedMailboxIds = (userId: string) => this.fga.listObjects(`user:${userId}`, 'viewer', 'mailbox');

  /** The tuples of a mailbox: the owner of a personal one, the managers and members of a shared one. */
  mailboxTuples(m: { id: string; kind: string; user_id: string | null }, members: MemberRow[]): Tuple[] {
    const object = `mailbox:${m.id}`;
    const tuples: Tuple[] = [];
    if (m.kind === 'personal' && m.user_id)
      tuples.push({ user: `user:${m.user_id}`, relation: 'owner', object });
    for (const x of members) {
      const user = x.subject_type === 'team' ? `team:${x.subject_id}#member` : `user:${x.subject_id}`;
      tuples.push({ user, relation: x.role, object });
    }
    return tuples;
  }

  /** Written AFTER the transaction commits (OpenFGA is not in it); a failure is healed by `reconcile` at boot. */
  async write(tuples: Tuple[]): Promise<void> {
    try {
      await this.fga.write(tuples);
    } catch (err) {
      this.log.error(`could not write ${tuples.length} tuples: ${(err as Error).message}`);
    }
  }

  async remove(tuples: Tuple[]): Promise<void> {
    try {
      await this.fga.delete(tuples);
    } catch (err) {
      this.log.error(`could not delete ${tuples.length} tuples: ${(err as Error).message}`);
    }
  }

  /** Rewrites every mailbox tuple from the tables. Idempotent. */
  async reconcile(): Promise<number> {
    const { rows: boxes } = await this.db.query<{ id: string; kind: string; user_id: string | null }>(
      'SELECT id, kind, user_id FROM mailboxes',
    );
    const { rows: members } = await this.db.query<MemberRow>('SELECT * FROM mailbox_members');
    const tuples = boxes.flatMap((b) =>
      this.mailboxTuples(
        b,
        members.filter((m) => m.mailbox_id === b.id),
      ),
    );
    for (let i = 0; i < tuples.length; i += 50) await this.fga.write(tuples.slice(i, i + 50));
    return tuples.length;
  }
}

export interface MemberRow {
  mailbox_id: string;
  subject_type: 'user' | 'team';
  subject_id: string;
  role: 'manager' | 'member';
}
