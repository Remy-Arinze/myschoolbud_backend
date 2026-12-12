import { NotificationModule } from '../notification/notification.module';
import { EmailModule } from '../email/email.module';
import { PaymentsRenewalScheduler } from './payments-renewal.scheduler';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { DatabaseModule } from '../database/database.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';

@Module({
  imports: [ConfigModule, DatabaseModule, SubscriptionsModule, NotificationModule, EmailModule],
  controllers: [PaymentsController],
  providers: [PaymentsService, PaymentsRenewalScheduler],
  exports: [PaymentsService],
})
export class PaymentsModule {}

