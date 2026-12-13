import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Param, Post } from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import { decodeJwt } from 'jose';
import { Access } from '../access';
import { asBody } from '../util';
import { Transactional } from './transactional.service';

/** The app roles of a token the guard has already verified: the kit does not expose them yet (a candidate for it). */
function appRoles(authorization: string): string[] {
  try {
    const roles = decodeJwt(authorization.replace(/^Bearer\s+/i, '')).app_roles;
    return Array.isArray(roles) ? roles.filter((r): r is string => typeof r === 'string') : [];
  } catch {
    return [];
  }
}

@Controller('transactional')
export class TransactionalController {
  constructor(
    private readonly queue: Transactional,
    private readonly access: Access,
  ) {}

  @Post()
  @HttpCode(202)
  async send(@CurrentUser() user: AuthUser, @Headers('authorization') auth: string, @Body() body: unknown) {
    if (user.kind !== 'service' || !appRoles(auth).includes('mail:sender'))
      throw new ForbiddenException('a service account with the mail:sender role is needed');
    // A service account that may act for a user in Drive reads the attachments as the sender, whose files they are.
    return this.queue.enqueue(user.id, auth, asBody(body), appRoles(auth).includes('drive:act-as'));
  }

  @Get(':id')
  async status(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.queue.get(user.id, await this.access.isAdmin(user.id), id);
  }
}
