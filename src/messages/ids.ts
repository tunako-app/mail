import { BadRequestException } from '@nestjs/common';

/**
 * A folder, thread or message of the API is `<mailbox uuid>_<id in the mail server>`: the id alone tells which
 * mailbox to check the caller's right against, with no table of messages on our side. A uuid has no `_`.
 */
export const ref = (mailboxId: string, jmapId: string): string => `${mailboxId}_${jmapId}`;

export function unref(composite: string): { mailboxId: string; jmapId: string } {
  const i = composite.indexOf('_');
  if (i < 36 || i === composite.length - 1) throw new BadRequestException('not a valid id');
  return { mailboxId: composite.slice(0, i), jmapId: composite.slice(i + 1) };
}

/** Does the string look like one of ours? Anything else is an unknown id (a 403, never a hint). */
export const looksLikeRef = (s: string): boolean => s.indexOf('_') >= 36;
