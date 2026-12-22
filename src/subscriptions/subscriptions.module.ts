import { Module } from '@nestjs/common';
import { SubscriptionsController } from './subscriptions.controller';
import { SubscriptionsService } from './subscriptions.service';
import { SubscriptionPlansController } from './plans/plans.controller';
import { SubscriptionPlansService } from './plans/plans.service';
import { DatabaseModule } from '../database/database.module';
import { NotificationModule } from '../notification/notification.module';
import { SubscriptionBillingService } from './subscription-billing.service';
import { SubscriptionBillingScheduler } from './subscription-billing.scheduler';
import { SubscriptionAuditService } from './subscription-audit.service';
import { PlanPricingService } from './pricing/plan-pricing.service';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [DatabaseModule, NotificationModule, EmailModule],
  controllers: [SubscriptionsController, SubscriptionPlansController],
  providers: [
    SubscriptionsService,
    SubscriptionPlansService,
    SubscriptionBillingService,
    SubscriptionBillingScheduler,
    SubscriptionAuditService,
    PlanPricingService,
  ],
  exports: [
    SubscriptionsService,
    SubscriptionPlansService,
    SubscriptionBillingService,
    SubscriptionAuditService,
    PlanPricingService,
  ],
})
export class SubscriptionsModule { }

