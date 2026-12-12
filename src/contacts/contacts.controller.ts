import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { type AuthUser, CurrentUser } from '@tunako/nest';
import type { Response } from 'express';
import { asBody, bad } from '../util';
import { Contacts } from './contacts.service';

@Controller()
export class ContactsController {
  constructor(private readonly contacts: Contacts) {}

  @Get('addressbooks')
  books(@CurrentUser() user: AuthUser) {
    return this.contacts.books(user.id);
  }

  @Post('addressbooks')
  createBook(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.contacts.createBook(user.id, asBody(body));
  }

  @Patch('addressbooks/:id')
  renameBook(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.contacts.renameBook(user.id, id, asBody(body));
  }

  @Delete('addressbooks/:id')
  @HttpCode(204)
  async deleteBook(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.contacts.deleteBook(user.id, id);
  }

  @Put('addressbooks/:id/shares')
  shares(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.contacts.setShares(user.id, id, body);
  }

  @Get('addressbooks/:id/groups')
  groups(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.contacts.groups(user.id, id);
  }

  @Post('addressbooks/:id/groups')
  createGroup(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.contacts.createGroup(user.id, id, asBody(body));
  }

  @Put('contact-groups/:id')
  updateGroup(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.contacts.updateGroup(user.id, id, asBody(body));
  }

  @Delete('contact-groups/:id')
  @HttpCode(204)
  async deleteGroup(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.contacts.deleteGroup(user.id, id);
  }

  @Get('contacts')
  list(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    return this.contacts.list(user.id, q);
  }

  /** 201 for a new contact, 200 when the `source` already existed and was updated (the CRM's idempotent mirror). */
  @Post('contacts')
  async create(
    @CurrentUser() user: AuthUser,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.contacts.create(user.id, user.kind === 'service', asBody(body));
    res.status(r.created ? 201 : 200);
    return r.contact;
  }

  @Get('contact-suggestions')
  suggest(@CurrentUser() user: AuthUser, @Query('q') q: string, @Query('limit') limit?: string) {
    if (!q?.trim()) bad('q is required');
    return this.contacts.suggest(user.id, q.trim(), Math.min(20, Math.max(1, Number(limit ?? 8) || 8)));
  }

  @Get('contacts/:id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.contacts.get(user.id, id);
  }

  @Patch('contacts/:id')
  patch(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.contacts.patch(user.id, user.kind === 'service', id, asBody(body));
  }

  @Delete('contacts/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.contacts.remove(user.id, user.kind === 'service', id);
  }
}
