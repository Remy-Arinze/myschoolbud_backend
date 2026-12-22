import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { paidExtrasOn } from '../subscriptions/plan-access';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { schoolIdFrom } from './bursary.util';

/**
 * Fee collection is open to every plan (pricing decision, 12/2026).
 *
 *  - FULL  on Core, Pro and up: everything.
 *  - BASIC on Free: fee plans, auto-billing, online payment, proofs, receipts and the standard
 *          reminders. The paid extras (Insights, the yearly price review, custom reminder rules,
 *          the two-person proof check) need Core or above.
 *
 * Schools under review are kept out by VerifiedSchoolGuard, whatever the plan.
 */
export type BursaryMode = 'FULL' | 'BASIC';

/** Which mode an endpoint needs. Default: BASIC (every plan). Mark the paid extras FULL. */
export type BursaryNeed = 'FULL' | 'BASIC' | 'OPEN';
export const BURSARY_NEED = 'bursaryNeed';
/** Mark an endpoint's requirement; without it, any plan may use it. */
export const BursaryNeeds = (need: BursaryNeed) => SetMetadata(BURSARY_NEED, need);

/**
 * Prisma filter: schools whose paid extras are on (a school without a subscription row is on Free).
 * A paid school that has reached "admin action required" has its extras paused until it renews.
 */
export const PAID_SCHOOL: Prisma.SchoolWhereInput = {
  subscription: { is: { tier: { not: 'FREE' }, billingPhase: { not: 'ADMIN_ACTION_REQUIRED' } } },
};

/** Are the school's paid extras on (Bursary's Insights, price review, custom reminders, two-person check)? */
export async function isPaidSchool(prisma: PrismaService, schoolId: string): Promise<boolean> {
  const sub = await prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true, billingPhase: true } });
  return paidExtrasOn(sub);
}

/** Thrown when a Free school reaches for a paid extra. */
export function paidExtraError(what = 'This') {
  return new ForbiddenException({
    error: 'BURSARY_UPGRADE',
    message: `${what} is part of Core and Pro, and works while your school's plan is paid up.`,
  });
}

const TTL_MS = 30_000;

@Injectable()
export class BursaryAccessService {
  private cache = new Map<string, { at: number; mode: BursaryMode; tier: string }>();

  constructor(private readonly prisma: PrismaService) {}

  async mode(schoolId: string): Promise<{ mode: BursaryMode; tier: string }> {
    const hit = this.cache.get(schoolId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit;
    const sub = await this.prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true } });
    const tier = sub?.tier ?? 'FREE';
    const value = { at: Date.now(), mode: (tier !== 'FREE' ? 'FULL' : 'BASIC') as BursaryMode, tier };
    this.cache.set(schoolId, value);
    return value;
  }

  /** Forget a school's cached mode (after an upgrade or downgrade). */
  forget(schoolId: string) {
    this.cache.delete(schoolId);
  }

  /** What the Bursary screens need: the mode, and the plan that opens the extras. */
  async state(schoolId: string) {
    this.forget(schoolId);
    const { mode, tier } = await this.mode(schoolId);
    const [core, school] = await Promise.all([
      mode === 'FULL'
        ? null
        : this.prisma.subscriptionPlan.findFirst({
            where: { tierCode: 'CORE', isPublic: true, customSchoolId: null },
            select: { name: true },
          }),
      this.prisma.school.findUnique({ where: { id: schoolId }, select: { registrationStatus: true } }),
    ]);
    return {
      mode,
      tier,
      /** The school is still being reviewed: Bursary waits for verification whatever the plan. */
      underReview: school?.registrationStatus === 'UNAPPROVED',
      /** The plan that opens the paid extras (BASIC only). */
      upgradeTo: core ? { name: core.name || 'Core' } : mode === 'FULL' ? null : { name: 'Core' },
    };
  }
}

/** Enforces BursaryNeeds on the Bursary admin endpoints. */
@Injectable()
export class BursaryPlanGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: BursaryAccessService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const declared = this.reflector.getAllAndOverride<BursaryNeed | undefined>(BURSARY_NEED, [ctx.getHandler(), ctx.getClass()]);
    const need: BursaryNeed = declared ?? 'BASIC';
    if (need === 'OPEN' || need === 'BASIC') return true;
    const schoolId = schoolIdFrom(req);
    if (!schoolId) return true; // other guards reject requests without a school
    const { mode } = await this.access.mode(schoolId);
    if (mode === 'FULL') return true;
    throw paidExtraError();
  }
}
