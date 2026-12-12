import { Body, Controller, Delete, Get, HttpCode, Ip, Param, Patch, Post, Query } from '@nestjs/common';
import { type AuthUser, CurrentUser, Public } from '@tunako/nest';
import { asBody } from '../util';
import { Booking } from './booking.service';

@Controller()
export class BookingController {
  constructor(private readonly booking: Booking) {}

  @Get('booking-pages')
  list(@CurrentUser() user: AuthUser) {
    return this.booking.list(user.id);
  }

  @Post('booking-pages')
  create(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.booking.create(user.id, asBody(body));
  }

  @Get('booking-pages/:id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.booking.get(user.id, id);
  }

  @Patch('booking-pages/:id')
  patch(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.booking.patch(user.id, id, asBody(body));
  }

  @Delete('booking-pages/:id')
  @HttpCode(204)
  async remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.booking.remove(user.id, id);
  }

  @Get('booking-pages/:id/bookings')
  bookings(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.booking.bookings(user.id, id, q);
  }

  // ---- public: no sign-in ----

  @Public()
  @Get('public/booking-pages/:slug')
  publicPage(@Ip() ip: string, @Param('slug') slug: string) {
    return this.booking.publicPage(ip, slug);
  }

  @Public()
  @Get('public/booking-pages/:slug/slots')
  slots(
    @Ip() ip: string,
    @Param('slug') slug: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.booking.publicSlots(ip, slug, from, to);
  }

  @Public()
  @Post('public/booking-pages/:slug/bookings')
  book(@Ip() ip: string, @Param('slug') slug: string, @Body() body: unknown) {
    return this.booking.book(ip, slug, asBody(body));
  }

  @Public()
  @Get('public/bookings/:token')
  one(@Ip() ip: string, @Param('token') token: string) {
    return this.booking.publicBooking(ip, token);
  }

  @Public()
  @Post('public/bookings/:token/cancel')
  @HttpCode(200)
  cancel(@Ip() ip: string, @Param('token') token: string) {
    return this.booking.cancel(ip, token);
  }

  @Public()
  @Post('public/bookings/:token/reschedule')
  @HttpCode(200)
  reschedule(@Ip() ip: string, @Param('token') token: string, @Body() body: unknown) {
    return this.booking.reschedule(ip, token, asBody(body));
  }
}
