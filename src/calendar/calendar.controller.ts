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
import { asBody } from '../util';
import { Availability } from './availability';
import { Calendars } from './calendar.service';

@Controller()
export class CalendarController {
  constructor(
    private readonly calendars: Calendars,
    private readonly availability: Availability,
  ) {}

  @Get('calendars')
  list(@CurrentUser() user: AuthUser) {
    return this.calendars.list(user.id);
  }

  @Post('calendars')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.calendars.create(user.id, asBody(body));
  }

  @Patch('calendars/:id')
  patch(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.calendars.patch(user.id, id, asBody(body));
  }

  @Delete('calendars/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.calendars.remove(user.id, id);
  }

  @Get('calendars/:id/shares')
  shares(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calendars.shares(user.id, id);
  }

  @Put('calendars/:id/shares')
  setShares(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.calendars.setShares(user.id, id, body);
  }

  @Get('events')
  events(@CurrentUser() user: AuthUser, @Query() q: Record<string, string>) {
    return this.calendars.between(user.id, q);
  }

  @Post('events')
  createEvent(@CurrentUser() user: AuthUser, @Headers('authorization') auth: string, @Body() body: unknown) {
    return this.calendars.createEvent(user.id, auth, asBody(body));
  }

  @Get('events/:id')
  event(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calendars.getEvent(user.id, id);
  }

  @Patch('events/:id')
  updateEvent(
    @CurrentUser() user: AuthUser,
    @Headers('authorization') auth: string,
    @Param('id') id: string,
    @Body() body: unknown,
    @Query('scope') scope?: string,
    @Query('sendUpdates') send?: string,
  ) {
    return this.calendars.updateEvent(user.id, auth, id, asBody(body), scope ?? 'all', send !== 'false');
  }

  @Delete('events/:id')
  @HttpCode(204)
  async cancelEvent(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query('scope') scope?: string,
    @Query('sendUpdates') send?: string,
  ) {
    await this.calendars.cancelEvent(user.id, id, scope ?? 'all', send !== 'false');
  }

  @Post('events/:id/rsvp')
  @HttpCode(200)
  rsvp(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.calendars.rsvp(user.id, id, asBody(body));
  }

  @Post('events/:id/call')
  @HttpCode(200)
  addCall(@CurrentUser() user: AuthUser, @Headers('authorization') auth: string, @Param('id') id: string) {
    return this.calendars.addCall(user.id, auth, id);
  }

  @Delete('events/:id/call')
  removeCall(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.calendars.removeCall(user.id, id);
  }

  @Post('events/:id/links')
  addLink(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.calendars.addLink(user.id, id, asBody(body));
  }

  @Delete('events/:id/links/:linkId')
  @HttpCode(204)
  async removeLink(@CurrentUser() user: AuthUser, @Param('id') id: string, @Param('linkId') linkId: string) {
    await this.calendars.removeLink(user.id, id, linkId);
  }

  @Post('availability')
  @HttpCode(200)
  busy(@Body() body: unknown) {
    return this.availability.busy(asBody(body));
  }

  @Post('availability/suggestions')
  @HttpCode(200)
  suggest(@Body() body: unknown) {
    return this.availability.suggest(asBody(body));
  }
}
