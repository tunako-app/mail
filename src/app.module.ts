import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { TunakoModule } from '@tunako/nest';
import { MailCards } from './cards';
import { MailModule } from './mail.module';

@Module({
  imports: [
    TunakoModule.forRoot({
      app: 'mail',
      migrationsDir: join(__dirname, '..', 'migrations'),
      cards: MailCards,
    }),
    MailModule,
  ],
})
export class AppModule {}
