import { NotificationModule } from '../notification/notification.module';
import { EmailModule } from '../email/email.module';
import { PaymentsRenewalScheduler } from './payments-renewal.scheduler';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PaymentsController } from './payments.controller';
import { PaymentsService } from './payments.service';
import { DatabaseModule } from '../database/database.module';
import { SubscriptionsModule } from '../subscriptions/subscriptions.module';
import { TermBillingService } from './term-billing/term-billing.service';
import { TermBillingScheduler } from './term-billing/term-billing.scheduler';
import { TermBillingController } from './term-billing/term-billing.controller';
import { BudBundleService } from '../bud/bud-bundle.service';

@Module({
  imports: [ConfigModule, DatabaseModule, SubscriptionsModule, NotificationModule, EmailModule],
  controllers: [PaymentsController, TermBillingController],
  providers: [PaymentsService, PaymentsRenewalScheduler, TermBillingService, TermBillingScheduler, BudBundleService],
  exports: [PaymentsService, TermBillingService],
})
export class PaymentsModule {}

