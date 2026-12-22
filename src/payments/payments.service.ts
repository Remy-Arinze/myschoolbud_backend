import { EventEmitter2 } from '@nestjs/event-emitter';
import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../database/prisma.service';
import { SubscriptionTier } from '../subscriptions/dto/subscription.dto';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { SubscriptionBillingService } from '../subscriptions/subscription-billing.service';
import { SubscriptionAuditService } from '../subscriptions/subscription-audit.service';
import { PlanPricingService } from '../subscriptions/pricing/plan-pricing.service';
import {
  addPaidPeriod,
  getSubscriptionGraceMs,
  getSubscriptionPeriodMs,
  isFastSubscriptionMode,
} from '../subscriptions/subscription-dev.config';
import { SchoolBillingPhase } from '@prisma/client';
import { NotificationService } from '../notification/notification.service';
import { EmailService } from '../email/email.service';
import * as crypto from 'crypto';
import { TERM_BILL_PAYSTACK_EVENT, TERM_BILL_REF_PREFIX } from './term-billing/term-billing.service';

const EMPTY_CARD = {
  cardAuthorizationCode: null,
  cardEmail: null,
  cardLast4: null,
  cardBrand: null,
  cardBank: null,
  cardExpMonth: null,
  cardExpYear: null,
  cardSavedAt: null,
};

export interface InitializePaymentOptions {
  email: string;
  amount: number; // in Naira (will be converted to kobo)
  schoolId: string;
  subscriptionId: string;
  tier: SubscriptionTier;
  isYearly: boolean;
  callbackUrl?: string;
  metadata?: Record<string, any>;
  /** What the payment buys; see quoteCheckout. */
  mode?: 'NEW' | 'RENEW' | 'UPGRADE';
  /** Keep the card and charge it when the period ends (ticked by default at checkout) */
  autoRenew?: boolean;
}

export interface PaymentResponse {
  success: boolean;
  message: string;
  data?: {
    reference: string;
    authorizationUrl: string;
    accessCode: string;
  };
}

export interface VerifyPaymentResult {
  success: boolean;
  reference: string;
  amount: number;
  status: string;
  metadata?: Record<string, any>;
}

export interface PaystackWebhookData {
  event: string;
  data: {
    reference: string;
    amount: number;
    status: string;
    customer: {
      email: string;
    };
    metadata?: Record<string, any>;
  };
}

import { MetricsService } from '../common/metrics/metrics.service';

