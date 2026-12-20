import { ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BudSubscription, BudSubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../database/prisma.service';

/** What a Bud reply cost, as the model reported it. */
export interface BudTokenUsage {
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
}

export type BudLimit = 'daily' | 'weekly' | 'term';

/** Output tokens cost about 4× input on the models Bud runs on, so they count 4× (pricing plan phase 6b). */
export const OUTPUT_WEIGHT = 4;
const LAGOS_OFFSET_MS = 60 * 60 * 1000; // West Africa Time, UTC+1, no daylight saving
const DAY_MS = 86_400_000;

/** Bud tokens: one number that tracks what a reply really costs. */
export function budTokens(u: BudTokenUsage | null | undefined): number {
  return Math.max(0, Math.round(Number(u?.prompt_tokens ?? 0) + OUTPUT_WEIGHT * Number(u?.completion_tokens ?? 0)));
}

/** Midnight in Lagos at or before `now`. */
export function dayStart(now: Date): Date {
  const local = now.getTime() + LAGOS_OFFSET_MS;
  return new Date(Math.floor(local / DAY_MS) * DAY_MS - LAGOS_OFFSET_MS);
}

/** Monday 00:00 in Lagos at or before `now`. */
export function weekStart(now: Date): Date {
  const day = dayStart(now);
  const dow = new Date(day.getTime() + LAGOS_OFFSET_MS).getUTCDay(); // 0 = Sunday
  return new Date(day.getTime() - ((dow + 6) % 7) * DAY_MS);
}

interface Meter {
  used: number;
  limit: number | null;
  resetsAt: Date | null;
}

/**
 * Bud usage limits, like Claude's (pricing plan phase 6b): each plan buys a term's allowance of Bud
 * tokens, paced by a daily and a weekly limit. When any limit is reached the student can keep going
 * on boost tokens they bought; boost usage doesn't count toward the limits.
 */
@Injectable()
export class BudUsageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Approximate model prices in US dollars per million tokens, for the cost report. */
  private prices() {
    const num = (k: string, d: number) => {
      const v = Number(this.config.get<string>(k));
      return Number.isFinite(v) && v >= 0 && this.config.get<string>(k) ? v : d;
    };
    return { input: num('BUD_USD_PER_M_INPUT', 0.15), output: num('BUD_USD_PER_M_OUTPUT', 0.6) };
  }

  private async meters(sub: BudSubscription & { plan: { dailyTokens: number | null; weeklyTokens: number | null } }, now: Date) {
    const today = dayStart(now);
    const week = weekStart(now);
    const [d, w] = await Promise.all([
      this.prisma.budUsage.aggregate({ where: { studentId: sub.studentId, fromBoost: false, createdAt: { gte: today } }, _sum: { budTokens: true } }),
      this.prisma.budUsage.aggregate({ where: { studentId: sub.studentId, fromBoost: false, createdAt: { gte: week } }, _sum: { budTokens: true } }),
    ]);
    const daily: Meter = { used: d._sum.budTokens ?? 0, limit: sub.plan.dailyTokens, resetsAt: new Date(today.getTime() + DAY_MS) };
    const weekly: Meter = { used: w._sum.budTokens ?? 0, limit: sub.plan.weeklyTokens, resetsAt: new Date(week.getTime() + 7 * DAY_MS) };
    const term: Meter = { used: sub.aiCreditsUsed, limit: sub.aiCredits < 0 ? null : sub.aiCredits, resetsAt: sub.endDate };
    const boost = sub.boostUntil && sub.boostUntil > now ? sub.boostTokens : 0;
    return { daily, weekly, term, boost };
  }

  /** The first limit reached, if any: term first (it doesn't come back), then weekly, then daily. */
  private reached(m: { daily: Meter; weekly: Meter; term: Meter }): BudLimit | null {
    const over = (x: Meter) => x.limit != null && x.used >= x.limit;
    if (over(m.term)) return 'term';
    if (over(m.weekly)) return 'weekly';
    if (over(m.daily)) return 'daily';
    return null;
  }

  private async liveSub(studentId: string, now: Date) {
    const sub = await this.prisma.budSubscription.findUnique({ where: { studentId }, include: { plan: { select: { dailyTokens: true, weeklyTokens: true, name: true, forSchools: true, interval: true } } } });
    const live = sub && (sub.status === BudSubscriptionStatus.ACTIVE || sub.status === BudSubscriptionStatus.TRIAL) && (!sub.endDate || sub.endDate > now);
    return live ? sub : null;
  }

  /**
   * Before an AI call: may the student use Bud now, and on what? Throws a friendly 403 that says
   * which limit was reached and when it comes back.
   */
  async check(studentId: string, now = new Date()): Promise<{ fromBoost: boolean }> {
    const sub = await this.liveSub(studentId, now);
    if (!sub) throw new ForbiddenException('Subscribe to Bud to continue');
    const m = await this.meters(sub, now);
    const limit = this.reached(m);
    if (!limit) return { fromBoost: false };
    if (m.boost > 0) return { fromBoost: true };
    const when = limit === 'term' ? m.term.resetsAt : limit === 'weekly' ? m.weekly.resetsAt : m.daily.resetsAt;
    const words =
      limit === 'term'
        ? 'You’ve used all of Bud for this plan.'
        : limit === 'weekly'
          ? 'You’ve reached this week’s Bud limit.'
          : 'You’ve reached today’s Bud limit.';
    throw new ForbiddenException({
      message: `${words}${limit !== 'term' && when ? ` It comes back ${when.toLocaleString('en-NG', { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Lagos' })}.` : ''} A Bud boost lets you keep going now.`,
      code: 'BUD_LIMIT',
      limit,
      resetsAt: when,
    });
  }

  /** After an AI call: log it and count it against the plan, or against the boost. */
  async record(studentId: string, kind: string, usage: BudTokenUsage | null | undefined, model: string, fromBoost: boolean) {
    const tokens = budTokens(usage);
    if (!tokens) return;
    const p = this.prices();
    const costMicroUsd = Math.round(Number(usage?.prompt_tokens ?? 0) * p.input + Number(usage?.completion_tokens ?? 0) * p.output);
    const sub = await this.prisma.budSubscription.findUnique({ where: { studentId }, select: { id: true, schoolId: true, boostTokens: true } });
    await this.prisma.$transaction([
      this.prisma.budUsage.create({
        data: {
          studentId,
          subscriptionId: sub?.id ?? null,
          schoolId: sub?.schoolId ?? null,
          kind,
          model,
          inputTokens: Number(usage?.prompt_tokens ?? 0),
          outputTokens: Number(usage?.completion_tokens ?? 0),
          budTokens: tokens,
          costMicroUsd,
          fromBoost,
        },
      }),
      ...(sub
        ? [
            this.prisma.budSubscription.update({
              where: { id: sub.id },
              data: fromBoost ? { boostTokens: Math.max(0, sub.boostTokens - tokens) } : { aiCreditsUsed: { increment: tokens } },
            }),
          ]
        : []),
    ]);
  }

  /** The student's meters, as percentages only (never raw tokens). */
  async summary(studentId: string, now = new Date()) {
    const sub = await this.liveSub(studentId, now);
    if (!sub) return null;
    const m = await this.meters(sub, now);
    const pct = (x: Meter) => (x.limit == null || x.limit <= 0 ? null : Math.min(100, Math.round((x.used / x.limit) * 100)));
    const limit = this.reached(m);
    return {
      plan: sub.plan.name,
      fromSchool: sub.plan.forSchools,
      today: { percent: pct(m.daily), resetsAt: m.daily.resetsAt },
      week: { percent: pct(m.weekly), resetsAt: m.weekly.resetsAt },
      term: { percent: pct(m.term), resetsAt: m.term.resetsAt },
      /** Boost left, as a share of a week's limit */
      boost: m.boost > 0 ? { weeks: m.weekly.limit ? Math.round((m.boost / m.weekly.limit) * 10) / 10 : null, until: sub.boostUntil } : null,
      limitReached: limit,
      onBoost: !!limit && m.boost > 0,
    };
  }
}
