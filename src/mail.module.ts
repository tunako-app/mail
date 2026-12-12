import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Access } from './access';
import { AdminController } from './admin/admin.controller';
import { Admin } from './admin/admin.service';
import { Aliases } from './admin/aliases.service';
import { Protection } from './admin/protection.service';
import { BookingController } from './booking/booking.controller';
import { Booking } from './booking/booking.service';
import { Availability } from './calendar/availability';
import { CalSync, StalwartHome } from './calendar/cal-sync';
import { CalendarController } from './calendar/calendar.controller';
import { Calendars } from './calendar/calendar.service';
import { Invitations } from './calendar/invitations';
import { Clock } from './clock';
import { InboundConsumers } from './consumers';
import { ContactSync } from './contacts/contact-sync';
import { ContactsController } from './contacts/contacts.controller';
import { Contacts } from './contacts/contacts.service';
import { CoreController } from './core.controller';
import { Directory } from './directory.service';
import { DnsLookup, Domains } from './domains.service';
import { Drive } from './drive';
import { MailExceptionFilter } from './filters';
import { IdClient } from './id-client';
import { Departures } from './jobs/departures.service';
import { Exports } from './jobs/exports.service';
import { Jobs } from './jobs/jobs';
import { Migrations, VaultSecrets } from './jobs/migrations.service';
import { Mailboxes } from './mailboxes.service';
import { Me } from './me.service';
import { Attachments } from './messages/attachments';
import { MailStore } from './messages/mail-store';
import { Messages } from './messages/messages.service';
import { Search } from './search.service';
import { Drafts } from './sending/drafts.service';
import { Limits } from './sending/limits';
import { TransactionalController } from './sending/transactional.controller';
import { Transactional } from './sending/transactional.service';
import { Settings } from './settings';
import { Stalwart } from './stalwart/stalwart';
import { TodoController } from './todo.controller';
import { Todo } from './todo.service';
import { Urns } from './urns';

@Module({
  controllers: [
    CoreController,
    AdminController,
    CalendarController,
    ContactsController,
    BookingController,
    TransactionalController,
    TodoController,
  ],
  providers: [
    { provide: APP_FILTER, useClass: MailExceptionFilter },
    Clock,
    Urns,
    Stalwart,
    MailStore,
    Settings,
    Access,
    Directory,
    Drive,
    IdClient,
    DnsLookup,
    Domains,
    Mailboxes,
    Attachments,
    Messages,
    Limits,
    Drafts,
    Me,
    Search,
    InboundConsumers,
    Admin,
    StalwartHome,
    CalSync,
    Calendars,
    Invitations,
    Availability,
    ContactSync,
    Contacts,
    Booking,
    Transactional,
    Protection,
    Todo,
    Aliases,
    Departures,
    Exports,
    Migrations,
    VaultSecrets,
    Jobs,
  ],
  exports: [
    Clock,
    Stalwart,
    MailStore,
    Mailboxes,
    Domains,
    Access,
    Messages,
    Drafts,
    Me,
    Limits,
    Settings,
    Directory,
    Drive,
  ],
})
export class MailModule {}
