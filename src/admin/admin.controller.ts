import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import { Access } from '../access';
import { Domains } from '../domains.service';
import { Departures } from '../jobs/departures.service';
import { Exports } from '../jobs/exports.service';
import { Migrations } from '../jobs/migrations.service';
import { Mailboxes } from '../mailboxes.service';
import { Transactional } from '../sending/transactional.service';
import { Settings } from '../settings';
import { asBody, missing } from '../util';
import { Admin } from './admin.service';
import { Aliases } from './aliases.service';
import { Protection } from './protection.service';

/** `/api/admin/*`: every call starts by asking OpenFGA whether the caller is an administrator. */
@Controller('admin')
export class AdminController {
  constructor(
    private readonly admin: Admin,
    private readonly access: Access,
    private readonly settings: Settings,
    private readonly domains: Domains,
    private readonly boxes: Mailboxes,
    private readonly aliases: Aliases,
    private readonly queue: Transactional,
    private readonly protection: Protection,
    private readonly departures: Departures,
    private readonly migrations: Migrations,
    private readonly exports: Exports,
  ) {}

  @Get('settings')
  async getSettings(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.settings.admin();
  }

  @Put('settings')
  async setSettings(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.admin.saveSettings(user.id, asBody(body));
  }

  // ---- domains ----

  @Get('domains')
  async listDomains(@CurrentUser() user: AuthUser, @Headers('authorization') auth: string) {
    await this.access.requireAdmin(user.id);
    return this.domains.list(auth);
  }

  @Put('domains/:name')
  async setDomain(
    @CurrentUser() user: AuthUser,
    @Param('name') name: string,
    @Body() body: unknown,
    @Headers('authorization') auth: string,
  ) {
    await this.access.requireAdmin(user.id);
    const b = asBody(body);
    const result = await this.domains.set(auth, name, {
      mailEnabled: b.mailEnabled as boolean | undefined,
      primary: b.primary as boolean | undefined,
    });
    await this.admin.journal('domain.changed', user.id, null, { name, ...b });
    return result;
  }

  @Get('domains/:name/dns')
  async dns(@CurrentUser() user: AuthUser, @Param('name') name: string) {
    await this.access.requireAdmin(user.id);
    return this.domains.records(name);
  }

  @Post('domains/:name/dns')
  @HttpCode(200)
  async checkDns(@CurrentUser() user: AuthUser, @Param('name') name: string) {
    await this.access.requireAdmin(user.id);
    return this.domains.check(name);
  }

  // ---- mailboxes ----

  @Get('mailboxes')
  async listMailboxes(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    await this.access.requireAdmin(user.id);
    return this.admin.listMailboxes(q);
  }

  @Post('mailboxes')
  async provision(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.admin.provision(user.id, asBody(body));
  }

  @Patch('mailboxes/:id')
  async patchMailbox(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.admin.patchMailbox(id, asBody(body));
  }

  @Delete('mailboxes/:id')
  @HttpCode(204)
  async deleteMailbox(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    if (!(await this.boxes.byId(id))) return missing();
    await this.boxes.deleteShared(id, user.id);
  }

  @Post('shared-mailboxes')
  async createShared(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.admin.createShared(user.id, asBody(body));
  }

  // ---- sending ----

  @Get('send-suspensions')
  async suspensions(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.admin.suspensions();
  }

  @Delete('send-suspensions/:userId')
  @HttpCode(204)
  async restore(@CurrentUser() user: AuthUser, @Param('userId') userId: string) {
    await this.access.requireAdmin(user.id);
    await this.admin.restore(user.id, userId);
  }

  @Get('audit')
  async audit(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    await this.access.requireAdmin(user.id);
    return this.admin.audit(q);
  }

  // ---- aliases and lists ----

  @Get('aliases')
  async listAliases(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.aliases.list();
  }

  @Post('aliases')
  async createAlias(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.aliases.create(user.id, asBody(body));
  }

  @Put('aliases/:id')
  async updateAlias(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.aliases.update(user.id, id, asBody(body));
  }

  @Delete('aliases/:id')
  @HttpCode(204)
  async deleteAlias(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    await this.aliases.remove(user.id, id);
  }

  // ---- the queue and the filter ----

  @Get('queue')
  async queueState(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.queue.queueState();
  }

  @Get('quarantine')
  async quarantine(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    await this.access.requireAdmin(user.id);
    return this.protection.quarantine(user.id, q);
  }

  @Post('quarantine/:id/release')
  @HttpCode(204)
  async release(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    await this.protection.release(user.id, id);
  }

  @Delete('quarantine/:id')
  @HttpCode(204)
  async discard(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    await this.protection.discard(user.id, id);
  }

  @Get('sender-rules')
  async senderRules(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.protection.rules();
  }

  @Put('sender-rules')
  async setSenderRules(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    await this.access.requireAdmin(user.id);
    return this.protection.setRules(user.id, asBody(body));
  }

  // ---- departures, migration, export ----

  @Get('departures')
  async listDepartures(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.departures.list();
  }

  @Get('migrations')
  async listMigrations(@CurrentUser() user: AuthUser) {
    await this.access.requireAdmin(user.id);
    return this.migrations.list();
  }

  @Post('migrations')
  @HttpCode(202)
  async startMigration(
    @CurrentUser() user: AuthUser,
    @Headers('authorization') auth: string,
    @Body() body: unknown,
  ) {
    await this.access.requireAdmin(user.id);
    return this.migrations.start(user.id, auth, asBody(body));
  }

  @Get('migrations/:id')
  async getMigration(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    return this.migrations.get(id);
  }

  @Post('migrations/:id/mailboxes/:userId/retry')
  @HttpCode(202)
  async retryMigration(
    @CurrentUser() user: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Param('userId') userId: string,
  ) {
    await this.access.requireAdmin(user.id);
    await this.migrations.retry(id, userId, auth);
    return this.migrations.get(id);
  }

  @Post('exports')
  @HttpCode(202)
  async startExport(
    @CurrentUser() user: AuthUser,
    @Headers('authorization') auth: string,
    @Body() body: unknown,
  ) {
    await this.access.requireAdmin(user.id);
    return this.exports.start(user.id, auth, asBody(body));
  }

  @Get('exports/:id')
  async getExport(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.access.requireAdmin(user.id);
    return this.exports.get(id);
  }
}
