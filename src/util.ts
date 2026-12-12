import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { QueryResult, QueryResultRow } from 'pg';

/** Anything that runs a query: the pool (`Db`) or the client of a transaction. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export const newId = (): string => randomUUID();

// ---- request validation: a few plain checks, no schema library ----

export function bad(message: string): never {
  throw new BadRequestException(message);
}

export type Body = Record<string, unknown>;

export function asBody(value: unknown): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return bad('a JSON object is expected');
  return value as Body;
}

export function str(b: Body, key: string, required = false): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || (required && v.trim() === '')) return bad(`${key} must be a non-empty string`);
  return v.trim();
}

export function oneOf<T extends string>(
  b: Body,
  key: string,
  allowed: readonly T[],
  required = false,
): T | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || !allowed.includes(v as T))
    return bad(`${key} must be one of ${allowed.join(', ')}`);
  return v as T;
}

export function bool(b: Body, key: string): boolean | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') return bad(`${key} must be true or false`);
  return v;
}

export function num(b: Body, key: string, required = false): number | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return bad(`${key} must be a number`);
  return v;
}

export function date(b: Body, key: string, required = false): string | undefined {
  const v = str(b, key, required);
  if (v === undefined) return undefined;
  if (!isDay(v)) return bad(`${key} must be a date (YYYY-MM-DD)`);
  return v;
}

export function strings(b: Body, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    return bad(`${key} must be a list of strings`);
  return v as string[];
}

/** True when the key is present in the body, even as null (a PATCH clears a field with null). */
export const has = (b: Body, key: string): boolean => key in b;

// ---- calendar days as 'YYYY-MM-DD' strings, computed in UTC so no time zone moves them ----

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(s: string): boolean {
  if (!DAY_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const dayOf = (d: Date): string => d.toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return dayOf(d);
}

/** 0 = Sunday ... 6 = Saturday. */
export const weekday = (day: string): number => new Date(`${day}T00:00:00Z`).getUTCDay();

export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to && out.length < 800; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The calendar day of an instant in a time zone (the site's), UTC when none. */
export function dayInZone(instant: Date, timeZone?: string | null): string {
  if (!timeZone) return dayOf(instant);
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(instant);
  } catch {
    return dayOf(instant);
  }
}

export const round1 = (n: number): number => Math.round(n * 100) / 100;

// ---- shared small helpers of this app ----

export function forbidden(message: string = 'not allowed'): never {
  throw new ForbiddenException(message);
}

export function missing(message: string = 'not found'): never {
  throw new NotFoundException(message);
}

export function conflict(message: string): never {
  throw new ConflictException(message);
}

/** A page cursor is the offset, in text: opaque to the client, trivial to decode. */
export const cursorOf = (offset: number): string => Buffer.from(String(offset)).toString('base64url');
export const offsetOf = (cursor?: string): number => {
  const n = Number(cursor ? Buffer.from(cursor, 'base64url').toString() : 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

export const EMAIL = /^[^\s@<>()"]+@[^\s@<>()"]+\.[^\s@<>()"]+$/;
export const isEmail = (s: unknown): s is string => typeof s === 'string' && EMAIL.test(s);

/** `Élodie Marie-Hélène` becomes `elodie.marie-helene`: the part of a work address before the @. */
export function slugName(name: string): string {
  const parts = name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/\s+/)
    .map((p) => p.replace(/[^a-z0-9-]/g, ''))
    .filter(Boolean);
  return parts.join('.') || 'user';
}

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