/**
 * Payments Service - Handles Paystack integration for subscription payments
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly secretKey: string | null;
  private readonly baseUrl = 'https://api.paystack.co';

  // Pricing configuration (in Naira) - 3 tiers: FREE, PRO, PRO_PLUS
  private readonly pricing: Record<SubscriptionTier, { monthly: number; yearly: number }> = {
    [SubscriptionTier.FREE]: { monthly: 0, yearly: 0 },
    [SubscriptionTier.CORE]: { monthly: 0, yearly: 0 }, // per student per term only
    [SubscriptionTier.PRO]: { monthly: 49999, yearly: 499990 },
    [SubscriptionTier.PRO_PLUS]: { monthly: 99999, yearly: 999990 },
    [SubscriptionTier.CUSTOM]: { monthly: 0, yearly: 0 },
  };

  constructor(
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly subscriptionsService: SubscriptionsService,
    private readonly subscriptionBillingService: SubscriptionBillingService,
    private readonly metricsService: MetricsService,
    private readonly audit: SubscriptionAuditService,
    private readonly events: EventEmitter2,
    private readonly notifications: NotificationService,
    private readonly email: EmailService,
    private readonly planPricing: PlanPricingService,
  ) {
    this.secretKey = this.configService.get<string>('PAYSTACK_SECRET_KEY') || null;

    if (!this.secretKey) {
      this.logger.warn('PAYSTACK_SECRET_KEY not configured - payment features will be disabled');
    } else {
      this.logger.log('Paystack payment service initialized');
    }
  }

  /**
   * Check if Paystack is configured
   */
  isConfigured(): boolean {
    return !!this.secretKey;
  }

  /**
   * Get pricing for a tier
   */
  getPricing(tier: SubscriptionTier): { monthly: number; yearly: number } {
    return this.pricing[tier] || { monthly: 0, yearly: 0 };
  }

  /** Price of a plan as the Plans page sets it; the built-in table only when the plan has none. */
  async getPlanPrice(tier: SubscriptionTier, isYearly: boolean): Promise<number> {
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { tierCode: tier as any }, orderBy: { isPublic: 'desc' },
      select: { monthlyPrice: true, yearlyPrice: true },
    });
    const fromPlan = plan ? Number(isYearly ? plan.yearlyPrice : plan.monthlyPrice) : 0;
    if (fromPlan > 0) return Math.round(fromPlan);
    const fallback = this.getPricing(tier);
    return isYearly ? fallback.yearly : fallback.monthly;
  }

  /**
   * What a checkout costs and what it buys.
   * - NEW: no paid time left; a full period from today.
   * - RENEW: same plan with time left; a full period added after the current end (no discount).
   * - UPGRADE: a higher plan with time left; unused time on the old plan comes off the price
   *   and the new period starts today.
   * Moving to a lower paid plan mid-period is refused: it takes effect at renewal instead.
   */
  async quoteCheckout(
    schoolId: string,
    tier: SubscriptionTier,
    isYearly: boolean,
  ): Promise<{ amount: number; mode: 'NEW' | 'RENEW' | 'UPGRADE'; fullPrice: number }> {
    const fullPrice = await this.getPlanPrice(tier, isYearly);
    const current = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { billingModel: true, tier: true } });
    // Enterprise is a deal for school groups, set up by our team; only a school already on it renews here
    if (tier === SubscriptionTier.PRO_PLUS && current?.tier !== SubscriptionTier.PRO_PLUS) {
      throw new BadRequestException('Enterprise is arranged with our team for school groups. Talk to us at sales@myschoolbud.com.');
    }
    if (current?.billingModel === 'PER_STUDENT_TERM' || (await this.isPerStudentPlan(schoolId, tier))) {
      throw new BadRequestException('This plan is billed per student each term. Choose it on the Plan & billing page.');
    }
    if (fullPrice <= 0) {
      // Per-student plans (Core, and Pro once it moves) are paid by term bill, not checkout
      throw new BadRequestException('This plan is billed per student each term. Term billing opens soon.');
    }
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId } });
    const hasTimeLeft = !!sub?.endDate && sub.endDate.getTime() > Date.now() && sub.tier !== SubscriptionTier.FREE;
    if (!sub || !hasTimeLeft) return { amount: fullPrice, mode: 'NEW', fullPrice };
    if (sub.tier === tier) return { amount: fullPrice, mode: 'RENEW', fullPrice };

    const order: Record<string, number> = { FREE: 0, CORE: 1, PRO: 2, PRO_PLUS: 3, CUSTOM: 4 };
    if ((order[tier] ?? 0) < (order[sub.tier] ?? 0)) {
      throw new BadRequestException(
        'You can move to a smaller plan when this one ends. Until then you keep everything you paid for.',
      );
    }
    const unused = await this.unusedCredit(sub);
    // Paystack's smallest charge is ₦100
    return { amount: Math.max(100, Math.floor(fullPrice - unused)), mode: 'UPGRADE', fullPrice };
  }

  /** The school's plan for this tier is sold per student per term (not monthly). */
  private async isPerStudentPlan(schoolId: string, tier: SubscriptionTier): Promise<boolean> {
    if (tier === SubscriptionTier.FREE) return false;
    const price = await this.planPricing.priceForSchool(schoolId, tier as any).catch(() => null);
    return price?.pricingModel === 'PER_STUDENT_TERM';
  }

  /** Value of the time left on the current paid period, from what was last paid for it. */
  private async unusedCredit(sub: { id: string; endDate: Date | null }): Promise<number> {
    if (!sub.endDate) return 0;
    const lastPayment = await this.prisma.subscriptionPayment.findFirst({
      where: { subscriptionId: sub.id, status: 'SUCCESS', paidAt: { not: null } },
      orderBy: { paidAt: 'desc' },
    });
    if (!lastPayment?.paidAt) return 0;
    const total = sub.endDate.getTime() - lastPayment.paidAt.getTime();
    const left = sub.endDate.getTime() - Date.now();
    if (total <= 0 || left <= 0) return 0;
    return (Number(lastPayment.amount) * Math.min(left, total)) / total;
  }

  /**
   * Initialize a subscription payment
   */
  async initializePayment(options: InitializePaymentOptions): Promise<PaymentResponse> {
    if (!this.secretKey) {
      throw new BadRequestException('Payment service is not configured');
    }

    const { email, amount, schoolId, subscriptionId, tier, isYearly, metadata } = options;
    const mode = options.mode ?? 'NEW';

    // Generate unique reference
    const reference = `agora_sub_${schoolId.slice(-6)}_${Date.now()}_${Math.random().toString(36).slice(-4)}`;

    // Renewals are charged from the saved card by runAutoRenewals, never by Paystack plans:
    // our prices, upgrades and grace rules then stay in one place.
    const autoRenew = options.autoRenew !== false;

    // Amount in kobo (Paystack expects kobo)
    const amountInKobo = amount * 100;

    try {
      const payload: any = {
        email,
        amount: amountInKobo,
        reference,
        currency: 'NGN',
        callback_url: options.callbackUrl || `${this.configService.get('APP_URL')}/payment/callback`,
        metadata: {
          schoolId,
          subscriptionId,
          tier,
          isYearly,
          autoRenew,
          custom_fields: [
            { display_name: 'School ID', variable_name: 'school_id', value: schoolId },
            {
              display_name: 'Plan',
              variable_name: 'plan',
              value: `${tier} (${isYearly ? 'Yearly' : 'Monthly'})`,
            },
          ],
          ...metadata,
        },
      };

      const response = await fetch(`${this.baseUrl}/transaction/initialize`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = await response.json();

      if (!data.status) {
        this.logger.error(`Paystack initialize failed: ${data.message}`);
        throw new BadRequestException(data.message || 'Failed to initialize payment');
      }

      // Store payment record
      await (this.prisma.subscriptionPayment as any).create({
        data: {
          subscriptionId,
          amount,
          currency: 'NGN',
          status: 'PENDING',
          reference,
          type: 'INITIAL',
          provider: 'PAYSTACK',
          metadata: { tier, isYearly, mode, autoRenew },
        },
      });

      await this.audit.logChange({
        schoolId,
        action: 'PAYMENT_INITIALIZED',
        payload: { reference, tier, isYearly, mode, autoRenew },
      });

      return {
        success: true,
        message: 'Payment initialized',
        data: {
          reference,
          authorizationUrl: data.data.authorization_url,
          accessCode: data.data.access_code,
        },
      };
    } catch (error) {
      this.logger.error(`Payment initialization error: ${error}`);
      throw new BadRequestException('Failed to initialize payment. Please try again.');
    }
  }

  /**
   * Verify a payment
   */
  async verifyPayment(reference: string): Promise<VerifyPaymentResult> {
    if (!this.secretKey) {
      throw new BadRequestException('Payment service is not configured');
    }

    try {
      const response = await fetch(`${this.baseUrl}/transaction/verify/${reference}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.secretKey}`,
        },
      });

      const data = await response.json();

      if (!data.status) {
        return {
          success: false,
          reference,
          amount: 0,
          status: 'failed',
        };
      }

      const txData = data.data;

      // Handle successful payment immediately if verifying manually
      if (txData.status === 'success') {
        await this.handleSuccessfulPayment(reference, txData);
      }

      return {
        success: txData.status === 'success',
        reference: txData.reference,
        amount: txData.amount / 100,
        status: txData.status,
        metadata: txData.metadata,
      };
    } catch (error) {
      this.logger.error(`Payment verification error: ${error}`);
      throw new BadRequestException('Failed to verify payment');
    }
  }

  // ── Auto-renew ─────────────────────────────────────────────────────────────

  /** How long before the period ends the "we'll charge your card" reminder goes out. */
  private reminderLeadMs(): number {
    return isFastSubscriptionMode() ? Math.min(getSubscriptionPeriodMs() / 4, 2 * 3_600_000) : 3 * 86_400_000;
  }

  /** Gap between charge attempts on a card that failed. Grace time leaves room for a few. */
  private retryGapMs(): number {
    return isFastSubscriptionMode() ? Math.max(60_000, getSubscriptionGraceMs() / 4) : 86_400_000;
  }

  /** Attempts on one ended period before we stop and leave it to the school. */
  static readonly MAX_AUTO_CHARGE_ATTEMPTS = 4;

  /**
   * Runs with the billing lifecycle: reminds schools a charge is coming, then charges
   * the saved card of every auto-renewing plan that has ended. A failed card is retried
   * during grace time; the lifecycle pauses the school as usual if none succeed.
   */
  async runAutoRenewals(now = new Date()): Promise<{ reminded: number; charged: number; failed: number }> {
    const result = { reminded: 0, charged: 0, failed: 0 };
    if (!this.secretKey) return result;
    // Term-billed schools are charged per bill by TermBillingService
    const base = {
      autoRenew: true,
      cardAuthorizationCode: { not: null },
      tier: { not: SubscriptionTier.FREE as any },
      billingModel: 'FLAT_PERIOD' as const,
    };

    const [toRemind, toCharge] = await Promise.all([
      this.prisma.subscription.findMany({
        where: { ...base, endDate: { gt: now, lte: new Date(now.getTime() + this.reminderLeadMs()) } },
        include: { school: { select: { name: true } } },
      }),
      this.prisma.subscription.findMany({
        where: {
          ...base,
          endDate: { lte: now },
          billingPhase: { not: SchoolBillingPhase.ADMIN_ACTION_REQUIRED },
          autoChargeFailures: { lt: PaymentsService.MAX_AUTO_CHARGE_ATTEMPTS },
          OR: [{ lastAutoChargeAt: null }, { lastAutoChargeAt: { lte: new Date(now.getTime() - this.retryGapMs()) } }],
        },
        include: { school: { select: { name: true } } },
      }),
    ]);

    for (const sub of toRemind) {
      if (await this.isPerStudentPlan(sub.schoolId, (sub.pendingTier ?? sub.tier) as any)) continue;
      if (sub.renewalReminderFor?.getTime() === sub.endDate!.getTime()) continue;
      await this.prisma.subscription.update({ where: { id: sub.id }, data: { renewalReminderFor: sub.endDate } });
      await this.sendChargeReminder(sub, sub.school.name);
      result.reminded++;
    }

    for (const sub of toCharge) {
      // A plan now sold per term is not renewed monthly: the school moves to term billing instead
      if (await this.isPerStudentPlan(sub.schoolId, (sub.pendingTier ?? sub.tier) as any)) continue;
      const ok = await this.chargeSavedCard(sub, sub.school.name, now);
      if (ok === true) result.charged++;
      else if (ok === false) result.failed++;
    }
    if (result.reminded || result.charged || result.failed) {
      this.logger.log(`Auto-renew: ${result.reminded} reminded, ${result.charged} charged, ${result.failed} failed`);
    }
    return result;
  }

  /** true = paid, false = declined, null = still pending (the webhook finishes it). */
  private async chargeSavedCard(sub: any, schoolName: string, now: Date): Promise<boolean | null> {
    const isYearly = !!sub.billingYearly;
    const amount = await this.getPlanPrice(sub.tier, isYearly);
    const reference = `msb_renew_${sub.schoolId.slice(-6)}_${now.getTime()}_${Math.random().toString(36).slice(-4)}`;
    // Claim the attempt first so an overlapping run can't charge twice
    const claimed = await this.prisma.subscription.updateMany({
      where: { id: sub.id, lastAutoChargeAt: sub.lastAutoChargeAt },
      data: { lastAutoChargeAt: now },
    });
    if (claimed.count === 0) return null;

    await this.prisma.subscriptionPayment.create({
      data: {
        subscriptionId: sub.id,
        amount,
        currency: 'NGN',
        status: 'PENDING',
        reference,
        type: 'RECURRING',
        provider: 'PAYSTACK',
        metadata: { tier: sub.tier, isYearly, mode: 'RENEW', autoRenew: true, automatic: true },
      },
    });

    let data: any = null;
    try {
      const res = await fetch(`${this.baseUrl}/transaction/charge_authorization`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorization_code: sub.cardAuthorizationCode,
          email: sub.cardEmail,
          amount: amount * 100,
          currency: 'NGN',
          reference,
          metadata: { schoolId: sub.schoolId, subscriptionId: sub.id, tier: sub.tier, isYearly, automatic: true },
        }),
      });
      data = await res.json();
    } catch (e) {
      // Network trouble: no charge happened that we know of; try again next run
      this.logger.warn(`Auto-renew charge request failed for ${sub.schoolId}: ${e}`);
      await this.prisma.subscriptionPayment.update({ where: { reference }, data: { status: 'FAILED' } });
      return null;
    }

    const status = data?.data?.status;
    await this.audit.logChange({
      schoolId: sub.schoolId,
      action: 'AUTO_RENEW_CHARGE',
      payload: { reference, amount, status: status ?? 'error', message: data?.data?.gateway_response ?? data?.message },
    });

    if (data?.status && status === 'success') {
      await this.handleSuccessfulPayment(reference, data.data);
      return true;
    }
    if (data?.status && (status === 'pending' || status === 'processing')) return null;

    // Declined (or the card needs the owner present, e.g. an OTP): count it and tell the school
    const failures = sub.autoChargeFailures + 1;
    await this.prisma.$transaction([
      this.prisma.subscriptionPayment.update({ where: { reference }, data: { status: 'FAILED' } }),
      this.prisma.subscription.update({ where: { id: sub.id }, data: { autoChargeFailures: failures } }),
    ]);
    await this.sendChargeFailed(sub, schoolName, amount, data?.data?.gateway_response || data?.message, failures);
    return false;
  }

  private naira(n: number) {
    return `₦${Math.round(n).toLocaleString('en-NG')}`;
  }

  private when(d: Date) {
    const soon = Math.abs(d.getTime() - Date.now()) < 2 * 86_400_000;
    return d.toLocaleString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      ...(soon ? { hour: '2-digit', minute: '2-digit' } : {}),
    });
  }

  private cardLabel(sub: { cardBrand?: string | null; cardLast4?: string | null }) {
    return `${sub.cardBrand ? sub.cardBrand.toUpperCase() + ' ' : ''}card ending ${sub.cardLast4 ?? '••••'}`;
  }

  private async sendChargeReminder(sub: any, schoolName: string) {
    const amount = await this.getPlanPrice(sub.tier, !!sub.billingYearly);
    const when = this.when(sub.endDate);
    const body = `We'll charge ${this.naira(amount)} to your ${this.cardLabel(sub)} on ${when} to renew your plan.`;
    await this.notifications
      .notifySchoolLeaders(sub.schoolId, {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: 'Renews soon',
        body,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'UPCOMING_CHARGE' },
      })
      .catch((e) => this.logger.warn(`Reminder notice failed: ${e}`));
    if (sub.cardEmail) {
      await this.email
        .sendBillingEmail({
          schoolId: sub.schoolId,
          schoolName,
          to: sub.cardEmail,
          subject: `Your Schoolbud plan renews on ${when}`,
          heading: 'Your plan renews soon',
          message: body,
          rows: [
            ['Plan', this.planName(sub.tier, !!sub.billingYearly)],
            ['Amount', this.naira(amount)],
            ['Card', this.cardLabel(sub)],
            ['Charge date', when],
          ],
          note: 'Nothing to do if this is right. To stop it, turn off auto-renew on the Plan & billing page before then.',
        })
        .catch((e) => this.logger.warn(`Reminder email failed: ${e}`));
    }
  }

  private async sendChargeFailed(sub: any, schoolName: string, amount: number, reason: string | undefined, failures: number) {
    const lastTry = failures >= PaymentsService.MAX_AUTO_CHARGE_ATTEMPTS;
    const body = lastTry
      ? `We couldn't charge your ${this.cardLabel(sub)} for your plan, and won't try again. Renew on the Plan & billing page to avoid a pause.`
      : `We couldn't charge your ${this.cardLabel(sub)} for your plan${reason ? ` (${reason})` : ''}. We'll try again, or you can renew now with another card.`;
    await this.notifications
      .notifySchoolLeaders(sub.schoolId, {
        type: 'SUBSCRIPTION_BILLING_REMINDER',
        title: 'Subscription',
        subtitle: 'Payment failed',
        body,
        link: '/dashboard/school/subscription',
        metadata: { kind: 'CHARGE_FAILED' },
      })
      .catch((e) => this.logger.warn(`Failed-charge notice failed: ${e}`));
    if (sub.cardEmail) {
      await this.email
        .sendBillingEmail({
          schoolId: sub.schoolId,
          schoolName,
          to: sub.cardEmail,
          subject: "We couldn't renew your Schoolbud plan",
          heading: "Your card wasn't charged",
          message: body,
          rows: [
            ['Amount', this.naira(amount)],
            ['Card', this.cardLabel(sub)],
          ],
          note: 'Everything keeps working during your grace time.',
          tone: 'warning',
        })
        .catch((e) => this.logger.warn(`Failed-charge email failed: ${e}`));
    }
  }

  private planName(tier: string, isYearly: boolean) {
    const name = tier === 'PRO_PLUS' ? 'Enterprise' : tier === 'PRO' ? 'Pro' : tier;
    return `${name}, ${isYearly ? 'yearly' : 'monthly'}`;
  }

  private async sendReceipt(r: {
    schoolId: string;
    to?: string | null;
    amount: number;
    tier: string;
    endDate: Date;
    automatic: boolean;
    autoRenew: boolean;
    last4?: string | null;
  }) {
    if (!r.to) return;
    try {
      const school = await this.prisma.school.findUnique({ where: { id: r.schoolId }, select: { name: true } });
      const schoolName = school?.name ?? 'Your school';
      await this.email.sendBillingEmail({
        schoolId: r.schoolId,
        schoolName,
        to: r.to,
        subject: `Receipt: ${this.naira(r.amount)} for Schoolbud`,
        heading: 'Payment received',
        message: r.automatic
          ? `We renewed your plan with your card ending ${r.last4 ?? '••••'}. Thank you.`
          : 'Thank you. Your plan is active.',
        rows: [
          ['Plan', r.tier === 'PRO_PLUS' ? 'Enterprise' : r.tier === 'PRO' ? 'Pro' : r.tier],
          ['Amount', this.naira(r.amount)],
          ['Paid until', this.when(r.endDate)],
          ['Auto-renew', r.autoRenew ? `On${r.last4 ? `, card ending ${r.last4}` : ''}` : 'Off'],
        ],
        tone: 'success',
      });
    } catch (e) {
      this.logger.warn(`Receipt email failed: ${e}`);
    }
  }

  /** Turn auto-renew on or off. On needs a saved card, which comes from paying once by card. */
  async setAutoRenew(schoolId: string, enabled: boolean, actorUserId?: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId } });
    if (!sub) throw new BadRequestException('No plan found');
    if (enabled && !sub.cardAuthorizationCode) {
      throw new BadRequestException('Pay once by card with "Renew automatically" ticked to turn this on.');
    }
    await this.prisma.subscription.update({
      where: { schoolId },
      data: { autoRenew: enabled, isRecurring: enabled, ...(enabled ? { autoChargeFailures: 0 } : {}) },
    });
    await this.audit.logChange({ schoolId, action: enabled ? 'AUTO_RENEW_ON' : 'AUTO_RENEW_OFF', payload: { actorUserId } });
    return { autoRenew: enabled };
  }

  /** Forget the saved card (and stop auto-renew). */
  async removeCard(schoolId: string, actorUserId?: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId } });
    if (!sub) throw new BadRequestException('No plan found');
    if (sub.cardAuthorizationCode) await this.deactivateCard(sub.cardAuthorizationCode);
    await this.prisma.subscription.update({
      where: { schoolId },
      data: { autoRenew: false, isRecurring: false, ...EMPTY_CARD },
    });
    await this.audit.logChange({ schoolId, action: 'CARD_REMOVED', payload: { actorUserId } });
    return { removed: true };
  }

  /**
   * Verify Paystack webhook signature
   */
  verifyWebhookSignature(body: string, signature: string): boolean {
    if (!this.secretKey) return false;

    const hash = crypto.createHmac('sha512', this.secretKey).update(body).digest('hex');

    return hash === signature;
  }

  /**
   * Handle successful payment - upgrade subscription
   */
  async handleSuccessfulPayment(reference: string, paystackData?: any): Promise<void> {
    // Term bills settle in TermBillingService, which re-verifies with Paystack itself
    if (reference.startsWith(TERM_BILL_REF_PREFIX)) {
      await this.events.emitAsync(TERM_BILL_PAYSTACK_EVENT, { event: 'charge.success', data: { reference } });
      return;
    }
    // Check idempotency
    if (await this.audit.isProcessed(reference)) {
      this.logger.log(`Payment ${reference} already processed (idempotency)`);
      return;
    }

    // Get payment record
    const payment = await this.prisma.subscriptionPayment.findUnique({
      where: { reference },
      include: { subscription: true },
    });

    if (!payment) {
      this.logger.warn(`Payment not found: ${reference}`);
      return;
    }

    if (payment.status === 'SUCCESS') {
      this.logger.warn(`Payment already marked as SUCCESS: ${reference}`);
      // Record idempotency just in case it was missed
      await this.audit.recordIdempotency(reference, 'PROCESSED', { status: 'already_success' });
      return;
    }

    const metadata = payment.metadata as {
      tier: SubscriptionTier;
      isYearly: boolean;
      planCode?: string;
      isRecurring?: boolean;
      mode?: 'NEW' | 'RENEW' | 'UPGRADE';
      autoRenew?: boolean;
      automatic?: boolean;
    } | null;
    if (!metadata) {
      this.logger.error(`Payment metadata missing: ${reference}`);
      return;
    }

    // Update payment status
    await this.prisma.subscriptionPayment.update({
      where: { reference },
      data: {
        status: 'SUCCESS',
        paidAt: new Date(),
      },
    });

    // Record Metric
    this.metricsService.businessRevenueTotal.inc(
      { tier: metadata.tier, plan: metadata.isYearly ? 'yearly' : 'monthly' },
      Number(payment.amount)
    );

    // Calculate new end date (1 month / 1 year, or the fast-mode day/week period)
    const now = new Date();
    const currentEnd = payment.subscription.endDate;
    const extendsCurrent =
      metadata.mode !== 'UPGRADE' &&
      payment.subscription.tier === metadata.tier &&
      !!currentEnd &&
      currentEnd.getTime() > now.getTime();
    const base = extendsCurrent ? new Date(currentEnd!) : now;
    const endDate = addPaidPeriod(base, metadata.isYearly);

    const { planId, ...limits } = await this.subscriptionsService.getPlanLimitCaps(
      payment.subscription.schoolId,
      metadata.tier,
    );

    const sub = payment.subscription;
    let newAiCredits = limits.aiCredits;
    if (limits.aiCredits === -1) {
      newAiCredits = -1;
    } else if (limits.aiCredits > 0 && sub.aiCredits !== -1) {
      const rolloverCredits = Math.max(0, sub.aiCredits - sub.aiCreditsUsed);
      newAiCredits = limits.aiCredits + rolloverCredits;
    }

    const customerId = paystackData?.customer?.customer_code;
    const card = this.cardUpdate(metadata.autoRenew, paystackData, sub);

    // Atomically update the subscription
    await this.subscriptionBillingService.onSuccessfulPaidRenewal(payment.subscription.schoolId, {
      tier: metadata.tier as any,
      ...(planId ? { planId } : {}),
      endDate,
      isActive: true,
      maxStudents: limits.maxStudents,
      maxTeachers: limits.maxTeachers,
      maxAdmins: limits.maxAdmins,
      aiCredits: newAiCredits,
      aiCreditsUsed: 0,
      lastCreditReset: new Date(),
      paystackCustomerId: customerId || undefined,
      billingYearly: !!metadata.isYearly,
      lastAutoChargeAt: null,
      autoChargeFailures: 0,
      ...card,
    });

    // Record idempotency
    await this.audit.recordIdempotency(reference, 'PROCESSED', { 
      schoolId: payment.subscription.schoolId,
      tier: metadata.tier,
      endDate 
    });

    // Sync tool access
    await this.subscriptionsService.syncToolAccessForTier(
      payment.subscription.schoolId,
      payment.subscriptionId,
      metadata.tier
    );

    this.logger.log(
      `Subscription processed successfully: ${payment.subscription.schoolId} -> ${metadata.tier} (auto-renew: ${card.autoRenew ?? sub.autoRenew})`,
    );

    await this.sendReceipt({
      schoolId: payment.subscription.schoolId,
      to: paystackData?.customer?.email || sub.cardEmail,
      amount: Number(payment.amount),
      tier: metadata.tier,
      endDate,
      automatic: !!metadata.automatic,
      autoRenew: card.autoRenew ?? sub.autoRenew,
      last4: card.cardLast4 ?? sub.cardLast4,
    });
  }

  /**
   * What a successful payment does to the saved card.
   * - Box ticked and the card is reusable: keep this card (it replaces any older one).
   * - Box unticked: forget the card and stop auto-renew; that was the school's choice.
   * - Ticked but not reusable (a bank transfer, some cards): leave things as they were.
   */
  private cardUpdate(
    autoRenewChosen: boolean | undefined,
    paystackData: any,
    sub: { cardAuthorizationCode: string | null },
  ): Partial<{
    autoRenew: boolean;
    isRecurring: boolean;
    cardAuthorizationCode: string | null;
    cardEmail: string | null;
    cardLast4: string | null;
    cardBrand: string | null;
    cardBank: string | null;
    cardExpMonth: string | null;
    cardExpYear: string | null;
    cardSavedAt: Date | null;
  }> {
    if (autoRenewChosen === false) {
      if (sub.cardAuthorizationCode) void this.deactivateCard(sub.cardAuthorizationCode);
      return { autoRenew: false, isRecurring: false, ...EMPTY_CARD };
    }
    const auth = paystackData?.authorization;
    if (!auth?.reusable || !auth?.authorization_code || auth.channel !== 'card') return {};
    if (sub.cardAuthorizationCode && sub.cardAuthorizationCode !== auth.authorization_code) {
      void this.deactivateCard(sub.cardAuthorizationCode);
    }
    return {
      autoRenew: true,
      isRecurring: true,
      cardAuthorizationCode: auth.authorization_code,
      cardEmail: paystackData?.customer?.email ?? null,
      cardLast4: auth.last4 ?? null,
      cardBrand: auth.card_type ? String(auth.card_type).trim() : auth.brand ?? null,
      cardBank: auth.bank ?? null,
      cardExpMonth: auth.exp_month ?? null,
      cardExpYear: auth.exp_year ?? null,
      cardSavedAt: new Date(),
    };
  }

  /** Tell Paystack a saved card may no longer be charged. Best effort: we forget it either way. */
  private async deactivateCard(authorizationCode: string): Promise<void> {
    if (!this.secretKey) return;
    try {
      await fetch(`${this.baseUrl}/customer/deactivate_authorization`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ authorization_code: authorizationCode }),
      });
    } catch (e) {
      this.logger.warn(`Could not deactivate a saved card on Paystack: ${e}`);
    }
  }

  /**
   * Process Paystack webhook
   */
  async processWebhook(event: string, data: any): Promise<void> {
    this.logger.log(`Processing webhook: ${event}`);

    // School fees share this webhook (Paystack allows one URL per account): hand them to the
    // bursary, which re-verifies with Paystack before confirming anything.
    if (
      (event === 'charge.success' || event === 'charge.failed') &&
      (data?.metadata?.product === 'SCHOOL_FEES' || String(data?.reference || '').startsWith('msb_fee_'))
    ) {
      await this.events.emitAsync('paystack.school-fee', { event, data });
      return;
    }
    // Refunds of school-fee payments: the bursary re-checks with Paystack and undoes the payment.
    if (event.startsWith('refund.')) {
      const ref = String(data?.transaction_reference ?? data?.transaction?.reference ?? data?.reference ?? '');
      if (ref.startsWith('msb_fee_')) {
        await this.events.emitAsync('paystack.school-fee', { event, data: { ...data, reference: ref } });
        return;
      }
    }

    if (
      (event === 'charge.success' || event === 'charge.failed') &&
      (data?.metadata?.product === 'TERM_BILL' || String(data?.reference || '').startsWith(TERM_BILL_REF_PREFIX))
    ) {
      await this.events.emitAsync(TERM_BILL_PAYSTACK_EVENT, { event, data });
      return;
    }

    // Handle initial payment success (standard transaction)
    if (event === 'charge.success') {
      if (data?.metadata?.product === 'BUD' || String(data?.reference || '').startsWith('agora_bud_')) {
        await this.handleBudPaymentSuccess(data.reference, data);
        return;
      }
      await this.handleSuccessfulPayment(data.reference, data);
      return;
    }

    // For other events, we might not have a reference, so we find the school by subscription code or email
    const subscriptionCode = data.subscription_code || data.subscription?.subscription_code;
    const customerEmail = data.customer?.email;

    let schoolId: string | null = null;

    if (subscriptionCode) {
      const sub = await this.prisma.subscription.findFirst({
        where: { paystackSubscriptionCode: subscriptionCode },
      });
      schoolId = sub?.schoolId || null;
    }

    if (!schoolId && customerEmail) {
      const school = await this.prisma.school.findFirst({
        where: { email: customerEmail },
      });
      schoolId = school?.id || null;
    }

    if (!schoolId) {
      this.logger.warn(`Webhook ${event} received but no school found for sub: ${subscriptionCode} or email: ${customerEmail}`);
      return;
    }

    switch (event) {
      case 'invoice.create':
        await this.audit.logChange({
          schoolId,
          action: 'INVOICE_CREATED',
          payload: { amount: data.amount, periodStart: data.period_start, periodEnd: data.period_end },
        });
        break;

      case 'invoice.payment_failed':
        await this.subscriptionBillingService.handleFailedRenewal(schoolId, 'Paystack recurring payment failed');
        break;

      case 'subscription.disable':
        await this.subscriptionBillingService.lockSchoolDueToPayment(schoolId, 'Paystack subscription disabled');
        break;

      case 'subscription.not_renew':
        await this.audit.logChange({
          schoolId,
          action: 'SUBSCRIPTION_NON_RENEWAL_SET',
          payload: { reason: 'User disabled auto-renew on Paystack' },
        });
        break;

      case 'charge.failed':
        await this.prisma.subscriptionPayment.updateMany({
          where: { reference: data.reference },
          data: { status: 'FAILED' },
        });
        break;

      default:
        this.logger.log(`Unhandled webhook event: ${event}`);
    }
  }

  async initializeBudPayment(options: {
    email: string;
    userId: string;
    studentId: string;
    planId: string;
    schoolId?: string;
    callbackUrl?: string;
  }) {
    if (!this.secretKey) throw new BadRequestException('Payment service is not configured');
    const plan = await this.prisma.budPlan.findUnique({ where: { id: options.planId } });
    if (!plan || !plan.isActive || plan.forSchools) throw new BadRequestException('Bud plan not found');
    // The school already pays for this student's Bud: nothing to buy, so nothing to refund later.
    const covered = await this.prisma.budSubscription.findFirst({
      where: { studentId: options.studentId, status: 'ACTIVE', endDate: { gt: new Date() }, plan: { forSchools: true } },
      select: { endDate: true },
    });
    if (covered) {
      throw new BadRequestException(
        `Your school already covers Bud for you until ${covered.endDate!.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' })}.`,
      );
    }
    const reference = `agora_bud_${options.studentId.slice(-6)}_${Date.now()}`;
    const payload = {
      email: options.email,
      amount: plan.priceKobo,
      // One-off payment per period: students' cards are never charged again automatically.
      reference,
      currency: 'NGN',
      callback_url:
        options.callbackUrl || `${this.configService.get('APP_URL')}/dashboard/student/bud/subscribe/callback`,
      metadata: {
        product: 'BUD',
        userId: options.userId,
        studentId: options.studentId,
        planId: plan.id,
        schoolId: options.schoolId,
      },
    };
    const response = await fetch(`${this.baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!data.status) throw new BadRequestException(data.message || 'Failed to initialize Bud payment');
    await this.prisma.budPayment.create({
      data: {
        userId: options.userId,
        reference,
        amountKobo: plan.priceKobo,
        status: 'PENDING',
        metadata: payload.metadata,
      },
    });
    return { authorizationUrl: data.data.authorization_url, reference };
  }

  /**
   * A Bud boost (pricing plan phase 6b): extra Bud usage, spent only once a daily, weekly or plan
   * limit is reached, kept until the student's plan period ends. A one-off payment.
   */
  budBoost() {
    const n = (k: string, d: number) => {
      const v = Number(this.configService.get<string>(k));
      return Number.isFinite(v) && v > 0 ? v : d;
    };
    return { priceKobo: n('BUD_BOOST_PRICE_KOBO', 100_000), tokens: n('BUD_BOOST_TOKENS', 1_200_000) };
  }

  async initializeBudBoost(options: { email: string; userId: string; studentId: string; callbackUrl?: string }) {
    if (!this.secretKey) throw new BadRequestException('Payment service is not configured');
    const sub = await this.prisma.budSubscription.findUnique({ where: { studentId: options.studentId }, select: { status: true, endDate: true } });
    if (!sub || sub.status !== 'ACTIVE' || !sub.endDate || sub.endDate <= new Date()) {
      throw new BadRequestException('A Bud boost adds to a paid Bud plan. Get a plan first.');
    }
    const boost = this.budBoost();
    const reference = `agora_bud_boost_${options.studentId.slice(-6)}_${Date.now()}`;
    const metadata = { product: 'BUD', kind: 'BOOST', userId: options.userId, studentId: options.studentId, tokens: boost.tokens };
    const response = await fetch(`${this.baseUrl}/transaction/initialize`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: options.email,
        amount: boost.priceKobo,
        reference,
        currency: 'NGN',
        callback_url: options.callbackUrl || `${this.configService.get('APP_URL')}/dashboard/student/bud/subscribe/callback`,
        metadata,
      }),
    });
    const data = await response.json();
    if (!data.status) throw new BadRequestException(data.message || 'Failed to start the Bud boost payment');
    await this.prisma.budPayment.create({ data: { userId: options.userId, reference, amountKobo: boost.priceKobo, status: 'PENDING', metadata } });
    return { authorizationUrl: data.data.authorization_url, reference };
  }

  async verifyBudReference(reference: string): Promise<{ success: boolean; data?: any }> {
    if (!this.secretKey) throw new BadRequestException('Payment service is not configured');
    const response = await fetch(`${this.baseUrl}/transaction/verify/${reference}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.secretKey}` },
    });
    const data = await response.json();
    return { success: Boolean(data.status && data.data?.status === 'success'), data: data.data };
  }

  async handleBudPaymentSuccess(reference: string, paystackData?: any) {
    const payment = await this.prisma.budPayment.findUnique({ where: { reference } });
    if (!payment) {
      this.logger.warn(`Bud payment not found: ${reference}`);
      return;
    }
    if (payment.status === 'SUCCESS') return;
    // Paid less than asked (a tampered checkout): never switch anything on.
    if (paystackData?.amount != null && Number(paystackData.amount) < payment.amountKobo) {
      this.logger.warn(`Bud payment ${reference} paid ${paystackData.amount} of ${payment.amountKobo} kobo`);
      return;
    }
    const meta = (payment.metadata || paystackData?.metadata || {}) as any;
    if (meta.kind === 'BOOST') {
      await this.prisma.$transaction(async (tx) => {
        const claimed = await tx.budPayment.updateMany({ where: { id: payment.id, status: 'PENDING' }, data: { status: 'SUCCESS', paystackResponse: paystackData || {} } });
        if (!claimed.count) return;
        const sub = await tx.budSubscription.findUnique({ where: { studentId: meta.studentId }, select: { id: true, endDate: true, boostTokens: true, boostUntil: true } });
        if (!sub) return;
        const now = new Date();
        const left = sub.boostUntil && sub.boostUntil > now ? sub.boostTokens : 0;
        const until = sub.endDate && sub.endDate > now ? sub.endDate : new Date(now.getTime() + 30 * 86_400_000);
        await tx.budSubscription.update({
          where: { id: sub.id },
          data: { boostTokens: left + Number(meta.tokens || this.budBoost().tokens), boostUntil: until },
        });
        await tx.budPayment.update({ where: { id: payment.id }, data: { subscriptionId: sub.id } });
      });
      return;
    }
    const plan = await this.prisma.budPlan.findUnique({ where: { id: meta.planId } });
    if (!plan) return;
    const end = new Date();
    if (plan.interval === 'TERMLY') end.setDate(end.getDate() + 120);
    else if (plan.interval === 'TRIAL') end.setDate(end.getDate() + 7);
    else end.setMonth(end.getMonth() + 1);

    const sub = await this.prisma.budSubscription.upsert({
      where: { studentId: meta.studentId },
      create: {
        userId: meta.userId,
        studentId: meta.studentId,
        schoolId: meta.schoolId || null,
        planId: plan.id,
        status: 'ACTIVE',
        endDate: end,
        aiCredits: plan.aiCredits,
        aiCreditsUsed: 0,
      },
      update: {
        planId: plan.id,
        status: 'ACTIVE',
        endDate: end,
        aiCredits: plan.aiCredits,
        aiCreditsUsed: 0,
      },
    });
    await this.prisma.budPayment.update({
      where: { id: payment.id },
      data: { status: 'SUCCESS', subscriptionId: sub.id, paystackResponse: paystackData || {} },
    });
  }
}
