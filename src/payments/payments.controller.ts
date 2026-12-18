import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  Request,
  Headers,
  RawBodyRequest,
  Req,
  BadRequestException,
  Query,
  Patch,
  Delete,
} from '@nestjs/common';
import { IsEnum, IsBoolean, IsOptional } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PaymentsService } from './payments.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { SubscriptionPlansService } from '../subscriptions/plans/plans.service';
import { UserWithContext } from '../auth/types/user-with-context.type';
import { SubscriptionTier } from '../subscriptions/dto/subscription.dto';
import { Throttle, SkipThrottle } from '@nestjs/throttler';
import { IpWhitelistGuard } from '../common/guards/ip-whitelist.guard';

class InitializePaymentDto {
  @IsEnum(SubscriptionTier)
  tier: SubscriptionTier;

  @IsBoolean()
  @IsOptional()
  isYearly?: boolean;

  @IsOptional()
  callbackUrl?: string;

  /** Keep the card and charge it when the period ends. Ticked by default. */
  @IsBoolean()
  @IsOptional()
  autoRenew?: boolean;
}

class AutoRenewDto {
  @IsBoolean()
  enabled: boolean;
}

/**
 * Standard tier: 300 req/min for general pricing and initialization.
 * Webhooks are skipped but protected by IP whitelisting.
 */
@Controller('payments')
@Throttle({ standard: {} })
export class PaymentsController {
  constructor(
    private readonly paymentsService: PaymentsService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly plansService: SubscriptionPlansService
  ) { }

  /**
   * Get available pricing plans (Fetched from dynamic subscription plans)
   */
  @Get('pricing')
  async getPricing() {
    const plans = await this.plansService.getPublicPlans();
    const publicTiers = [SubscriptionTier.FREE, SubscriptionTier.CORE, SubscriptionTier.PRO, SubscriptionTier.PRO_PLUS];

    return {
      success: true,
      data: plans
        .filter(plan => publicTiers.includes(plan.tierCode as SubscriptionTier))
        .reduce((acc: any, plan) => {
          acc[plan.tierCode] = {
            id: plan.id,
            name: plan.name,
            monthly: plan.monthlyPrice,
            yearly: plan.yearlyPrice,
            features: (plan.features as any[] || []).map(f => f.text),
            highlight: plan.highlight,
            cta: plan.cta,
            accent: plan.accent,
            maxStudents: plan.maxStudents,
            maxTeachers: plan.maxTeachers,
            maxAdmins: plan.maxAdmins,
            aiCredits: plan.aiCredits,
          };
          return acc;
        }, {}),
    };
  }

  /**
   * What paying for a plan would cost now, and whether it renews, upgrades or starts a plan
   */
  @Get('quote')
  @UseGuards(JwtAuthGuard)
  async quote(
    @Request() req: { user: UserWithContext },
    @Query('tier') tier: SubscriptionTier,
    @Query('yearly') yearly?: string,
  ) {
    await this.subscriptionsService.validatePrincipalAccess(req.user);
    const schoolId = req.user.currentSchoolId;
    if (!schoolId) throw new BadRequestException('School context required');
    if (!Object.values(SubscriptionTier).includes(tier)) throw new BadRequestException('Unknown plan');
    const isYearly = yearly === 'true';
    const quote = await this.paymentsService.quoteCheckout(schoolId, tier, isYearly);
    return { success: true, data: quote };
  }

  /**
   * Initialize a subscription payment
   */
  @Post('subscribe')
  @UseGuards(JwtAuthGuard)
  async initializeSubscription(
    @Request() req: { user: UserWithContext },
    @Body() dto: InitializePaymentDto
  ) {
    await this.subscriptionsService.validatePrincipalAccess(req.user);
    const schoolId = req.user.currentSchoolId;

    if (!schoolId) {
      throw new BadRequestException('School context required');
    }

    // Get or create subscription
    const subscription = await this.subscriptionsService.getOrCreateSubscription(schoolId);

    const quote = await this.paymentsService.quoteCheckout(schoolId, dto.tier, dto.isYearly || false);
    if (quote.amount <= 0) {
      throw new BadRequestException('This plan does not require payment');
    }

    // Get school email (use admin email from user or fetch school)
    const email = req.user.email || 'payments@myschoolbud.com';

    const result = await this.paymentsService.initializePayment({
      email,
      amount: quote.amount,
      mode: quote.mode,
      schoolId,
      subscriptionId: subscription.id,
      tier: dto.tier,
      isYearly: dto.isYearly || false,
      callbackUrl: dto.callbackUrl,
      autoRenew: dto.autoRenew !== false,
    });

    return result;
  }

  /** Turn charging the saved card at the end of each period on or off */
  @Patch('auto-renew')
  @UseGuards(JwtAuthGuard)
  async setAutoRenew(@Request() req: { user: UserWithContext }, @Body() dto: AutoRenewDto) {
    await this.subscriptionsService.validatePrincipalAccess(req.user);
    const schoolId = req.user.currentSchoolId;
    if (!schoolId) throw new BadRequestException('School context required');
    return { success: true, data: await this.paymentsService.setAutoRenew(schoolId, dto.enabled, req.user.id) };
  }

  /** Forget the saved card; auto-renew stops */
  @Delete('card')
  @UseGuards(JwtAuthGuard)
  async removeCard(@Request() req: { user: UserWithContext }) {
    await this.subscriptionsService.validatePrincipalAccess(req.user);
    const schoolId = req.user.currentSchoolId;
    if (!schoolId) throw new BadRequestException('School context required');
    return { success: true, data: await this.paymentsService.removeCard(schoolId, req.user.id) };
  }

  /**
   * Verify a payment after redirect
   */
  @Get('verify/:reference')
  @UseGuards(JwtAuthGuard)
  async verifyPayment(
    @Request() req: { user: UserWithContext },
    @Param('reference') reference: string
  ) {
    await this.subscriptionsService.validatePrincipalAccess(req.user);
    const result = await this.paymentsService.verifyPayment(reference);

    if (result.success) {
      // Process the successful payment
      await this.paymentsService.handleSuccessfulPayment(reference);
    }

    return {
      success: result.success,
      data: result,
    };
  }

  /**
   * Paystack webhook handler: Skipped from throttling to prevent data loss.
   * Protected by IP whitelisting.
   */
  @Post('webhooks/paystack')
  @SkipThrottle()
  @UseGuards(IpWhitelistGuard)
  async handlePaystackWebhook(
    @Req() req: RawBodyRequest<Request>,
    @Headers('x-paystack-signature') signature: string,
    @Body() body: any
  ) {
    // Verify signature
    const rawBody = req.rawBody?.toString() || JSON.stringify(body);

    if (!this.paymentsService.verifyWebhookSignature(rawBody, signature)) {
      throw new BadRequestException('Invalid webhook signature');
    }

    // Process webhook
    await this.paymentsService.processWebhook(body.event, body.data);

    return { received: true };
  }
}
