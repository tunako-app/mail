import { Inject, Injectable } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export interface IdDomain {
  id: string;
  name: string;
  status: 'pending' | 'verified';
  primary?: boolean;
}

/** The little Mail asks of Tunako ID over REST: which domains the organization owns and has verified. */
@Injectable()
export class IdClient {
  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  /** The domains of ID, with the caller's own token (ID answers admins only). Null when ID does not answer. */
  async domains(auth: string): Promise<IdDomain[] | null> {
    try {
      const res = await fetch(`${this.cfg.appUrls.id.replace(/\/$/, '')}/api/domains`, {
        headers: { Authorization: auth },
        signal: AbortSignal.timeout(5000),
      });
      return res.ok ? ((await res.json()) as IdDomain[]) : null;
    } catch {
      return null;
    }
  }
}
