import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { type AuthUser, CurrentUser, TUNAKO_CONFIG, type TunakoConfig } from '@tunako/nest';
import { Access } from './access';
import { Domains } from './domains.service';
import { Mailboxes, type MemberInput } from './mailboxes.service';
import { Me } from './me.service';
import { Messages, type ThreadQuery } from './messages/messages.service';
import { Search } from './search.service';
import { Drafts } from './sending/drafts.service';
import { Settings } from './settings';
import { asBody, bad, forbidden } from './util';

/** The mailbox side of the API: mailboxes, folders, conversations, drafts, and what a person sets for themselves. */
@Controller()
export class CoreController {
  constructor(
    private readonly boxes: Mailboxes,
    private readonly messages: Messages,
    private readonly drafts: Drafts,
    private readonly me: Me,
    private readonly settings: Settings,
    private readonly domains: Domains,
    private readonly access: Access,
    private readonly search: Search,
    @Inject(TUNAKO_CONFIG) private readonly cfg: TunakoConfig,
  ) {}

  @Get('config')
  async config() {
    const s = await this.settings.admin();
    const primary = await this.domains.primary();
    const host = process.env.MAIL_SERVER_HOST ?? `mail.${primary?.name ?? 'example.org'}`;
    return {
      maxAttachmentBytes: s.maxAttachmentBytes,
      defaultQuotaBytes: s.defaultQuotaBytes,
      ...(primary ? { primaryDomain: primary.name } : {}),
      forbidExternalRedirect: s.forbidExternalRedirect,
      clientAccess: [
        { protocol: 'imap', host, port: 993, security: 'tls' },
        { protocol: 'smtp', host, port: 465, security: 'tls' },
        { protocol: 'caldav', host, port: 443, security: 'https' },
        { protocol: 'carddav', host, port: 443, security: 'https' },
      ],
      bookingBaseUrl: this.cfg.appUrls.mail,
    };
  }

  // ---- mailboxes ----

  @Get('mailboxes')
  async mailboxes(@CurrentUser() user: AuthUser) {
    const usage = await this.boxes.usages();
    return Promise.all((await this.boxes.visibleTo(user.id)).map((b) => this.boxes.view(b, user.id, usage)));
  }

  @Get('mailboxes/:id')
  async mailbox(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.boxes.view(await this.boxes.viewable(user.id, id), user.id, undefined, true);
  }

  @Get('mailboxes/:id/members')
  async members(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const box = await this.boxes.viewable(user.id, id);
    if (box.kind === 'personal') bad('a personal mailbox has no members');
    return (await this.boxes.members(id)).map((m) => ({
      subjectType: m.subject_type,
      subjectId: m.subject_id,
      role: m.role,
    }));
  }

  @Put('mailboxes/:id/members')
  async setMembers(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const box = await this.boxes.byId(id);
    const admin = await this.access.isAdmin(user.id);
    if (!box || !((await this.access.mayManage(user.id, id)) || admin)) return forbidden();
    if (!Array.isArray(body)) bad('a list of members is expected');
    const members = await this.boxes.setMembers(box, body as MemberInput[], user.id);
    return members.map((m) => ({ subjectType: m.subject_type, subjectId: m.subject_id, role: m.role }));
  }

  // ---- folders ----

  @Get('mailboxes/:id/folders')
  folders(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.folders(user.id, id);
  }

  @Post('mailboxes/:id/folders')
  createFolder(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const b = asBody(body);
    if (typeof b.name !== 'string' || !b.name.trim()) bad('name is required');
    return this.messages.createFolder(
      user.id,
      id,
      (b.name as string).trim(),
      (b.parentId as string | null) ?? null,
    );
  }

  @Patch('folders/:id')
  updateFolder(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const b = asBody(body);
    return this.messages.updateFolder(user.id, id, {
      name: typeof b.name === 'string' ? b.name.trim() : undefined,
      parentId: b.parentId as string | null | undefined,
    });
  }

  @Delete('folders/:id')
  @HttpCode(204)
  async deleteFolder(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.messages.deleteFolder(user.id, id);
  }

  // ---- conversations and messages ----

