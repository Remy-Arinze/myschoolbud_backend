import { FeeOnlineService } from './fee-online.service';
import { SchoolbudLineService } from './schoolbud-line/schoolbud-line.service';
import { PlanPricingService } from '../subscriptions/pricing/plan-pricing.service';
import { PortalsModule } from '../portals/portals.module';
import { BursaryInsightsController } from './bursary-insights.controller';
import { FinanceInsightsService } from './finance-insights.service';
import { NotificationModule } from '../notification/notification.module';
import { EmailModule } from '../email/email.module';
import { SchoolSettingsModule } from '../school-settings/school-settings.module';
import { FeeRemindersService } from './fee-reminders.service';
import { BursaryNotifierService } from './bursary-notifier.service';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { CloudinaryModule } from '../storage/cloudinary/cloudinary.module';
import { BursaryAdminController } from './bursary-admin.controller';
import { BursaryStudentController } from './bursary-student.controller';
import { PlatformFeeController, ReceiptVerifyController, PayoutChangeStopController } from './bursary-public.controller';
import { BursaryAccessService, BursaryPlanGuard } from './bursary-access.service';
import { BursaryService } from './bursary.service';
import { BursaryLedgerService } from './bursary-ledger.service';
import { BursaryPaymentsService } from './bursary-payments.service';
import { FeeStructuresService } from './fee-structures.service';
import { FeePocketsService } from './fee-pockets.service';
import { FeePricesService } from './fee-prices.service';
import { FinanceAuditService } from './finance-audit.service';
import { FinancialClearanceService } from './financial-clearance.service';
import { InvoicesService } from './invoices.service';
import { PlatformFeeService } from './platform-fee.service';
import { BudBundleService } from '../bud/bud-bundle.service';

/**
 * Bursary (Schoolbud "Bursary Pro"): fee items, fee structures, invoices, payments, receipts and the
 * student ledger. Decisions and compliance guardrails: docs/adr/025-bursary-product-decisions.md.
 * Must not import TransfersModule (Transfers depends on FinancialClearanceService).
 */
@Module({
  imports: [DatabaseModule, ConfigModule, CloudinaryModule, NotificationModule, EmailModule, SchoolSettingsModule, PortalsModule],
  controllers: [BursaryAdminController, BursaryInsightsController, BursaryStudentController, ReceiptVerifyController, PayoutChangeStopController, PlatformFeeController],
  providers: [
    SchoolbudLineService,
    BudBundleService,
    PlanPricingService,
    BursaryService,
    BursaryAccessService,
    BursaryPlanGuard,
    BursaryNotifierService,
    FeeRemindersService,
    FinanceInsightsService,
    FeeOnlineService,
    BursaryLedgerService,
    BursaryPaymentsService,
    FeeStructuresService,
    FeePocketsService,
    FeePricesService,
    FinanceAuditService,
    FinancialClearanceService,
    InvoicesService,
    PlatformFeeService,
  ],
  exports: [SchoolbudLineService, FinanceInsightsService, BursaryAccessService, FinancialClearanceService, PlatformFeeService, BursaryLedgerService, FeeOnlineService],
})
export class BursaryModule {}
