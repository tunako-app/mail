import { Injectable } from '@nestjs/common';
import { dayOf } from './util';

/** The current moment, replaceable in tests so a French accrual or a start date can be tested on any day. */
@Injectable()
export class Clock {
  private fixed: Date | null = null;

  now(): Date {
    return this.fixed ?? new Date();
  }

  today(): string {
    return dayOf(this.now());
  }

  /** Tests only: freeze the clock (null releases it). */
  freeze(at: Date | string | null): void {
    this.fixed = at === null ? null : new Date(at);
  }
}
