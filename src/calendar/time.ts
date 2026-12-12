import { addDays } from '../util';

/** The offset of a time zone from UTC at an instant, in minutes (Europe/Paris in July: 120). */
export function offsetMinutes(timeZone: string, at: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

export function validZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The instant of a wall-clock time in a zone: 'YYYY-MM-DD' and minutes since midnight. Tries the offset twice, as DST asks. */
export function zonedInstant(day: string, minutes: number, timeZone: string): Date {
  const naive = Date.parse(`${day}T00:00:00Z`) + minutes * 60_000;
  let guess = new Date(naive - offsetMinutes(timeZone, new Date(naive)) * 60_000);
  guess = new Date(naive - offsetMinutes(timeZone, guess) * 60_000);
  return guess;
}

/** The wall-clock day and minutes since midnight of an instant in a zone. */
export function wallClock(at: Date, timeZone: string): { day: string; minutes: number; weekday: number } {
  const local = new Date(at.getTime() + offsetMinutes(timeZone, at) * 60_000);
  return {
    day: local.toISOString().slice(0, 10),
    minutes: local.getUTCHours() * 60 + local.getUTCMinutes(),
    weekday: local.getUTCDay(),
  };
}

export interface Recurrence {
  freq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  interval?: number;
  byDay?: Array<'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA' | 'SU'>;
  until?: string | null;
  count?: number | null;
}

const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;
const MAX = 2000;

/** Every local start day of a series, from its first day, in order, up to `limitDay` (inclusive). */
function seriesDays(first: string, r: Recurrence, limitDay: string): string[] {
  const interval = Math.max(1, r.interval ?? 1);
  const out: string[] = [];
  const push = (d: string) => {
    if (d >= first && d <= limitDay) out.push(d);
  };
  const firstDate = new Date(`${first}T00:00:00Z`);
  if (r.freq === 'daily') {
    for (let d = first, i = 0; d <= limitDay && i < MAX; d = addDays(d, interval), i++) push(d);
  } else if (r.freq === 'weekly') {
    const days = r.byDay?.length ? r.byDay.map((x) => DAYS.indexOf(x)) : [firstDate.getUTCDay()];
    // Weeks start on Monday, as in France.
    const monday = addDays(first, -((firstDate.getUTCDay() + 6) % 7));
    for (let w = monday, i = 0; w <= limitDay && i < MAX; w = addDays(w, 7 * interval), i++)
      for (const dow of [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)))
        push(addDays(w, (dow + 6) % 7));
  } else if (r.freq === 'monthly') {
    for (let k = 0; k < MAX; k++) {
      const d = new Date(
        Date.UTC(firstDate.getUTCFullYear(), firstDate.getUTCMonth() + k * interval, firstDate.getUTCDate()),
      );
      if (d.getUTCDate() !== firstDate.getUTCDate()) continue; // no 31st in this month: skipped, as iCalendar says
      const day = d.toISOString().slice(0, 10);
      if (day > limitDay) break;
      push(day);
    }
  } else {
    for (let k = 0; k < MAX; k++) {
      const d = new Date(
        Date.UTC(firstDate.getUTCFullYear() + k * interval, firstDate.getUTCMonth(), firstDate.getUTCDate()),
      );
      if (d.getUTCDate() !== firstDate.getUTCDate()) continue;
      const day = d.toISOString().slice(0, 10);
      if (day > limitDay) break;
      push(day);
    }
  }
  return out;
}

export interface Occurrence {
  start: Date;
  end: Date;
}

/** The occurrences of a timed event that overlap [from, to): the first one when it does not repeat. */
export function expandTimed(
  start: Date,
  end: Date,
  timeZone: string,
  r: Recurrence | null,
  from: Date,
  to: Date,
): Occurrence[] {
  if (!r) return start < to && end > from ? [{ start, end }] : [];
  const wall = wallClock(start, timeZone);
  const length = end.getTime() - start.getTime();
  const horizon = new Date(Math.min(to.getTime(), r.until ? Date.parse(r.until) : Number.POSITIVE_INFINITY));
  const days = seriesDays(wall.day, r, addDays(wallClock(horizon, timeZone).day, 1));
  const out: Occurrence[] = [];
  let n = 0;
  for (const day of days) {
    const s = zonedInstant(day, wall.minutes, timeZone);
    n++;
    if (r.count && n > r.count) break;
    if (r.until && s.getTime() > Date.parse(r.until)) break;
    const e = new Date(s.getTime() + length);
    if (s < to && e > from) out.push({ start: s, end: e });
  }
  return out;
}

/** The same for an all-day event (dates, end exclusive). */
export function expandAllDay(
  startDate: string,
  endDate: string,
  r: Recurrence | null,
  fromDay: string,
  toDay: string,
): Array<{ start: string; end: string }> {
  const span = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000);
  if (!r) return startDate < toDay && endDate > fromDay ? [{ start: startDate, end: endDate }] : [];
  const days = seriesDays(
    startDate,
    r,
    r.until ? (r.until.slice(0, 10) < toDay ? r.until.slice(0, 10) : toDay) : toDay,
  );
  const out: Array<{ start: string; end: string }> = [];
  let n = 0;
  for (const d of days) {
    n++;
    if (r.count && n > r.count) break;
    const e = addDays(d, span);
    if (d < toDay && e > fromDay) out.push({ start: d, end: e });
  }
  return out;
}
