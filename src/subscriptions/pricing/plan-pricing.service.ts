import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { countryCode } from './country';
import { quoteTerm, quoteYearUpfront, TermQuote, VolumeBand } from './term-quote';

export interface ResolvedPlanPrice {
  planId: string;
  tier: SubscriptionTier;
  planName: string;
  pricingModel: 'FLAT_PERIOD' | 'PER_STUDENT_TERM';
  country: string;
  currency: string;
  pricePerStudent: number;
  termMinimum: number;
  /** Per online fee payment; null = the platform default. */
  processingFee: number | null;
  bands: VolumeBand[];
  aiCreditsPerStudent: number;
  minAiCredits: number;
}

export interface SchoolTermQuote extends ResolvedPlanPrice {
  quote: TermQuote;
  year: { fullYear: number; upfront: number };
}

const planSelect = {
  id: true,
  tierCode: true,
  name: true,
  pricingModel: true,
  volumeBands: true,
  aiCreditsPerStudent: true,
  minAiCredits: true,
  prices: true,
} satisfies Prisma.SubscriptionPlanSelect;

/**
 * Which plan and price apply to a school: its own custom plan for the tier if it has one,
 * else the public plan; priced in the school's country.
 */
@Injectable()
export class PlanPricingService {
  constructor(private readonly prisma: PrismaService) {}

  /** The plan a school buys for a tier: its custom plan first, then the public one. */
  async planForSchool(schoolId: string, tier: SubscriptionTier) {
    const plans = await this.prisma.subscriptionPlan.findMany({
      where: { tierCode: tier, OR: [{ customSchoolId: schoolId }, { isPublic: true, customSchoolId: null }] },
      select: { ...planSelect, customSchoolId: true },
    });
    return plans.find((p) => p.customSchoolId === schoolId) ?? plans[0] ?? null;
  }

  async priceForSchool(schoolId: string, tier: SubscriptionTier): Promise<ResolvedPlanPrice | null> {
    const [plan, school] = await Promise.all([
      this.planForSchool(schoolId, tier),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { country: true } }),
    ]);
    if (!plan) return null;
    return this.resolve(plan, countryCode(school?.country));
  }

  /** What a school would pay for a term with `students` students (defaults to its current count). */
  async quoteForSchool(schoolId: string, tier: SubscriptionTier, students?: number): Promise<SchoolTermQuote> {
    const [price, count] = await Promise.all([
      this.priceForSchool(schoolId, tier),
      students === undefined ? this.countBillableStudents(schoolId) : Promise.resolve(students),
    ]);
    if (!price) throw new NotFoundException('That plan is not available for your school.');
    return this.withQuote(price, count);
  }

  /** Public pricing page / estimator: a public plan's price in a country. */
  async quotePublic(tier: SubscriptionTier, country: string, students: number): Promise<SchoolTermQuote> {
    const plan = await this.prisma.subscriptionPlan.findFirst({
      where: { tierCode: tier, isPublic: true, customSchoolId: null },
      select: planSelect,
    });
    if (!plan) throw new NotFoundException('That plan is not available.');
    const price = this.resolve(plan, countryCode(country));
    if (!price) throw new NotFoundException('That plan has no price for this country yet.');
    return this.withQuote(price, students);
  }

  /**
   * Students a term bill would count today: active, not billing-locked enrolments.
   * Phase 2 counts per section on count day; this is the school-wide figure.
   */
  async countBillableStudents(schoolId: string): Promise<number> {
    return this.prisma.student.count({
      where: { enrollments: { some: { schoolId, isActive: true, billingLocked: false } } },
    });
  }

  private withQuote(price: ResolvedPlanPrice, students: number): SchoolTermQuote {
    const input = {
      students,
      pricePerStudent: price.pricePerStudent,
      termMinimum: price.termMinimum,
      bands: price.bands,
      aiCreditsPerStudent: price.aiCreditsPerStudent,
      minAiCredits: price.minAiCredits,
    };
    const year = quoteYearUpfront(input);
    return { ...price, quote: year.term, year: { fullYear: year.fullYear, upfront: year.upfront } };
  }

  /** A plan's price row for a country; null when it has none (the country isn't open on this plan). */
  private resolve(
    plan: Prisma.SubscriptionPlanGetPayload<{ select: typeof planSelect }>,
    country: string,
  ): ResolvedPlanPrice | null {
    const row = plan.prices.find((p) => p.country === country && p.isActive);
    if (!row) return null;
    return {
      planId: plan.id,
      tier: plan.tierCode,
      planName: plan.name,
      pricingModel: plan.pricingModel,
      country,
      currency: row.currency,
      pricePerStudent: Number(row.termPricePerStudent),
      termMinimum: Number(row.termMinimum),
      processingFee: row.processingFee === null ? null : Number(row.processingFee),
      bands: (Array.isArray(plan.volumeBands) ? plan.volumeBands : []) as unknown as VolumeBand[],
      aiCreditsPerStudent: plan.aiCreditsPerStudent,
      minAiCredits: plan.minAiCredits,
    };
  }
}
