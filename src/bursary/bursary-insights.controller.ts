import { Body, Controller, ForbiddenException, Get, Param, Put, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SchoolDataAccessGuard } from '../common/guards/school-data-access.guard';
import { ResponseDto } from '../common/dto/response.dto';
import { FinanceInsightsService } from './finance-insights.service';
import { schoolIdFrom, userIdFrom } from './bursary.util';
import { BursaryAccessService, BursaryNeeds, BursaryPlanGuard } from './bursary-access.service';

type Req = { user: { id: string; role?: string; currentSchoolId?: string | null; schoolId?: string | null }; schoolId?: string };

class InsightsAccessDto {
  @IsBoolean() allow!: boolean;
}

/**
 * Revenue insights. No PermissionGuard on purpose: the permission tables let principal-tier
 * admins through everything, and this screen is the owner's unless the owner shares it.
 * FinanceInsightsService decides access (owner, or someone the owner granted).
 */
@ApiTags('bursary')
@Controller('school-admin/bursary/insights')
@UseGuards(JwtAuthGuard, SchoolDataAccessGuard, BursaryPlanGuard)
@BursaryNeeds('FULL')
@ApiBearerAuth()
@Throttle({ standard: {} })
export class BursaryInsightsController {
  constructor(
    private readonly insights: FinanceInsightsService,
    private readonly plan: BursaryAccessService,
  ) {}

  @Get('access')
  @BursaryNeeds('OPEN')
  @ApiOperation({ summary: 'Can I see revenue insights? (the owner also gets who else can)' })
  async access(@Request() req: Req) {
    this.adminOnly(req);
    const schoolId = schoolIdFrom(req);
    const [access, { mode }] = await Promise.all([this.insights.access(schoolId, userIdFrom(req)), this.plan.mode(schoolId)]);
    // Insights are part of Pro: on Free the tab simply isn't there.
    return ResponseDto.ok(mode === 'FULL' ? access : { ...access, canView: false }, 'Access');
  }

  @Put('access/:adminId')
  @ApiOperation({ summary: 'Owner only: let a staff member see revenue insights, or stop them' })
  async setAccess(@Request() req: Req, @Param('adminId') adminId: string, @Body() dto: InsightsAccessDto) {
    this.adminOnly(req);
    return ResponseDto.ok(await this.insights.setAccess(schoolIdFrom(req), userIdFrom(req), adminId, dto.allow), 'Access updated');
  }

  @Get()
  @ApiOperation({ summary: 'Billed vs collected by term, cash by month, by class and fee, who owes' })
  async get(@Request() req: Req) {
    this.adminOnly(req);
    return ResponseDto.ok(await this.insights.insights(schoolIdFrom(req), userIdFrom(req)), 'Insights');
  }

  private adminOnly(req: Req) {
    if (req.user?.role !== 'SCHOOL_ADMIN') throw new ForbiddenException('Revenue insights are for school staff.');
  }
}
