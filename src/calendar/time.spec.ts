import { describe, expect, it } from 'vitest';
import { expandAllDay, expandTimed, offsetMinutes, zonedInstant } from './time';

describe('time zones', () => {
  it('knows Paris is +1 in winter and +2 in summer', () => {
    expect(offsetMinutes('Europe/Paris', new Date('2026-12-14T10:00:00Z'))).toBe(60);
    expect(offsetMinutes('Europe/Paris', new Date('2026-07-14T10:00:00Z'))).toBe(120);
  });

  it('finds the instant of a wall-clock time', () => {
    expect(zonedInstant('2026-12-14', 9 * 60, 'Europe/Paris').toISOString()).toBe('2026-12-14T08:00:00.000Z');
    expect(zonedInstant('2026-07-14', 9 * 60, 'Europe/Paris').toISOString()).toBe('2026-07-14T07:00:00.000Z');
  });
});

describe('recurrence', () => {
  const start = new Date('2026-10-26T08:00:00Z'); // a Monday, 09:00 in Paris
  const end = new Date('2026-10-26T09:00:00Z');

  it('keeps 09:00 in Paris across the change to winter time', () => {
    const occ = expandTimed(
      start,
      end,
      'Europe/Paris',
      { freq: 'weekly' },
      new Date('2026-10-26T00:00:00Z'),
      new Date('2026-11-10T00:00:00Z'),
    );
    expect(occ.map((o) => o.start.toISOString())).toEqual([
      '2026-10-26T08:00:00.000Z',
      '2026-11-02T08:00:00.000Z',
      '2026-11-09T08:00:00.000Z',
    ]);
    // The clocks went back on Sunday 25 October 2026: so the 26th is already winter. Next, a series over the spring change.
    const spring = expandTimed(
      new Date('2027-03-22T08:00:00Z'),
      new Date('2027-03-22T09:00:00Z'),
      'Europe/Paris',
      { freq: 'weekly' },
      new Date('2027-03-22T00:00:00Z'),
      new Date('2027-04-06T00:00:00Z'),
    );
    expect(spring.map((o) => o.start.toISOString())).toEqual([
      '2027-03-22T08:00:00.000Z',
      '2027-03-29T07:00:00.000Z',
      '2027-04-05T07:00:00.000Z',
    ]);
  });

  it('honours interval, byDay, count and until', () => {
    const w = expandTimed(
      start,
      end,
      'Europe/Paris',
      { freq: 'weekly', byDay: ['MO', 'WE'], count: 3 },
      new Date('2026-10-01T00:00:00Z'),
      new Date('2027-01-01T00:00:00Z'),
    );
    expect(w.map((o) => o.start.toISOString().slice(0, 10))).toEqual([
      '2026-10-26',
      '2026-10-28',
      '2026-11-02',
    ]);
    const d = expandTimed(
      start,
      end,
      'Europe/Paris',
      { freq: 'daily', interval: 2, until: '2026-10-31T00:00:00Z' },
      new Date('2026-10-01T00:00:00Z'),
      new Date('2027-01-01T00:00:00Z'),
    );
    expect(d.map((o) => o.start.toISOString().slice(8, 10))).toEqual(['26', '28', '30']);
  });

  it('skips a month without the 31st, and expands all-day series', () => {
    const m = expandTimed(
      new Date('2026-01-31T08:00:00Z'),
      new Date('2026-01-31T09:00:00Z'),
      'UTC',
      { freq: 'monthly', count: 3 },
      new Date('2026-01-01T00:00:00Z'),
      new Date('2026-12-31T00:00:00Z'),
    );
    expect(m.map((o) => o.start.toISOString().slice(0, 10))).toEqual([
      '2026-01-31',
      '2026-03-31',
      '2026-05-31',
    ]);
    const a = expandAllDay(
      '2026-12-14',
      '2026-12-15',
      { freq: 'daily', count: 3 },
      '2026-12-01',
      '2027-01-01',
    );
    expect(a).toEqual([
      { start: '2026-12-14', end: '2026-12-15' },
      { start: '2026-12-15', end: '2026-12-16' },
      { start: '2026-12-16', end: '2026-12-17' },
    ]);
  });
});
