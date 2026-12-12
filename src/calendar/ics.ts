export interface IcsEvent {
  uid: string;
  title: string;
  description?: string | null;
  location?: string | null;
  allDay: boolean;
  start: Date | string; // a date (YYYY-MM-DD) for all-day
  end: Date | string;
  recurrence?: {
    freq: string;
    interval?: number;
    byDay?: string[];
    until?: string | null;
    count?: number | null;
  } | null;
  organizer?: { email: string; name?: string | null } | null;
  attendees?: Array<{ email: string; name?: string | null; response?: string; optional?: boolean }>;
  sequence?: number;
  url?: string | null;
  cancelled?: boolean;
}

const esc = (s: string) =>
  s.replace(/\\/g, '\\\\').replace(/;/g, ';').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const utc = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
const day = (s: string) => s.replace(/-/g, '');

/** Folds a line at 75 octets, as RFC 5545 asks. */
function fold(line: string): string {
  const out: string[] = [];
  let rest = line;
  while (Buffer.byteLength(rest) > 75) {
    let cut = 74;
    while (Buffer.byteLength(rest.slice(0, cut)) > 74) cut--;
    out.push(rest.slice(0, cut));
    rest = ` ${rest.slice(cut)}`;
  }
  out.push(rest);
  return out.join('\r\n');
}

const PART: Record<string, string> = {
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
  'needs-action': 'NEEDS-ACTION',
};
const DOW: Record<string, string> = { MO: 'MO', TU: 'TU', WE: 'WE', TH: 'TH', FR: 'FR', SA: 'SA', SU: 'SU' };

export function vevent(e: IcsEvent): string[] {
  const lines = ['BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${utc(new Date())}`, `SEQUENCE:${e.sequence ?? 0}`];
  if (e.allDay)
    lines.push(`DTSTART;VALUE=DATE:${day(e.start as string)}`, `DTEND;VALUE=DATE:${day(e.end as string)}`);
  else lines.push(`DTSTART:${utc(e.start as Date)}`, `DTEND:${utc(e.end as Date)}`);
  lines.push(`SUMMARY:${esc(e.title)}`);
  if (e.description) lines.push(`DESCRIPTION:${esc(e.description)}`);
  if (e.location) lines.push(`LOCATION:${esc(e.location)}`);
  if (e.url) lines.push(`URL:${e.url}`);
  if (e.recurrence) {
    const r = e.recurrence;
    const rule = [`FREQ=${r.freq.toUpperCase()}`];
    if (r.interval && r.interval > 1) rule.push(`INTERVAL=${r.interval}`);
    if (r.byDay?.length) rule.push(`BYDAY=${r.byDay.map((d) => DOW[d] ?? d).join(',')}`);
    if (r.until) rule.push(`UNTIL=${utc(new Date(r.until))}`);
    else if (r.count) rule.push(`COUNT=${r.count}`);
    lines.push(`RRULE:${rule.join(';')}`);
  }
  if (e.organizer)
    lines.push(`ORGANIZER;CN=${esc(e.organizer.name ?? e.organizer.email)}:mailto:${e.organizer.email}`);
  for (const a of e.attendees ?? [])
    lines.push(
      `ATTENDEE;CN=${esc(a.name ?? a.email)};PARTSTAT=${PART[a.response ?? 'needs-action']};ROLE=${a.optional ? 'OPT-PARTICIPANT' : 'REQ-PARTICIPANT'};RSVP=TRUE:mailto:${a.email}`,
    );
  lines.push(`STATUS:${e.cancelled ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT');
  return lines;
}

/** An iCalendar object: `method` makes it an iTIP message (REQUEST, CANCEL, REPLY), none makes it a plain file. */
export function calendar(events: IcsEvent[], method?: 'REQUEST' | 'CANCEL' | 'REPLY'): string {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Tunako//Mail//FR', 'CALSCALE:GREGORIAN'];
  if (method) lines.push(`METHOD:${method}`);
  for (const e of events) lines.push(...vevent(e));
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}

export interface VCard {
  name: string;
  emails?: Array<{ address: string; label?: string }>;
  phones?: Array<{ number: string; label?: string }>;
  organization?: string | null;
  jobTitle?: string | null;
  notes?: string | null;
}

export function vcard(c: VCard): string {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', `FN:${esc(c.name)}`, `N:${esc(c.name)};;;;`];
  for (const e of c.emails ?? [])
    lines.push(`EMAIL${e.label ? `;TYPE=${e.label.toUpperCase()}` : ''}:${e.address}`);
  for (const p of c.phones ?? [])
    lines.push(`TEL${p.label ? `;TYPE=${p.label.toUpperCase()}` : ''}:${p.number}`);
  if (c.organization) lines.push(`ORG:${esc(c.organization)}`);
  if (c.jobTitle) lines.push(`TITLE:${esc(c.jobTitle)}`);
  if (c.notes) lines.push(`NOTE:${esc(c.notes)}`);
  lines.push('END:VCARD');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
