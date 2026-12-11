import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { schoolIdFrom } from './bursary.util';

/**
 * Bursary is a paid feature (Pro and up).
 *
 *  - FULL       on a paid plan: everything.
 *  - COLLECTING on Free, after using Bursary on a paid plan: the school keeps collecting what it
 *               already billed (payments, proofs, online payments, receipts, waivers) and can see
 *               its history, but fee plans stop billing and nothing new can be set up. Each plan
 *               simply runs out once its bills are paid. Upgrading turns everything back on.
 *  - LOCKED     on Free, never used: the upgrade screen.
 */
export type BursaryMode = 'FULL' | 'COLLECTING' | 'LOCKED';

/** Which mode an endpoint needs. Default: reads need COLLECTING, changes need FULL. */
export type BursaryNeed = 'FULL' | 'COLLECTING' | 'OPEN';
export const BURSARY_NEED = 'bursaryNeed';
/** Mark an endpoint's requirement; without it, GETs need COLLECTING and anything else FULL. */
export const BursaryNeeds = (need: BursaryNeed) => SetMetadata(BURSARY_NEED, need);

/** Prisma filter: schools on a paid plan (a school without a subscription row is on Free). */
export const PAID_SCHOOL: Prisma.SchoolWhereInput = { subscription: { is: { tier: { not: 'FREE' } } } };

const TTL_MS = 30_000;

@Injectable()
export class BursaryAccessService {
  private cache = new Map<string, { at: number; mode: BursaryMode; tier: string }>();

  constructor(private readonly prisma: PrismaService) {}

  async mode(schoolId: string): Promise<{ mode: BursaryMode; tier: string }> {
    const hit = this.cache.get(schoolId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit;
    const [sub, billed] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true } }),
      this.prisma.invoice.findFirst({ where: { schoolId }, select: { id: true } }),
    ]);
    const tier = sub?.tier ?? 'FREE';
    const mode: BursaryMode = tier !== 'FREE' ? 'FULL' : billed ? 'COLLECTING' : 'LOCKED';
    const value = { at: Date.now(), mode, tier };
    this.cache.set(schoolId, value);
    return value;
  }

  /** Forget a school's cached mode (after an upgrade or downgrade). */
  forget(schoolId: string) {
    this.cache.delete(schoolId);
  }

  /** Everything the Bursary screens need to choose between full, collecting and locked. */
  async state(schoolId: string) {
    this.forget(schoolId);
    const { mode, tier } = await this.mode(schoolId);
    const [owed, pro] = await Promise.all([
      mode === 'COLLECTING'
        ? this.prisma.invoice.aggregate({
            where: { schoolId, status: { in: ['ISSUED', 'PARTIALLY_PAID'] }, balance: { gt: 0 } },
            _sum: { balance: true },
            _count: { _all: true },
          })
        : null,
      mode === 'FULL'
        ? null
        : this.prisma.subscriptionPlan.findFirst({
            where: { tierCode: 'PRO', isPublic: true, customSchoolId: null },
            select: { name: true, monthlyPrice: true, yearlyPrice: true },
          }),
    ]);
    return {
      mode,
      tier,
      /** Still owed on bills sent before the downgrade (COLLECTING only). */
      stillOwed: owed ? { amount: Number(owed._sum.balance ?? 0), bills: owed._count._all } : null,
      upgradeTo: pro ? { name: pro.name, monthly: Number(pro.monthlyPrice), yearly: Number(pro.yearlyPrice) } : null,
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
    const need: BursaryNeed = declared ?? (req.method === 'GET' ? 'COLLECTING' : 'FULL');
    if (need === 'OPEN') return true;
    const schoolId = schoolIdFrom(req);
    if (!schoolId) return true; // other guards reject requests without a school
    const { mode } = await this.access.mode(schoolId);
    if (mode === 'FULL' || (need === 'COLLECTING' && mode === 'COLLECTING')) return true;
    throw new ForbiddenException({
      error: 'BURSARY_UPGRADE',
      message:
        mode === 'COLLECTING'
          ? 'Your school is on the Free plan. You can keep collecting fees already billed, but this needs Pro.'
          : 'Bursary is part of Pro. Upgrade to bill fees, take payments and send receipts.',
    });
  }
}
