import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Request,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { SchoolbudLineService } from './schoolbud-line/schoolbud-line.service';
import { BudBundleService } from '../bud/bud-bundle.service';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { PermissionGuard } from '../common/guards/permission.guard';
import { RequirePermission } from '../common/decorators/permission.decorator';
import { PermissionResource, PermissionType, hasPrincipalAccess } from '../schools/dto/permission.dto';
import { ResponseDto } from '../common/dto/response.dto';
import { PrismaService } from '../database/prisma.service';
import { BursaryService } from './bursary.service';
import { FeeStructuresService } from './fee-structures.service';
import { FeePocketsService } from './fee-pockets.service';
import { FeePricesService } from './fee-prices.service';
import { FeeRemindersService } from './fee-reminders.service';
import { FeeOnlineService } from './fee-online.service';
import { InvoicesService } from './invoices.service';
import { BursaryPaymentsService } from './bursary-payments.service';
import { FinancialClearanceService } from './financial-clearance.service';
import {
  CreateAdjustmentDto,
  CreateFeeItemDto,
  CreatePocketDto,
  PriceChangeDto,
  PriceReviewDto,
  PocketRosterQueryDto,
  PauseOnlineDto,
  PayoutAccountDto,
  ConfirmPayoutChangeDto,
  PreviewReminderDto,
  RemindPocketDto,
  UpdateFeeReminderDto,
  UpsertFeeReminderDto,
  PocketStatusDto,
  UpsertPocketDto,
  DraftAudienceDto,
  ListInvoicesQueryDto,
  ListPaymentsQueryDto,
  ReasonDto,
  RecordPaymentDto,
  UpdateBursarySettingsDto,
  UpdateSchoolbudLineDto,
  UpdateFeeItemDto,
  UpsertFeeStructureDto,
} from './dto/bursary.dto';
import { schoolIdFrom, userIdFrom } from './bursary.util';
import { BursaryAccessService, BursaryNeeds, BursaryPlanGuard } from './bursary-access.service';
import { REVIEW_LOCKS, RequiresVerifiedSchool, VerifiedSchoolGuard } from '../common/review/school-review';

type Req = { user: { id: string; currentSchoolId?: string | null; schoolId?: string | null }; schoolId?: string };

const R = PermissionResource.BURSARY;

