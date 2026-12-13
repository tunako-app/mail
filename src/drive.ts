import { Inject, Injectable, Logger } from '@nestjs/common';
import { TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';

export interface DriveFile {
  id: string;
  urn: string;
  name: string;
  size: number;
  mimeType: string;
}

export class DriveError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Drive's REST API, called with the token of the person who acts (their `Authorization` header), so Drive's
 * own rules decide what they may share or read. Mail has no copy of a file and never reads Drive's database.
 * Background work with no person (saving what arrived while nobody was reading) uses MAIL_SERVICE_TOKEN, a
 * token of an ID service account; without it that work waits until somebody opens the message.
 */
@Injectable()
export class Drive {
  private readonly log = new Logger('Drive');

  constructor(@Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig) {}

  get serviceAuth(): string | null {
    return process.env.MAIL_SERVICE_TOKEN ? `Bearer ${process.env.MAIL_SERVICE_TOKEN}` : null;
  }

  private async req(
    auth: string,
    method: string,
    path: string,
    body?: unknown,
    actAs?: string,
  ): Promise<Response> {
    const base = this.cfg.appUrls.drive.replace(/\/$/, '');
    const isForm = body instanceof FormData;
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: auth,
          ...(actAs ? { 'X-Tunako-Act-As': actAs } : {}),
          ...(body !== undefined && !isForm ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      this.log.warn(`Drive is not reachable: ${(err as Error).message}`);
      throw new DriveError(503, 'Drive is not reachable');
    }
    if (!res.ok) throw new DriveError(res.status, `Drive answered ${res.status} on ${method} ${path}`);
    return res;
  }

  private async json<T>(auth: string, method: string, path: string, body?: unknown): Promise<T> {
    return (await this.req(auth, method, path, body)).json() as Promise<T>;
  }

  /** `actAs`: the user a service account with `drive:act-as` reads for (the sender of a transactional mail). */
  async file(auth: string, id: string, actAs?: string): Promise<DriveFile> {
    return (
      await this.req(auth, 'GET', `/api/files/${encodeURIComponent(id)}`, undefined, actAs)
    ).json() as Promise<DriveFile>;
  }

  async download(auth: string, id: string, actAs?: string): Promise<Buffer> {
    return Buffer.from(
      await (
        await this.req(auth, 'GET', `/api/files/${encodeURIComponent(id)}/download`, undefined, actAs)
      ).arrayBuffer(),
    );
  }

  async shareWithUser(auth: string, fileId: string, userId: string): Promise<void> {
    await this.req(auth, 'POST', `/api/files/${encodeURIComponent(fileId)}/shares`, {
      userId,
      role: 'reader',
    });
  }

  /** An external link, whose lifetime follows Drive's own settings (no `expiresAt` is asked for). */
  async externalLink(auth: string, fileId: string, expiresAt?: string): Promise<string> {
    const link = await this.json<{ url: string }>(
      auth,
      'POST',
      `/api/files/${encodeURIComponent(fileId)}/links`,
      expiresAt ? { expiresAt } : {},
    );
    return link.url;
  }

  /** The folder `name` inside `parentId`, made when missing. */
  async ensureFolder(auth: string, parentId: string, name: string): Promise<{ id: string; urn: string }> {
    const list = await this.json<Array<{ id: string; urn: string; name: string }>>(
      auth,
      'GET',
      `/api/folders?parentId=${encodeURIComponent(parentId)}`,
    );
    const found = list.find((f) => f.name === name);
    return found ?? this.json(auth, 'POST', '/api/folders', { name, parentId });
  }

  async personalSpace(auth: string): Promise<{ id: string; urn: string }> {
    const spaces = await this.json<Array<{ id: string; urn: string; spaceKind?: string }>>(
      auth,
      'GET',
      '/api/spaces',
    );
    const mine = spaces.find((s) => s.spaceKind === 'personal');
    if (!mine) throw new DriveError(404, 'no personal space in Drive');
    return mine;
  }

  async upload(
    auth: string,
    folderId: string,
    name: string,
    mime: string,
    bytes: Buffer,
  ): Promise<DriveFile> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(bytes)], { type: mime }), name);
    form.set('name', name);
    form.set('folderId', folderId);
    return this.json<DriveFile>(auth, 'POST', '/api/files/upload', form);
  }
}
