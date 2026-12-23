import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module';
import { AiModule } from '../ai/ai.module';
import { PaymentsModule } from '../payments/payments.module';
import { NotificationModule } from '../notification/notification.module';
import { BudService } from './bud.service';
import { BudController } from './bud.controller';
import { BudReviewScheduler } from './bud-review.scheduler';
import { BudUsageService } from './bud-usage.service';
import { BudContextService } from './bud-context.service';
import { BudSafetyService } from './bud-safety.service';
import { EmailModule } from '../email/email.module';
import { BudModerationService } from './bud-moderation.service';
import { BudSafetyController } from './bud-safety.controller';

@Module({
  imports: [DatabaseModule, AiModule, PaymentsModule, NotificationModule, EmailModule],
  controllers: [BudController, BudSafetyController],
  providers: [BudService, BudReviewScheduler, BudUsageService, BudContextService, BudSafetyService, BudModerationService],
  exports: [BudService],
})
export class BudModule {}
