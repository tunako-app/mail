import { Inject, Injectable } from '@nestjs/common';
import { formatUrn } from '@tunako/contracts';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

/** `urn:tunako:<org>:mail:<type>:<id>` for the objects of this app, and the other apps' for the ones it cites. */
@Injectable()
export class Urns {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  private mail = (type: string, id: string) => formatUrn({ org: this.cfg.org, app: 'mail', type, id });

  mailbox = (id: string) => this.mail('mailbox', id);
  thread = (id: string) => this.mail('mailthread', id);
  calendar = (id: string) => this.mail('calendar', id);
  event = (id: string) => this.mail('event', id);
  addressBook = (id: string) => this.mail('addressbook', id);
  user = (id: string) => formatUrn({ org: this.cfg.org, app: 'id', type: 'user', id });
}

/** The id at the end of a URN, whatever its type. */
export const idOfUrn = (urn: string): string => urn.split(':').slice(-1)[0];
