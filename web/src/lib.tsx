import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, useApi } from '@tunako/react';
import { type ReactNode, useMemo } from 'react';

// ---- types: what the pages read from the API (openapi/mail.yaml) ----

export interface Address {
  name?: string | null;
  address: string;
  userId?: string | null;
}
export interface Folder {
  id: string;
  name: string;
  role: 'inbox' | 'drafts' | 'sent' | 'archive' | 'junk' | 'trash' | null;
  parentId?: string | null;
  unreadCount: number;
  totalCount: number;
}
export interface Mailbox {
  id: string;
  urn: string;
  kind: 'personal' | 'shared';
  name: string;
  address: string;
  usedBytes: number;
  quotaBytes: number;
  unreadCount: number;
  role: 'owner' | 'manager' | 'member';
  folders?: Folder[];
}
export interface ThreadSummary {
  id: string;
  mailboxId: string;
  urn?: string | null;
  subject: string;
  from: Address[];
  snippet: string;
  lastMessageAt: string;
  messageCount: number;
  unread: boolean;
  flagged?: boolean;
  hasAttachment?: boolean;
}
export interface Attachment {
  id: string;
  name: string;
  size: number;
  mimeType: string;
  status: 'saving' | 'saved' | 'blocked' | 'failed';
  fileUrn?: string | null;
}
export interface Message {
  id: string;
  threadId: string;
  subject: string;
  from: Address;
  to: Address[];
  cc?: Address[];
  date: string;
  unread: boolean;
  bodyHtml?: string | null;
  bodyText?: string | null;
  externalImagesBlocked?: boolean;
  attachments: Attachment[];
  sentBy?: string | null;
}
export interface Thread {
  id: string;
  mailboxId: string;
  urn?: string | null;
  subject: string;
  messages: Message[];
}
export interface Identity {
  id: string;
  address: string;
  name?: string;
  mailboxId: string;
  default: boolean;
  signatureHtml?: string;
  companySignatureHtml?: string;
}
export interface Draft {
  id: string;
  identityId: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  bodyHtml: string;
  attachments: Array<{
    id: string;
    fileUrn: string;
    name: string;
    size: number;
    mode: 'link' | 'copy';
    autoLinked?: boolean;
  }>;
}
export interface Calendar {
  id: string;
  urn: string;
  name: string;
  kind: 'personal' | 'team' | 'company' | 'tasks' | 'absences';
  color?: string;
  role: 'owner' | 'editor' | 'reader';
  readOnly?: boolean;
}
export interface Attendee {
  userId?: string;
  email?: string;
  name?: string;
  response?: 'needs-action' | 'accepted' | 'declined' | 'tentative';
  organizer?: boolean;
}
export interface CalEvent {
  id: string;
  urn: string;
  calendarId: string;
  title: string;
  description?: string | null;
  location?: string | null;
  start: string;
  end: string;
  allDay: boolean;
  timezone?: string | null;
  kind: 'event' | 'booking' | 'task-due' | 'absence';
  organizerId?: string | null;
  attendees: Attendee[];
  call?: { callUrn: string; url: string } | null;
  links?: Array<{ id: string; urn: string; rel: string; title?: string; missingAccessUserIds?: string[] }>;
  myResponse?: string | null;
  readOnly?: boolean;
  busy?: boolean;
}
export interface Contact {
  id: string;
  addressBookId: string;
  name: string;
  emails?: Array<{ address: string; label?: string }>;
  phones?: Array<{ number: string; label?: string }>;
  organization?: string;
  jobTitle?: string;
  notes?: string;
}
export interface AddressBook {
  id: string;
  name: string;
  kind: 'personal' | 'shared' | 'directory' | 'crm';
  role: string;
  contactCount?: number;
}
export interface Suggestion {
  name: string;
  address: string;
  userId?: string | null;
  origin: string;
}

// ---- API access: every query key starts with `mail`, so the live stream refreshes it ----

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export function useMail() {
  const api = useApi('mail');
  return useMemo(() => {
    async function send<T>(method: Method, path: string, body?: unknown): Promise<T> {
      if (method === 'GET') return api.get<T>(path);
      if (method === 'POST') return api.post<T>(path, body);
      if (method === 'PUT') return api.put<T>(path, body);
      if (method === 'PATCH') return api.patch<T>(path, body);
      return api.del<T>(path);
    }
    return { send };
  }, [api]);
}

export function useGet<T>(path: string | null, options: { enabled?: boolean; refetchMs?: number } = {}) {
  const mail = useMail();
  return useQuery({
    queryKey: ['mail', path],
    queryFn: () => mail.send<T>('GET', path as string),
    enabled: path !== null && options.enabled !== false,
    refetchInterval: options.refetchMs,
  });
}

/** A write, then every `mail` query is read again. */
export function useAct<T = unknown, V = unknown>(
  method: Method,
  path: string | ((v: V) => string),
  body?: (v: V) => unknown,
) {
  const mail = useMail();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: V) =>
      mail.send<T>(method, typeof path === 'function' ? path(v) : path, body ? body(v) : v),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mail'] }),
  });
}

const REASONS: Record<string, string> = {
  'send-suspended': "L'envoi est suspendu pour ce compte : un administrateur doit le rétablir.",
  'too-fast': 'Trop vite : attendez un instant avant de renvoyer.',
  'slot-taken': "Ce créneau vient d'être pris : choisissez-en un autre.",
  'too-late': 'Il est trop tard pour modifier ce rendez-vous.',
};

export function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const b = err.body as { message?: string | string[]; error?: string } | string | undefined;
    if (typeof b === 'object' && b?.error && REASONS[b.error]) return REASONS[b.error];
    if (err.status === 429) return REASONS['too-fast'];
    const m = typeof b === 'string' ? b : b?.message;
    return `${Array.isArray(m) ? m.join(' ; ') : (m ?? 'Erreur')} (${err.status})`;
  }
  return err instanceof Error ? err.message : String(err);
}

// ---- small helpers ----

export const initials = (name: string) =>
  name
    .split(/[\s.@]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');

export function Avatar({ name, size = 36 }: { name: string; size?: number }) {
  return (
    <span
      className="ml-avatar"
      style={{ width: size, height: size, fontSize: size * 0.36 }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="ml-empty">{children}</p>;
}

export const bytes = (n: number) =>
  n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(1).replace('.', ',')} Go`
    : n >= 1024 ** 2
      ? `${Math.round(n / 1024 ** 2)} Mo`
      : `${Math.max(1, Math.round(n / 1024))} Ko`;

export function shortDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString())
    return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (d.toDateString() === yesterday.toDateString()) return 'Hier';
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

export const longDate = (iso: string) =>
  new Date(iso).toLocaleString('fr-FR', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

/** Is the answer of a mutation or query a refusal worth showing? One line, under the form. */
export function ErrorLine({ error }: { error: unknown }) {
  return error ? (
    <p className="tk-error" role="alert">
      {errorText(error)}
    </p>
  ) : null;
}
