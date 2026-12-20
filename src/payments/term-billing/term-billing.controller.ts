import { ConfigService } from '@nestjs/config';
import { BudBundleService } from '../../bud/bud-bundle.service';
import { BadRequestException, Body, Controller, Get, Param, Post, Request, UseGuards } from '@nestjs/common';
import { IsBoolean, IsIn, IsNumber, IsOptional, IsString, Length, Min } from 'class-validator';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserWithContext } from '../../auth/types/user-with-context.type';
import { SubscriptionsService } from '../../subscriptions/subscriptions.service';
import { TermBillingService } from './term-billing.service';

class ChoosePlanDto {
  @IsIn(['CORE', 'PRO'])
  tier: 'CORE' | 'PRO';
}

class PayBillDto {
  @IsOptional() @IsBoolean() wholeYear?: boolean;
  @IsOptional() @IsBoolean() autoRenew?: boolean;
  @IsOptional() @IsString() callbackUrl?: string;
}

class SettleBillDto {
  @IsIn(['MARK_PAID', 'WAIVE']) action: 'MARK_PAID' | 'WAIVE';
  @IsString() @Length(3, 500) note: string;
  @IsOptional() @IsString() @Length(1, 120) reference?: string;
  @IsOptional() @IsNumber() @Min(0) amount?: number;
}

@Controller('term-billing')
@UseGuards(JwtAuthGuard)
export class TermBillingController {
  constructor(
    private readonly termBilling: TermBillingService,
    private readonly subscriptions: SubscriptionsService,
    private readonly budBundle: BudBundleService,
    private readonly config: ConfigService,
  ) {}

  private async school(req: { user: UserWithContext }) {
    await this.subscriptions.validatePrincipalAccess(req.user);
    const schoolId = req.user.currentSchoolId;
    if (!schoolId) throw new BadRequestException('School context required');
    return schoolId;
  }

  @Get('overview')
  async overview(@Request() req: { user: UserWithContext }) {
    return { success: true, data: await this.termBilling.overview(await this.school(req)) };
  }

  @Post('choose')
  async choose(@Request() req: { user: UserWithContext }, @Body() dto: ChoosePlanDto) {
    const schoolId = await this.school(req);
    return { success: true, data: await this.termBilling.choosePlan(schoolId, dto.tier, req.user.id) };
  }

  @Post('bills/:id/pay')
  async pay(@Request() req: { user: UserWithContext }, @Param('id') id: string, @Body() dto: PayBillDto) {
    const schoolId = await this.school(req);
    await this.termBilling.assertBillOfSchool(id, schoolId);
    const data = await this.termBilling.startPayment(schoolId, id, {
      wholeYear: dto.wholeYear,
      autoRenew: dto.autoRenew,
      callbackUrl: dto.callbackUrl,
      email: req.user.email || 'payments@myschoolbud.com',
      actorUserId: req.user.id,
    });
    return { success: true, data };
  }

  // ── Super admin ──

  /** Bud money against AI cost, by month and school (pricing plan phase 6b). */
  @Get('admin/bud-report')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async budReport() {
    const rate = Number(this.config.get<string>('BUD_NGN_PER_USD')) || 1550;
    return { success: true, data: await this.budBundle.report(6, rate) };
  }

  @Get('admin/schools/:schoolId/bills')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async adminBills(@Param('schoolId') schoolId: string) {
    return { success: true, data: await this.termBilling.adminBills(schoolId) };
  }

  @Get('admin/schools/:schoolId/overview')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async adminOverview(@Param('schoolId') schoolId: string) {
    return { success: true, data: await this.termBilling.overview(schoolId) };
  }

  @Post('admin/bills/:id/settle')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async settle(@Request() req: { user: UserWithContext }, @Param('id') id: string, @Body() dto: SettleBillDto) {
    return { success: true, data: await this.termBilling.settleByAdmin(id, { ...dto, actorUserId: req.user.id }) };
  }

  /** Run counting, issuing, reminders and card charges now (instead of waiting for 06:00). */
  @Post('admin/run')
  @UseGuards(RolesGuard)
  @Roles(UserRole.SUPER_ADMIN)
  async run() {
    return { success: true, data: await this.termBilling.runDaily() };
  }
}