@ApiTags('bursary')
@Controller('school-admin/bursary')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, PermissionGuard, VerifiedSchoolGuard, BursaryPlanGuard)
@RequiresVerifiedSchool(REVIEW_LOCKS.bursary, { writesOnly: true })
@ApiBearerAuth()
@Throttle({ standard: {} })
export class BursaryAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly bursary: BursaryService,
    private readonly structures: FeeStructuresService,
    private readonly pockets: FeePocketsService,
    private readonly prices: FeePricesService,
    private readonly reminders: FeeRemindersService,
    private readonly online: FeeOnlineService,
    private readonly invoices: InvoicesService,
    private readonly payments: BursaryPaymentsService,
    private readonly clearance: FinancialClearanceService,
    private readonly plan: BursaryAccessService,
    private readonly schoolbudLine: SchoolbudLineService,
    private readonly budBundle: BudBundleService,
  ) {}

  // ---------- overview & lookups

  @Get('access')
  @BursaryNeeds('OPEN')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Plan access: FULL (Core and up) or BASIC (Free: no paid extras)' })
  async planAccess(@Request() req: Req) {
    return ResponseDto.ok(await this.plan.state(schoolIdFrom(req)), 'Bursary access');
  }

  @Get('overview')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Bursary dashboard: totals, 30-day collections, ageing, debtors' })
  async overview(@Request() req: Req) {
    return ResponseDto.ok(await this.bursary.overview(schoolIdFrom(req)), 'Overview');
  }

  @Get('options')
  @RequirePermission(R, PermissionType.READ)
  async options(@Request() req: Req) {
    return ResponseDto.ok(await this.bursary.options(schoolIdFrom(req)), 'Options');
  }

  @Get('students/search')
  @RequirePermission(R, PermissionType.READ)
  async searchStudents(@Request() req: Req, @Query('q') q: string) {
    return ResponseDto.ok(await this.bursary.searchStudents(schoolIdFrom(req), q), 'Students');
  }

  @Get('students/:studentId/account')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Student statement of account at this school' })
  async studentAccount(@Request() req: Req, @Param('studentId') studentId: string) {
    return ResponseDto.ok(await this.invoices.studentAccount(schoolIdFrom(req), studentId), 'Account');
  }

  @Get('students/:studentId/clearance')
  @RequirePermission(R, PermissionType.READ)
  async studentClearance(@Request() req: Req, @Param('studentId') studentId: string) {
    return ResponseDto.ok(await this.clearance.getStatus(studentId, schoolIdFrom(req)), 'Clearance');
  }

  // ---------- fee items

  @Get('fee-items')
  @RequirePermission(R, PermissionType.READ)
  async listFeeItems(@Request() req: Req) {
    return ResponseDto.ok(await this.bursary.listFeeItems(schoolIdFrom(req)), 'Fee items');
  }

  @Post('fee-items')
  @RequirePermission(R, PermissionType.WRITE)
  async createFeeItem(@Request() req: Req, @Body() dto: CreateFeeItemDto) {
    return ResponseDto.ok(await this.bursary.createFeeItem(schoolIdFrom(req), userIdFrom(req), dto), 'Fee item created');
  }

  @Post('fee-items/starter')
  @RequirePermission(R, PermissionType.WRITE)
  @ApiOperation({ summary: 'Add the starter catalogue (tuition, levies, bus…) — skips names that exist' })
  async seedFeeItems(@Request() req: Req) {
    return ResponseDto.ok(await this.bursary.seedStarterItems(schoolIdFrom(req), userIdFrom(req)), 'Starter items added');
  }

  @Patch('fee-items/:id')
  @RequirePermission(R, PermissionType.WRITE)
  async updateFeeItem(@Request() req: Req, @Param('id') id: string, @Body() dto: UpdateFeeItemDto) {
    return ResponseDto.ok(await this.bursary.updateFeeItem(schoolIdFrom(req), userIdFrom(req), id, dto), 'Fee item updated');
  }

  // ---------- fee plans (standing fees billed per term/session/once)

  @Get('pockets')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Fee plans with current-cycle progress and any period waiting to be billed' })
  async listPockets(@Request() req: Req) {
    return ResponseDto.ok(await this.pockets.list(schoolIdFrom(req)), 'Fee plans');
  }

  @Post('pockets')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Create a fee plan; bills the current period unless startNow=false' })
  async createPocket(@Request() req: Req, @Body() dto: CreatePocketDto) {
    return ResponseDto.ok(await this.pockets.create(schoolIdFrom(req), userIdFrom(req), dto), 'Fee plan created');
  }

  // Static paths before `pockets/:id`.
  @Get('pockets/price-review')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Yearly price review: every recurring fee plan with its prices by class' })
  async priceReview(@Request() req: Req) {
    return ResponseDto.ok(await this.prices.review(schoolIdFrom(req)), 'Price review');
  }

  @Get('pockets/price-review/status')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.READ)
  async priceReviewStatus(@Request() req: Req) {
    return ResponseDto.ok(await this.prices.reviewStatus(schoolIdFrom(req)), 'Price review');
  }

  @Post('pockets/price-review')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Schedule new prices for many fee plans, from next session' })
  async savePriceReview(@Request() req: Req, @Body() dto: PriceReviewDto) {
    return ResponseDto.ok(await this.prices.saveReview(schoolIdFrom(req), userIdFrom(req), dto), 'New prices scheduled');
  }

  @Post('pockets/price-changes/:changeId/approve')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async approvePriceChange(@Request() req: Req, @Param('changeId') changeId: string) {
    return ResponseDto.ok(await this.prices.decide(schoolIdFrom(req), userIdFrom(req), changeId, true), 'Price change applied');
  }

  @Post('pockets/price-changes/:changeId/reject')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async rejectPriceChange(@Request() req: Req, @Param('changeId') changeId: string) {
    return ResponseDto.ok(await this.prices.decide(schoolIdFrom(req), userIdFrom(req), changeId, false), 'Price change rejected');
  }

  @Post('pockets/price-changes/:changeId/cancel')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async cancelPriceChange(@Request() req: Req, @Param('changeId') changeId: string) {
    return ResponseDto.ok(await this.prices.cancel(schoolIdFrom(req), userIdFrom(req), changeId), 'Price change cancelled');
  }

  @Get('pockets/:id')
  @RequirePermission(R, PermissionType.READ)
  async getPocket(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.pockets.get(schoolIdFrom(req), id), 'Fee plan');
  }

  @Get('pockets/:id/roster')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Who has paid and who has not, for one billing cycle' })
  async pocketRoster(@Request() req: Req, @Param('id') id: string, @Query() q: PocketRosterQueryDto) {
    return ResponseDto.ok(await this.pockets.roster(schoolIdFrom(req), id, q), 'Roster');
  }

  @Post('pockets/:id/price-preview')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'What an edit changes: per-fee prices, when it can start, and its effect on bills already sent (saves nothing)' })
  async previewPocketEdit(@Request() req: Req, @Param('id') id: string, @Body() dto: UpsertPocketDto) {
    return ResponseDto.ok(await this.prices.preview(schoolIdFrom(req), userIdFrom(req), id, dto), 'Preview');
  }

  @Patch('pockets/:id')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Edit a fee plan. New prices start from the next bill unless `effective` says otherwise' })
  async updatePocket(@Request() req: Req, @Param('id') id: string, @Body() dto: PriceChangeDto) {
    return ResponseDto.ok(await this.prices.apply(schoolIdFrom(req), userIdFrom(req), id, dto), 'Fee plan saved');
  }

  @Get('pockets/:id/prices')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Price history, plus any change scheduled or waiting for approval' })
  async pocketPrices(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.prices.history(schoolIdFrom(req), userIdFrom(req), id), 'Price history');
  }

  @Get('pockets/:id/unbilled')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Students the latest bill should reach but has not yet (joined late or missed)' })
  async pocketUnbilled(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.pockets.unbilled(schoolIdFrom(req), id), 'Not billed yet');
  }

  @Post('pockets/:id/bill')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Bill the current period, or bill students who joined since' })
  async billPocket(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.pockets.bill(schoolIdFrom(req), userIdFrom(req), id), 'Billed');
  }

  @Patch('pockets/:id/status')
  @RequirePermission(R, PermissionType.ADMIN)
  async pocketStatus(@Request() req: Req, @Param('id') id: string, @Body() dto: PocketStatusDto) {
    return ResponseDto.ok(await this.pockets.setStatus(schoolIdFrom(req), userIdFrom(req), id, dto.status), 'Fee plan updated');
  }

  @Post('pockets/:id/remind')
  @RequirePermission(R, PermissionType.WRITE)
  @ApiOperation({ summary: 'Remind everyone who still owes on this fee plan, now, in your own words' })
  async remindPocket(@Request() req: Req, @Param('id') id: string, @Body() dto: RemindPocketDto) {
    return ResponseDto.ok(await this.pockets.remindUnpaid(schoolIdFrom(req), userIdFrom(req), id, dto), 'Reminders sent');
  }

  // ---------- online payments (Paystack payout account)

  @Get('online/account')
  @RequirePermission(R, PermissionType.READ)
  async onlineAccount(@Request() req: Req) {
    return ResponseDto.ok(await this.online.account(schoolIdFrom(req), userIdFrom(req)), 'Online payments');
  }

  @Get('online/banks')
  @RequirePermission(R, PermissionType.ADMIN)
  async banks() {
    return ResponseDto.ok(await this.online.banks(), 'Banks');
  }

  @Post('online/resolve')
  @RequirePermission(R, PermissionType.ADMIN)
  @Throttle({ standard: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Look up the account name for a bank + account number' })
  async resolveAccount(@Body() dto: PayoutAccountDto) {
    return ResponseDto.ok(await this.online.resolveAccount(dto.bankCode, dto.accountNumber), 'Account found');
  }

  @Post('online/account/request')
  @RequirePermission(R, PermissionType.ADMIN)
  @Throttle({ standard: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Owner/principal: ask to connect or change the payout account; emails a code to confirm' })
  async requestAccountChange(@Request() req: Req, @Body() dto: PayoutAccountDto) {
    return ResponseDto.ok(await this.online.requestAccountChange(schoolIdFrom(req), userIdFrom(req), dto), 'Code sent');
  }

  @Post('online/account/confirm')
  @RequirePermission(R, PermissionType.ADMIN)
  @Throttle({ standard: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Confirm with the emailed code: connects now, or schedules a change for 24 hours later' })
  async confirmAccountChange(@Request() req: Req, @Body() dto: ConfirmPayoutChangeDto) {
    return ResponseDto.ok(await this.online.confirmAccountChange(schoolIdFrom(req), userIdFrom(req), dto), 'Confirmed');
  }

  @Delete('online/account/pending')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Stop a payout account change that is still waiting' })
  async cancelAccountChange(@Request() req: Req) {
    return ResponseDto.ok(await this.online.cancelAccountChange(schoolIdFrom(req), userIdFrom(req)), 'Change stopped');
  }

  @Post('online/pause')
  @RequirePermission(R, PermissionType.ADMIN)
  async pauseOnline(@Request() req: Req, @Body() dto: PauseOnlineDto) {
    return ResponseDto.ok(await this.online.setPaused(schoolIdFrom(req), userIdFrom(req), dto.paused), dto.paused ? 'Online payments paused' : 'Online payments on');
  }

  @Get('online/payouts')
  @RequirePermission(R, PermissionType.ADMIN)
  @ApiOperation({ summary: 'Payout audit: what Paystack paid into the school account, what is waiting, and account changes' })
  async onlinePayouts(@Request() req: Req) {
    return ResponseDto.ok(await this.online.payouts(schoolIdFrom(req)), 'Payouts');
  }

  @Get('online/payouts/:id')
  @RequirePermission(R, PermissionType.ADMIN)
  async onlinePayout(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.online.payoutDetail(schoolIdFrom(req), id), 'Payout');
  }

  // ---------- reminder schedule

  @Get('reminders')
  @RequirePermission(R, PermissionType.READ)
  async listReminders(@Request() req: Req) {
    return ResponseDto.ok(await this.reminders.list(schoolIdFrom(req)), 'Reminders');
  }

  @Post('reminders')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async createReminder(@Request() req: Req, @Body() dto: UpsertFeeReminderDto) {
    return ResponseDto.ok(await this.reminders.create(schoolIdFrom(req), userIdFrom(req), dto), 'Reminder added');
  }

  // Static path before `reminders/:id`.
  @Post('reminders/preview')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Email yourself a sample of a reminder' })
  async previewReminder(@Request() req: Req, @Body() dto: PreviewReminderDto) {
    return ResponseDto.ok(await this.reminders.preview(schoolIdFrom(req), userIdFrom(req), dto), 'Preview sent');
  }

  @Patch('reminders/:id')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async updateReminder(@Request() req: Req, @Param('id') id: string, @Body() dto: UpdateFeeReminderDto) {
    return ResponseDto.ok(await this.reminders.update(schoolIdFrom(req), userIdFrom(req), id, dto), 'Reminder updated');
  }

  @Delete('reminders/:id')
  @BursaryNeeds('FULL')
  @RequirePermission(R, PermissionType.ADMIN)
  async deleteReminder(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.reminders.remove(schoolIdFrom(req), userIdFrom(req), id), 'Reminder removed');
  }

  // ---------- fee structures

  @Get('structures')
  @RequirePermission(R, PermissionType.READ)
  async listStructures(@Request() req: Req) {
    return ResponseDto.ok(await this.structures.list(schoolIdFrom(req)), 'Fee structures');
  }

  @Post('structures')
  @RequirePermission(R, PermissionType.WRITE)
  async createStructure(@Request() req: Req, @Body() dto: UpsertFeeStructureDto) {
    return ResponseDto.ok(await this.structures.create(schoolIdFrom(req), userIdFrom(req), dto), 'Draft saved');
  }

  // Static paths before `structures/:id`.
  @Get('structures/setup-hints')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Pre-fill for the fee setup flow: last amount per item, recent structures to repeat' })
  async setupHints(@Request() req: Req) {
    return ResponseDto.ok(await this.structures.setupHints(schoolIdFrom(req)), 'Setup hints');
  }

  @Post('structures/audience')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Live count of students a period + targets would bill (saves nothing)' })
  async audience(@Request() req: Req, @Body() dto: DraftAudienceDto) {
    return ResponseDto.ok(await this.structures.audience(schoolIdFrom(req), dto), 'Audience');
  }

  @Get('structures/:id')
  @RequirePermission(R, PermissionType.READ)
  async getStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.get(schoolIdFrom(req), id), 'Fee structure');
  }

  @Patch('structures/:id')
  @RequirePermission(R, PermissionType.WRITE)
  async updateStructure(@Request() req: Req, @Param('id') id: string, @Body() dto: UpsertFeeStructureDto) {
    return ResponseDto.ok(await this.structures.update(schoolIdFrom(req), userIdFrom(req), id, dto), 'Draft saved');
  }

  @Delete('structures/:id')
  @RequirePermission(R, PermissionType.WRITE)
  async deleteStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.remove(schoolIdFrom(req), userIdFrom(req), id), 'Draft deleted');
  }

  @Post('structures/:id/clone')
  @RequirePermission(R, PermissionType.WRITE)
  async cloneStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.clone(schoolIdFrom(req), userIdFrom(req), id), 'Copied as a new draft');
  }

  @Get('structures/:id/preview')
  @RequirePermission(R, PermissionType.READ)
  @ApiOperation({ summary: 'Who will be billed, and how much, if this structure is published now' })
  async previewStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.preview(schoolIdFrom(req), id), 'Preview');
  }

  @Post('structures/:id/publish')
  @RequirePermission(R, PermissionType.ADMIN)
  @Throttle({ 'database-intensive': {} })
  @ApiOperation({ summary: 'Publish: lock the structure and invoice every matching student' })
  async publishStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.publish(schoolIdFrom(req), userIdFrom(req), id), 'Published');
  }

  @Post('structures/:id/sync')
  @RequirePermission(R, PermissionType.WRITE)
  @Throttle({ 'database-intensive': {} })
  @ApiOperation({ summary: 'Invoice students who joined after publishing (idempotent)' })
  async syncStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.syncInvoices(schoolIdFrom(req), userIdFrom(req), id), 'Synced');
  }

  @Post('structures/:id/archive')
  @RequirePermission(R, PermissionType.ADMIN)
  async archiveStructure(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.structures.archive(schoolIdFrom(req), userIdFrom(req), id), 'Archived');
  }

  // ---------- invoices & adjustments

  @Get('invoices')
  @RequirePermission(R, PermissionType.READ)
  async listInvoices(@Request() req: Req, @Query() q: ListInvoicesQueryDto) {
    return ResponseDto.ok(await this.invoices.list(schoolIdFrom(req), q), 'Invoices');
  }

  @Get('invoices/:id')
  @RequirePermission(R, PermissionType.READ)
  async getInvoice(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.invoices.get(schoolIdFrom(req), id), 'Invoice');
  }

  @Post('invoices/:id/void')
  @RequirePermission(R, PermissionType.ADMIN)
  async voidInvoice(@Request() req: Req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return ResponseDto.ok(await this.invoices.voidInvoice(schoolIdFrom(req), userIdFrom(req), id, dto.reason), 'Invoice voided');
  }

  @Post('invoices/:id/lines/:lineId/accept')
  @RequirePermission(R, PermissionType.WRITE)
  async acceptLine(@Request() req: Req, @Param('id') id: string, @Param('lineId') lineId: string) {
    return ResponseDto.ok(
      await this.invoices.setLineAccepted(schoolIdFrom(req), userIdFrom(req), id, lineId, true),
      'Item added',
    );
  }

  @Post('invoices/:id/lines/:lineId/decline')
  @RequirePermission(R, PermissionType.WRITE)
  async declineLine(@Request() req: Req, @Param('id') id: string, @Param('lineId') lineId: string) {
    return ResponseDto.ok(
      await this.invoices.setLineAccepted(schoolIdFrom(req), userIdFrom(req), id, lineId, false),
      'Item removed',
    );
  }

  @Post('invoices/:id/adjustments')
  @RequirePermission(R, PermissionType.WRITE)
  @ApiOperation({ summary: 'Request a discount, waiver, scholarship, penalty or write-off (needs approval)' })
  async requestAdjustment(@Request() req: Req, @Param('id') id: string, @Body() dto: CreateAdjustmentDto) {
    return ResponseDto.ok(
      await this.invoices.requestAdjustment(schoolIdFrom(req), userIdFrom(req), id, dto),
      'Sent for approval',
    );
  }

  @Get('adjustments')
  @RequirePermission(R, PermissionType.READ)
  async listAdjustments(@Request() req: Req, @Query('status') status?: string) {
    return ResponseDto.ok(await this.invoices.listAdjustments(schoolIdFrom(req), status), 'Adjustments');
  }

  @Post('adjustments/:id/approve')
  @RequirePermission(R, PermissionType.ADMIN)
  async approveAdjustment(@Request() req: Req, @Param('id') id: string) {
    const schoolId = schoolIdFrom(req);
    const userId = userIdFrom(req);
    return ResponseDto.ok(
      await this.invoices.decideAdjustment(schoolId, userId, await this.isPrincipal(userId, schoolId), id, true),
      'Approved',
    );
  }

  @Post('adjustments/:id/reject')
  @RequirePermission(R, PermissionType.ADMIN)
  async rejectAdjustment(@Request() req: Req, @Param('id') id: string) {
    const schoolId = schoolIdFrom(req);
    const userId = userIdFrom(req);
    return ResponseDto.ok(
      await this.invoices.decideAdjustment(schoolId, userId, await this.isPrincipal(userId, schoolId), id, false),
      'Rejected',
    );
  }

  // ---------- payments & receipts

  @Get('payments')
  @RequirePermission(R, PermissionType.READ)
  async listPayments(@Request() req: Req, @Query() q: ListPaymentsQueryDto) {
    return ResponseDto.ok(await this.payments.list(schoolIdFrom(req), q), 'Payments');
  }

  @Get('payments/:id')
  @RequirePermission(R, PermissionType.READ)
  async getPayment(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.payments.get(schoolIdFrom(req), id), 'Payment');
  }

  /** A payment's proof file, behind the bursary read check: proofs never have a public link */
  @Get('payments/:id/proof')
  @RequirePermission(R, PermissionType.READ)
  async paymentProof(@Request() req: Req, @Param('id') id: string, @Res() res: Response) {
    const f = await this.payments.proofFile(schoolIdFrom(req), id);
    res.set({
      'Content-Type': f.mimeType,
      'Content-Length': String(f.buffer.length),
      'Content-Disposition': 'inline; filename="payment-proof"',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    });
    res.end(f.buffer);
  }

  @Post('payments')
  @RequirePermission(R, PermissionType.WRITE)
  @ApiOperation({ summary: 'Record money already received (cash, transfer, teller, Remita) and issue a receipt' })
  async recordPayment(@Request() req: Req, @Body() dto: RecordPaymentDto) {
    return ResponseDto.ok(await this.payments.recordOffline(schoolIdFrom(req), userIdFrom(req), dto), 'Payment recorded');
  }

  @Post('payments/:id/confirm')
  @RequirePermission(R, PermissionType.WRITE)
  async confirmPayment(@Request() req: Req, @Param('id') id: string, @Body() body: { invoiceId?: string }) {
    return ResponseDto.ok(
      await this.payments.confirm(schoolIdFrom(req), userIdFrom(req), id, body?.invoiceId),
      'Payment confirmed',
    );
  }

  @Post('payments/:id/reject')
  @RequirePermission(R, PermissionType.WRITE)
  async rejectPayment(@Request() req: Req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return ResponseDto.ok(await this.payments.reject(schoolIdFrom(req), userIdFrom(req), id, dto.reason), 'Payment rejected');
  }

  @Post('payments/:id/reverse')
  @RequirePermission(R, PermissionType.ADMIN)
  async reversePayment(@Request() req: Req, @Param('id') id: string, @Body() dto: ReasonDto) {
    return ResponseDto.ok(await this.payments.reverse(schoolIdFrom(req), userIdFrom(req), id, dto.reason), 'Payment reversed');
  }

  @Get('receipts/:id')
  @RequirePermission(R, PermissionType.READ)
  async getReceipt(@Request() req: Req, @Param('id') id: string) {
    return ResponseDto.ok(await this.payments.receipt(schoolIdFrom(req), id), 'Receipt');
  }

  // ---------- settings

  @Get('settings')
  @RequirePermission(R, PermissionType.READ)
  async getSettings(@Request() req: Req) {
    return ResponseDto.ok(await this.bursary.getSettings(schoolIdFrom(req)), 'Settings');
  }

  @Patch('settings')
  @RequirePermission(R, PermissionType.ADMIN)
  async updateSettings(@Request() req: Req, @Body() dto: UpdateBursarySettingsDto) {
    return ResponseDto.ok(await this.bursary.updateSettings(schoolIdFrom(req), userIdFrom(req), dto), 'Settings saved');
  }

  // ---------- Schoolbud line (families cover the Schoolbud cost inside a fee plan)

  @Get('schoolbud-line')
  @RequirePermission(R, PermissionType.READ)
  async getSchoolbudLine(@Request() req: Req) {
    return ResponseDto.ok(await this.schoolbudLine.settings(schoolIdFrom(req)), 'Schoolbud line');
  }

  @Patch('schoolbud-line')
  @RequirePermission(R, PermissionType.ADMIN)
  async updateSchoolbudLine(@Request() req: Req, @Body() dto: UpdateSchoolbudLineDto) {
    return ResponseDto.ok(await this.schoolbudLine.update(schoolIdFrom(req), userIdFrom(req), dto), 'Schoolbud line saved');
  }

  // ---------- Bud AI plan in fees: price and who has it (switched on per fee plan)

  @Get('bud-bundle')
  @RequirePermission(R, PermissionType.READ)
  async getBudBundle(@Request() req: Req) {
    return ResponseDto.ok(await this.budBundle.settings(schoolIdFrom(req)), 'Bud for your school');
  }

  @Get('bud-students')
  @RequirePermission(R, PermissionType.READ)
  async budStudents(@Request() req: Req, @Query('periodKey') periodKey?: string) {
    return ResponseDto.ok(await this.budBundle.studentList(schoolIdFrom(req), periodKey), 'Bud AI plan in fees');
  }

  private async isPrincipal(userId: string, schoolId: string) {
    const admin = await this.prisma.schoolAdmin.findFirst({ where: { userId, schoolId }, select: { accessTier: true } });
    return hasPrincipalAccess(admin);
  }
}
