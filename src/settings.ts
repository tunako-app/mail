import { Injectable } from '@nestjs/common';
import { Db } from '@tunako/nest';
import { GB, MB } from './util';

export interface AdminSettings {
  defaultQuotaBytes: number;
  quotaAlertPercent: number;
  sendLimits: { minIntervalMs: number; perMinute: number };
  maxAttachmentBytes: number;
  companySignatureHtml: string;
  antivirus: boolean;
  antispam: boolean;
  forbidExternalRedirect: boolean;
  departure: { redirectDays: 60 | 90; after: 'archive' | 'delete'; autoReply: boolean };
  branding: { companyName?: string; accentColor?: string; logoFileUrn?: string | null };
}

/** The 25 GB of MAIL-068 and the human pace of MAIL-067: 0,5 s between two mails, 100 a minute, no daily limit. */
export const DEFAULT_SETTINGS: AdminSettings = {
  defaultQuotaBytes: 25 * GB,
  quotaAlertPercent: 90,
  sendLimits: { minIntervalMs: 500, perMinute: 100 },
  maxAttachmentBytes: 25 * MB,
  companySignatureHtml: '',
  antivirus: true,
  antispam: true,
  forbidExternalRedirect: false,
  departure: { redirectDays: 60, after: 'archive', autoReply: true },
  branding: {},
};

export interface SenderRules {
  allow: string[];
  block: string[];
}

/** Admin settings kept as one JSON value per key; a key never saved reads as its default. */
@Injectable()
export class Settings {
  constructor(private readonly db: Db) {}

  async raw<T>(key: string, fallback: T): Promise<T> {
    const { rows } = await this.db.query<{ value: T }>('SELECT value FROM settings WHERE key = $1', [key]);
    return rows[0] ? rows[0].value : fallback;
  }

  async save(key: string, value: unknown): Promise<void> {
    await this.db.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      [key, JSON.stringify(value)],
    );
  }

  async admin(): Promise<AdminSettings> {
    const saved = await this.raw<Partial<AdminSettings>>('admin', {});
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      sendLimits: { ...DEFAULT_SETTINGS.sendLimits, ...saved.sendLimits },
      departure: { ...DEFAULT_SETTINGS.departure, ...saved.departure },
      branding: { ...DEFAULT_SETTINGS.branding, ...saved.branding },
    };
  }

  senderRules = () => this.raw<SenderRules>('sender-rules', { allow: [], block: [] });
}