  @Get('mailboxes/:id/threads')
  threads(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query() q: ThreadQuery) {
    return this.messages.threads(user.id, id, q);
  }

  @Get('threads/:id')
  thread(@CurrentUser() user: AuthUser, @Param('id') id: string, @Headers('authorization') auth: string) {
    return this.messages.thread(user.id, id, auth);
  }

  @Post('thread-actions')
  @HttpCode(200)
  act(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.messages.act(user.id, asBody(body) as never);
  }

  @Post('threads/:id/reference')
  @HttpCode(200)
  reference(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.messages.makeCitable(user.id, id);
  }

  @Get('messages/:id')
  message(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('showImages') show: string,
    @Headers('authorization') auth: string,
  ) {
    return this.messages.message(user.id, id, show === 'true', auth);
  }

  // ---- drafts ----

  @Post('drafts')
  createDraft(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.drafts.create(user.id, asBody(body) as never);
  }

  @Get('drafts/:id')
  draft(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.drafts.get(user.id, id);
  }

  @Put('drafts/:id')
  saveDraft(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.drafts.save(user.id, id, asBody(body));
  }

  @Delete('drafts/:id')
  @HttpCode(204)
  async deleteDraft(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.drafts.remove(user.id, id);
  }

  @Post('drafts/:id/attachments')
  attach(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') auth: string,
  ) {
    return this.drafts.attach(user.id, auth, id, asBody(body));
  }

  @Delete('drafts/:id/attachments/:attachmentId')
  @HttpCode(204)
  async detach(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    await this.drafts.detach(user.id, id, attachmentId);
  }

  @Post('drafts/:id/send')
  @HttpCode(200)
  send(@CurrentUser() user: AuthUser, @Param('id') id: string, @Headers('authorization') auth: string) {
    return this.drafts.send(user.id, auth, id);
  }

  // ---- what a person sets for themselves ----

  @Get('identities')
  identities(@CurrentUser() user: AuthUser) {
    return this.me.identities(user.id);
  }

  @Put('identities/:id/signature')
  signature(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const b = asBody(body);
    if (typeof b.html !== 'string' || b.html.length > 20000)
      bad('html is required (20000 characters at most)');
    return this.me.setSignature(user.id, id, b.html as string);
  }

  @Get('me/settings')
  getSettings(@CurrentUser() user: AuthUser) {
    return this.me.getSettings(user.id);
  }

  @Put('me/settings')
  setSettings(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.me.setSettings(user.id, asBody(body));
  }

  @Get('me/rules')
  rules(@CurrentUser() user: AuthUser) {
    return this.me.rules(user.id);
  }

  @Post('me/rules')
  createRule(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.me.createRule(user.id, asBody(body));
  }

  @Put('me/rules-order')
  orderRules(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.me.orderRules(user.id, asBody(body).ids as string[]);
  }

  @Put('me/rules/:id')
  updateRule(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.me.updateRule(user.id, id, asBody(body));
  }

  @Delete('me/rules/:id')
  @HttpCode(204)
  async deleteRule(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.me.deleteRule(user.id, id);
  }

  @Get('me/auto-reply')
  autoReply(@CurrentUser() user: AuthUser) {
    return this.me.autoReply(user.id);
  }

  @Put('me/auto-reply')
  setAutoReply(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.me.setAutoReply(user.id, asBody(body));
  }

  @Get('me/app-passwords')
  appPasswords(@CurrentUser() user: AuthUser) {
    return this.me.appPasswords(user.id);
  }

  @Post('me/app-passwords')
  createAppPassword(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.me.createAppPassword(user.id, asBody(body).name as string);
  }

  @Delete('me/app-passwords/:id')
  @HttpCode(204)
  async revokeAppPassword(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.me.revokeAppPassword(user.id, id);
  }

  // ---- search ----

  @Get('search')
  searchAll(
    @CurrentUser() user: AuthUser,
    @Query('q') q: string,
    @Query('types') types?: string,
    @Query('limit') limit?: string,
  ) {
    if (!q?.trim()) bad('q is required');
    return this.search.run(
      user.id,
      q.trim(),
      types?.split(',').filter(Boolean),
      Math.min(50, Math.max(1, Number(limit ?? 20) || 20)),
    );
  }
}
