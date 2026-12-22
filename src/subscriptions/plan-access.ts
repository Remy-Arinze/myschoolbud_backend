import { ForbiddenException } from '@nestjs/common';
import { SchoolBillingPhase, SubscriptionTier } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { addGracePeriod, applyDevStudentCap } from './subscription-dev.config';

/**
 * What a school's plan allows right now, in one place, for any module to ask.
 *
 * Billing never locks people out: students, teachers and staff always sign in and see their own
 * things. What a lapsed or Free school loses is the paid extras (Lois, insights, auto-arrange,
 * Bursary's extras) and, while it has more people than Free allows, room to grow (adding people,
 * starting a new term). The pressure lands on whoever pays, never on a child.
 */

/** Free's headcount limits. Kept here so checks don't need the subscriptions service. */
export const FREE_LIMITS = { students: 50, teachers: 10, admins: 2 } as const;

export function freeStudentLimit() {
  return applyDevStudentCap('FREE', FREE_LIMITS.students);
}

type PlanRow = { tier: SubscriptionTier | string; endDate: Date | null; aiCredits: number; billingPhase?: SchoolBillingPhase | string };

/**
 * Lois runs while the paid period lasts and through its grace period, on credits already paid for.
 * `includeGrace: false` is for buying more credits, which only makes sense in a paid period.
 */
export function aiPeriodActive(sub: PlanRow, includeGrace = true, now = Date.now()): boolean {
  const tier = sub.tier as SubscriptionTier;
  if (tier === SubscriptionTier.FREE || tier === SubscriptionTier.CORE) return false;
  if (!sub.endDate) {
    // Unlimited custom plans and legacy open-ended Pro rows
    return tier !== SubscriptionTier.CUSTOM || sub.aiCredits === -1;
  }
  const until = includeGrace ? addGracePeriod(new Date(sub.endDate)).getTime() : new Date(sub.endDate).getTime();
  return now <= until;
}

/** Paid extras are on for a paid plan, until the school reaches "admin action required". */
export function paidExtrasOn(sub: { tier: SubscriptionTier | string; billingPhase: SchoolBillingPhase | string } | null): boolean {
  return !!sub && sub.tier !== SubscriptionTier.FREE && sub.billingPhase !== SchoolBillingPhase.ADMIN_ACTION_REQUIRED;
}

const CACHE_MS = 30_000;
const cache = new Map<string, { at: number; value: PlanAccess }>();

export interface PlanAccess {
  tier: SubscriptionTier | string;
  phase: SchoolBillingPhase | string;
  /** Lois/AI may be used (paid period or grace, credits left) */
  ai: boolean;
  /** Insights, auto-arrange, Bursary extras, the school's own branding */
  paidExtras: boolean;
  /** On Free with more students or teachers than Free allows: no adding people, no new term */
  overFreeLimits: boolean;
  movedToFreeAt: Date | null;
}

/** Forget a school's cached access (after a payment, a move to Free, a phase change). */
export function forgetPlanAccess(schoolId?: string) {
  if (schoolId) cache.delete(schoolId);
  else cache.clear();
}

export async function planAccess(prisma: PrismaService, schoolId: string): Promise<PlanAccess> {
  const hit = cache.get(schoolId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const sub = await prisma.subscription.findUnique({
    where: { schoolId },
    select: { tier: true, endDate: true, aiCredits: true, aiCreditsUsed: true, billingPhase: true, movedToFreeAt: true },
  });
  const tier = sub?.tier ?? SubscriptionTier.FREE;
  const phase = sub?.billingPhase ?? SchoolBillingPhase.OK;
  const creditsLeft = !!sub && (sub.aiCredits === -1 || sub.aiCredits - sub.aiCreditsUsed > 0);

  let overFreeLimits = false;
  if (tier === SubscriptionTier.FREE) {
    const [students, teachers] = await Promise.all([
      prisma.student.count({ where: { enrollments: { some: { schoolId, isActive: true, billingLocked: false } } } }),
      prisma.teacher.count({ where: { schoolId } }),
    ]);
    overFreeLimits = students > freeStudentLimit() || teachers > FREE_LIMITS.teachers;
  }

  const value: PlanAccess = {
    tier,
    phase,
    ai: !!sub && creditsLeft && aiPeriodActive(sub),
    paidExtras: paidExtrasOn(sub ? { tier, billingPhase: phase } : null),
    overFreeLimits,
    movedToFreeAt: sub?.movedToFreeAt ?? null,
  };
  cache.set(schoolId, { at: Date.now(), value });
  return value;
}

export const PLAN_PAUSED = 'PLAN_PAUSED';

/** Refused because the school's plan doesn't include this right now. Body carries a code the app can act on. */
export class PlanPausedException extends ForbiddenException {
  constructor(message: string) {
    super({ statusCode: 403, error: PLAN_PAUSED, code: PLAN_PAUSED, message });
  }
}

/** For paid extras: refuse while the plan doesn't include them, with a message that says why. */
export async function assertPaidExtras(prisma: PrismaService, schoolId: string, what: string) {
  const access = await planAccess(prisma, schoolId);
  if (access.paidExtras) return;
  throw new PlanPausedException(
    access.tier === SubscriptionTier.FREE
      ? `${what} is part of Core and Pro. Upgrade to turn it on.`
      : `${what} is paused until your school renews its Schoolbud plan.`,
  );
}

/** Starting a new term while a Free school has more people than Free allows. */
export async function assertRoomForNewTerm(prisma: PrismaService, schoolId: string) {
  const access = await planAccess(prisma, schoolId);
  if (!access.overFreeLimits) return;
  throw new PlanPausedException(
    `Your school is on Free, which covers up to ${freeStudentLimit()} students and ${FREE_LIMITS.teachers} teachers, and you have more. ` +
      'Everyone can still use Schoolbud, but a new term can only start after the school renews its plan.',
  );
}

/** How many students the school's plan covers and has. `max` -1 = no limit. */
async function studentRoom(prisma: PrismaService, schoolId: string) {
  const sub = await prisma.subscription.findUnique({ where: { schoolId }, select: { tier: true, maxStudents: true } });
  const tier = sub?.tier ?? SubscriptionTier.FREE;
  const max = applyDevStudentCap(tier, sub?.maxStudents ?? FREE_LIMITS.students);
  if (max === -1) return { tier, max, have: 0 };
  const have = await prisma.student.count({
    where: { enrollments: { some: { schoolId, isActive: true, billingLocked: false } } },
  });
  return { tier, max, have };
}

/** For the public application form: closed while the school can't take in another student. */
export async function hasRoomForStudents(prisma: PrismaService, schoolId: string, adding = 1) {
  const { max, have } = await studentRoom(prisma, schoolId);
  return max === -1 || have + adding <= max;
}

/** Room for more students under the school's plan (the same rule as adding one by hand). */
export async function assertRoomForStudents(prisma: PrismaService, schoolId: string, adding = 1) {
  const { tier, max, have } = await studentRoom(prisma, schoolId);
  if (max === -1 || have + adding <= max) return;
  throw new PlanPausedException(
    tier === SubscriptionTier.FREE
      ? `Your school is on Free, which covers up to ${max} students, and you have ${have}. Renew or upgrade to take in more students.`
      : `Your plan covers up to ${max} students and you have ${have}. Upgrade to take in more.`,
  );
}
