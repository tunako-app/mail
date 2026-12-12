import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Response } from 'express';
import { DriveError } from './drive';
import { StalwartError } from './stalwart/stalwart';

/**
 * The few errors Nest does not turn into an answer by itself: a burst too quick gets its `Retry-After`; the mail
 * server or Drive refusing something is a 502 with our own words, never their text or their address.
 */
@Catch(HttpException, StalwartError, DriveError)
export class MailExceptionFilter implements ExceptionFilter {
  private readonly log = new Logger('Errors');

  catch(err: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (err instanceof HttpException) {
      const retry = (err.cause as { retryAfter?: number } | undefined)?.retryAfter;
      if (retry) res.setHeader('Retry-After', String(retry));
      const body = err.getResponse();
      res
        .status(err.getStatus())
        .json(typeof body === 'string' ? { statusCode: err.getStatus(), message: body } : body);
      return;
    }
    this.log.error(`${err instanceof Error ? err.message : err}`);
    const what = err instanceof DriveError ? 'Drive' : 'the mail server';
    res
      .status(HttpStatus.BAD_GATEWAY)
      .json({ statusCode: 502, error: 'upstream', message: `${what} refused the request` });
  }
}
