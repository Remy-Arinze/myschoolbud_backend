import { Controller, Get, Post, Body, Param, UseGuards, Put, Delete, Request, Query, BadRequestException } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { SubscriptionPlansService } from './plans.service';
import { CreateSubscriptionPlanDto, SetPlanPricesDto, UpdateSubscriptionPlanDto } from '../dto/subscription-plan.dto';
import { PlanPricingService } from '../pricing/plan-pricing.service';
import { SubscriptionTier } from '@prisma/client';

/** `?tier=PRO&students=300`: validated by hand, these are plain query strings. */
function parseQuoteQuery(tier: string | undefined, students: string | undefined) {
    const t = (tier || '').toUpperCase() as SubscriptionTier;
    if (!Object.values(SubscriptionTier).includes(t) || t === SubscriptionTier.FREE) {
        throw new BadRequestException('Unknown plan.');
    }
    if (students === undefined || students === '') return { tier: t, students: undefined };
    const n = Number(students);
    if (!Number.isInteger(n) || n < 0 || n > 100000) throw new BadRequestException('Students must be a whole number.');
    return { tier: t, students: n };
}
import { UserWithContext } from '../../auth/types/user-with-context.type';

@Controller('subscription-plans')
export class SubscriptionPlansController {
    constructor(
        private readonly plansService: SubscriptionPlansService,
        private readonly pricing: PlanPricingService,
    ) { }

    /** Pricing page estimator: a public plan's term price for a student count, in a country (default Nigeria). */
    @Get('quote')
    async quotePublic(
        @Query('tier') tier?: string,
        @Query('students') students?: string,
        @Query('country') country?: string,
    ) {
        const q = parseQuoteQuery(tier, students);
        const data = await this.pricing.quotePublic(q.tier, country || 'NG', q.students ?? 0);
        return { success: true, data };
    }

    /** The school's own quote: its custom plan if it has one, its country, and its current count unless given. */
    @Get('school/quote')
    @UseGuards(JwtAuthGuard)
    async quoteForSchool(
        @Request() req: { user: UserWithContext },
        @Query('tier') tier?: string,
        @Query('students') students?: string,
    ) {
        const schoolId = req.user.currentSchoolId;
        if (!schoolId) throw new BadRequestException('School context required');
        const q = parseQuoteQuery(tier, students);
        const data = await this.pricing.quoteForSchool(schoolId, q.tier, q.students);
        return { success: true, data };
    }

    // Public endpoint for the landing page
    @Get('public')
    async getPublicPlans() {
        const plans = await this.plansService.getPublicPlans();
        return { success: true, data: plans };
    }

    // School-specific endpoint (returns public + custom plans for that school)
    @Get('school')
    @UseGuards(JwtAuthGuard)
    async getPlansForSchool(
        @Request() req: { user: UserWithContext }
    ) {
        const schoolId = req.user.currentSchoolId;
        if (!schoolId) {
            return { success: false, data: await this.plansService.getPublicPlans() };
        }
        const plans = await this.plansService.getPlansForSchool(schoolId);
        return { success: true, data: plans };
    }

    // --- Super Admin Endpoints ---

    @Get('admin')
    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(UserRole.SUPER_ADMIN)
    async getAllPlans() {
        const plans = await this.plansService.getAllPlans();
        return { success: true, data: plans };
    }

    @Post('admin')
    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(UserRole.SUPER_ADMIN)
    async createPlan(@Body() dto: CreateSubscriptionPlanDto) {
        const plan = await this.plansService.createPlan(dto);
        return { success: true, data: plan };
    }

    @Put('admin/:id')
    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(UserRole.SUPER_ADMIN)
    async updatePlan(
        @Param('id') id: string,
        @Body() dto: UpdateSubscriptionPlanDto
    ) {
        const plan = await this.plansService.updatePlan(id, dto);
        return { success: true, data: plan };
    }

    @Put('admin/:id/prices')
    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(UserRole.SUPER_ADMIN)
    async setPrices(@Param('id') id: string, @Body() dto: SetPlanPricesDto) {
        const prices = await this.plansService.setPrices(id, dto);
        return { success: true, data: prices };
    }

    @Delete('admin/:id')
    @UseGuards(JwtAuthGuard, RolesGuard)
    @Roles(UserRole.SUPER_ADMIN)
    async deletePlan(@Param('id') id: string) {
        await this.plansService.deletePlan(id);
        return { success: true, message: 'Plan deleted successfully' };
    }
}
